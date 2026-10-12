/**
 * Tests for the tool-search ranking.
 *
 * The meta-tools exist so a model can find one tool among hundreds without the
 * definitions of all of them reaching its context. That only works if the
 * ranking puts the right tool near the top, and "near the top" is not something
 * a passing end-to-end run would notice: a search that returned the ten least
 * relevant tools would still be a successful tool call.
 *
 * So the ordering is pinned here. The weights encode a claim about which field
 * is evidence of what, and these tests are that claim written as assertions.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { searchTools, renderSearchResults, META_TOOL_NAMES, SEARCH_TOOLS, CALL_TOOL } from '../src/mcp/meta.ts';

/** Only the fields the ranking reads. */
function tool(exposed: string, title?: string, description?: string) {
  return {
    exposed_name: exposed,
    title: title ?? null,
    description: description ?? null,
  } as Parameters<typeof searchTools>[0][number];
}

const CATALOG = [
  tool('woo__list_orders', 'List orders', 'List orders in a date range, in the store timezone'),
  tool('woo__get_order', 'Get order', 'Fetch one order by id, including its line items'),
  tool('woo__create_product', 'Create product', 'Create a simple product and publish it'),
  tool('woo__list_products', 'List products', 'List products in the catalogue'),
  tool('woo__update_order_status', 'Update order status', 'Move an order to another status'),
  tool('fx__convert', 'Convert currency', 'Convert an amount between two currencies'),
  tool('fx__rates', 'Rates', 'Current exchange rates against the base currency'),
  tool('everything-a__echo', 'Echo', 'Echo back the message you send'),
  tool('everything-a__add', 'Add', 'Add two numbers together'),
  tool('bee__list_orders', 'List orders', 'List orders in a date range, in the store timezone'),
];

test('an exact name match wins outright', () => {
  // A model that already knows the name must not be sent exploring: knowing it
  // should cost one call, not three.
  const [top] = searchTools(CATALOG, 'fx__convert', { limit: 5 });
  assert.equal(top.name, 'fx__convert');
});

test('a term in the NAME outranks the same term in a description', () => {
  // Tool names are terse and deliberate, so a match there is strong evidence.
  // Descriptions are prose and mention things in passing.
  const hits = searchTools(CATALOG, 'products', { limit: 5 });
  const names = hits.map((h) => h.name);
  assert.equal(names[0], 'woo__list_products', 'the term is in its name, title and description');
  assert.ok(names.indexOf('woo__create_product') > 0, 'create_product is about products too');
});

test('a plural query finds a singular tool name', () => {
  // This test is why stemming exists. "products" scored woo__create_product at
  // ZERO before, because the plural does not substring-match the singular, so a
  // model asking the obvious question never saw the tool that creates one.
  // Singular against plural is the commonest way a natural-language query misses
  // a terse tool name.
  const names = searchTools(CATALOG, 'products', { limit: 10 }).map((h) => h.name);
  assert.ok(names.includes('woo__create_product'), '"products" must find create_product');

  const singular = searchTools(CATALOG, 'product', { limit: 10 }).map((h) => h.name);
  assert.ok(singular.includes('woo__list_products'), '"product" must find list_products');

  // And the reverse direction, on a different word, so this is not one special
  // case dressed up as a rule.
  const orders = searchTools(CATALOG, 'order', { limit: 10 }).map((h) => h.name);
  assert.ok(orders.includes('woo__list_orders'), '"order" must find list_orders');
});

test('a plain-language query finds the right tool', () => {
  // The query a model would actually send, not a tool name.
  const hits = searchTools(CATALOG, 'orders today', { limit: 3 });
  assert.ok(hits.length > 0);
  assert.ok(
    hits.some((h) => h.name.endsWith('__list_orders')),
    'listing orders should be found by "orders today"',
  );
});

test('the server filter restricts results to one store', () => {
  // The reason this exists: with two stores, "list orders" matches both, and a
  // model told to look at one store must be able to say so.
  const hits = searchTools(CATALOG, 'orders', { server: 'bee', limit: 10 });
  assert.ok(hits.length > 0);
  for (const h of hits) {
    assert.equal(h.server, 'bee');
    assert.ok(h.name.startsWith('bee__'));
  }
});

test('no match returns nothing rather than an arbitrary result', () => {
  // Returning the least-bad match would be worse than returning none: the model
  // would call it.
  assert.deepEqual(searchTools(CATALOG, 'kubernetes deployment yaml', { limit: 5 }), []);
});

test('the limit is respected', () => {
  const hits = searchTools(CATALOG, 'order', { limit: 2 });
  assert.equal(hits.length, 2);
});

test('ordering is stable for the same query', () => {
  // A model that sees results reshuffle between turns loses its place. Ties are
  // broken by name for exactly this reason.
  const a = searchTools(CATALOG, 'order', { limit: 10 }).map((h) => h.name);
  const b = searchTools(CATALOG, 'order', { limit: 10 }).map((h) => h.name);
  assert.deepEqual(a, b);
});

test('single characters are ignored, so punctuation does not match everything', () => {
  // Without the length filter, a query of "a b c" would score every tool
  // containing the letter a.
  const hits = searchTools(CATALOG, 'a e i', { limit: 10 });
  assert.equal(hits.length, 0, 'one-character terms must not match');
});

test('a tool with no description still searchable by name', () => {
  const sparse = [tool('weird__frobnicate')];
  const [hit] = searchTools(sparse, 'frobnicate', { limit: 5 });
  assert.equal(hit.name, 'weird__frobnicate');
  assert.equal(hit.summary, '(no description)', 'the summary must say so rather than be blank');
});

test('the rendered result tells the model what to do next', () => {
  // The text is the only instruction the model gets at that point. If it does
  // not name the next call, the model has to guess.
  const hits = searchTools(CATALOG, 'orders', { limit: 3 });
  const text = renderSearchResults(hits, 'orders', CATALOG.length);
  assert.match(text, /describe_tool/, 'must name the describe step');
  assert.match(text, /call_tool/, 'must name the call step');
  for (const h of hits) assert.ok(text.includes(h.name), 'each result must be named exactly');
});

test('an empty result still tells the model how to recover', () => {
  const text = renderSearchResults([], 'zzz', 31);
  assert.match(text, /No tools matched/);
  assert.match(text, /general words/, 'must suggest what to try instead');
});

test('the meta-tool names are reserved and recognised', () => {
  // naming.ts reserves the `gateway` slug so no upstream can register a tool
  // that shadows one of these.
  assert.ok(META_TOOL_NAMES.has(SEARCH_TOOLS));
  assert.ok(META_TOOL_NAMES.has(CALL_TOOL));
  for (const n of META_TOOL_NAMES) {
    assert.ok(n.startsWith('gateway__'), `${n} must live under the reserved slug`);
  }
});
