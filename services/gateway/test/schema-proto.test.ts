/**
 * Tests that an upstream's inputSchema cannot replace an object's prototype.
 *
 * WHY THIS FILE EXISTS
 *
 * An upstream's tool schema is untrusted JSON, and JSON.parse makes `__proto__`
 * an OWN property, so Object.entries hands it over like any other key.
 * Assigning it does not create a property: it reaches the accessor on
 * Object.prototype and REPLACES the prototype of the object being built.
 *
 * Object.prototype itself was never touched, so this was not the global form,
 * and the serialised output was unaffected because JSON.stringify ignores
 * inherited properties. Both of those were measured, not assumed, and they are
 * asserted below so nobody has to re-derive the scope of it.
 *
 * The consequence was narrower and real. sanitiseSchemaForLlm infers a missing
 * `type` by testing `out.type === undefined`, and that read traverses the
 * replaced prototype. An upstream shipping `{"__proto__":{"type":"number"}}`
 * made the test see a type that was not an own property, so the inference was
 * skipped, stringify omitted it, and the model received a schema with no type --
 * which some providers reject. One hostile tool definition could stop the chat
 * agent working for that tool.
 *
 * Found by asking what happens to untrusted keys, after a semgrep run drew
 * attention to this file's neighbours.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitiseSchemaForLlm } from '../dist/agent/schema.js';

/** JSON.parse, not a literal: a literal `__proto__` key sets the prototype at
 *  parse time and would not reproduce the input an upstream actually sends. */
const parse = (s: string) => JSON.parse(s) as unknown;

test('the payload really does arrive as an own property', () => {
  // If this ever stops being true, the rest of the file is testing nothing.
  const hostile = parse('{"__proto__":{"polluted":"yes"}}') as object;
  assert.equal(Object.prototype.hasOwnProperty.call(hostile, '__proto__'), true);
});

test('a __proto__ key does not replace the result prototype', () => {
  const out = sanitiseSchemaForLlm(parse('{"type":"object","__proto__":{"polluted":"yes"}}'));
  assert.equal(Object.getPrototypeOf(out), Object.prototype);
  assert.equal((out).polluted, undefined);
});

test('nor through a property NAME, which an upstream also chooses', () => {
  const out = sanitiseSchemaForLlm(
    parse('{"type":"object","properties":{"__proto__":{"x":1},"ok":{"type":"string"}}}'),
  ) as { properties: Record<string, unknown> };
  assert.equal(Object.getPrototypeOf(out.properties), Object.prototype);
  assert.ok(!Object.prototype.hasOwnProperty.call(out.properties, '__proto__'));
  assert.ok(out.properties.ok, 'a legitimate sibling property must survive');
});

test('constructor and prototype are refused as well', () => {
  const out = sanitiseSchemaForLlm(
    parse('{"type":"object","constructor":{"a":1},"prototype":{"b":2}}'),
  );
  assert.ok(!Object.prototype.hasOwnProperty.call(out, 'constructor'));
  assert.ok(!Object.prototype.hasOwnProperty.call(out, 'prototype'));
  // And the object is still usable: constructor still resolves to Object.
  assert.equal((out as object).constructor, Object);
});

test('TYPE INFERENCE still happens, which was the actual damage', () => {
  // The bug: a prototype carrying `type` made `out.type === undefined` false,
  // so the inference below it was skipped and the model got no type at all.
  const out = sanitiseSchemaForLlm(
    parse('{"__proto__":{"type":"number"},"properties":{"a":{"type":"string"}}}'),
  );
  assert.equal(out.type, 'object', 'a schema with properties must be inferred as an object');
  assert.ok(JSON.stringify(out).includes('"type"'), 'and the type must survive serialisation');
});

test('Object.prototype is never touched, then or now', () => {
  sanitiseSchemaForLlm(parse('{"__proto__":{"globallyPolluted":true}}'));
  assert.equal('globallyPolluted' in {}, false);
});

test('an ordinary schema is unchanged by any of this', () => {
  const out = sanitiseSchemaForLlm(
    parse('{"type":"object","properties":{"perPage":{"type":"number"}},"required":["perPage"]}'),
  );
  assert.equal(out.type, 'object');
  assert.deepEqual(out.required, ['perPage']);
  assert.ok((out.properties as Record<string, unknown>).perPage);
});
