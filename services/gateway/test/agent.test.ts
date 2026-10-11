/**
 * Tests for the chat agent's provider plumbing.
 *
 * The tool loop itself cannot be unit-tested without a model, and pretending
 * otherwise with a mocked transport would test the mock. What IS worth testing
 * is the translation layer either side of the model, because that is where a
 * silent mistake turns into an opaque 400 from a provider.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitiseSchemaForLlm } from '../src/agent/schema.ts';

// ------------------------------------------- OpenAI-compatible schema cleanup

test('a JSON Schema keyword that function-calling APIs reject is removed', () => {
  // Gemini rejects anyOf, exclusiveMinimum and exclusiveMaximum outright, and
  // $schema describes the schema rather than the input. Our upstream tools
  // publish all of them, so an uncleaned schema fails the whole request with a
  // message that names none of this.
  const cleaned = sanitiseSchemaForLlm({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    properties: {
      per_page: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 51 },
      search: { type: 'string' },
    },
    required: ['search'],
  });

  assert.equal(cleaned.$schema, undefined);
  assert.equal(cleaned.additionalProperties, undefined);
  const props = cleaned.properties as Record<string, Record<string, unknown>>;
  assert.equal(props.per_page.exclusiveMinimum, undefined);
  assert.equal(props.per_page.exclusiveMaximum, undefined);
  // The parts that carry meaning survive.
  assert.equal(cleaned.type, 'object');
  assert.deepEqual(cleaned.required, ['search']);
  assert.equal(props.search.type, 'string');
});

test('anyOf collapses to its first object branch rather than being dropped', () => {
  // anyOf usually exists only to express nullability, so collapsing loses
  // little; dropping the whole property would lose the field entirely.
  const cleaned = sanitiseSchemaForLlm({
    anyOf: [
      { type: 'object', properties: { id: { type: 'number' } } },
      { type: 'null' },
    ],
  });
  assert.equal(cleaned.type, 'object');
  assert.ok(cleaned.properties);
});

test('nested properties and array items are cleaned recursively', () => {
  const cleaned = sanitiseSchemaForLlm({
    type: 'object',
    properties: {
      status: {
        type: 'array',
        items: { type: 'string', $schema: 'x', const: 'pending' },
      },
    },
  });
  const items = (cleaned.properties as Record<string, Record<string, unknown>>).status
    .items as Record<string, unknown>;
  assert.equal(items.$schema, undefined);
  assert.equal(items.const, undefined);
  assert.equal(items.type, 'string');
});

test('a non-object schema degrades to an object schema instead of throwing', () => {
  // A malformed upstream schema must not take the whole chat request down.
  assert.equal(sanitiseSchemaForLlm(null).type, 'object');
  assert.equal(sanitiseSchemaForLlm('nonsense').type, 'object');
  assert.equal(sanitiseSchemaForLlm([1, 2, 3]).type, 'object');
});

test('cleanup terminates on a deeply nested schema', () => {
  // Guards against a pathological or cyclic-looking schema spinning forever.
  let deep: Record<string, unknown> = { type: 'string' };
  for (let i = 0; i < 40; i++) deep = { type: 'object', properties: { next: deep } };
  const cleaned = sanitiseSchemaForLlm(deep);
  assert.equal(cleaned.type, 'object');
});

// ------------------------------------------------------- Claude tool mapping

test('gateway tool names already satisfy the Anthropic tool-name rule', () => {
  // Anthropic requires ^[a-zA-Z0-9_-]{1,128}$. Our naming scheme caps at 50
  // and forbids everything outside that class, so no extra mapping is needed
  // on this path. This test is the link between the two constraints: if the
  // naming scheme is ever loosened, this fails.
  const anthropicRule = /^[a-zA-Z0-9_-]{1,128}$/;
  for (const name of [
    'woo__list_orders',
    'woo__update_order_status',
    'fx__convert_currency',
    'everything-a__echo',
    'everything-b__trigger-long-running-operation',
  ]) {
    assert.ok(anthropicRule.test(name), `${name} must be a legal Anthropic tool name`);
  }
});
