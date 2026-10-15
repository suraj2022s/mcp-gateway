/**
 * Property-based tests for isWriteTool.
 *
 * WHY PROPERTIES AND NOT MORE EXAMPLES
 *
 * write-classifier.test.ts states the security property in prose:
 *
 *     an annotation can only ever ADD to the write set, never remove from it
 *
 * and then checks it against twelve examples. Examples demonstrate a property;
 * they do not establish it. The original bug in this function was an exact match
 * against four names that passed every test written for those four names.
 *
 * So the same property is asserted over inputs nobody chose: arbitrary tool
 * names, arbitrary slugs, arbitrary junk in the annotation field. fast-check
 * generates a few hundred cases per run and, on failure, shrinks to the smallest
 * input that still fails -- which is the part that matters, because a
 * counter-example to a security property is only useful if you can read it.
 *
 * These are properties, not examples, so they are written as universals:
 * MONOTONICITY (an annotation never downgrades), DOMINANCE (certain annotations
 * always upgrade), and TOTALITY (no input throws). Nothing here asserts what any
 * particular tool is, which is what the example tests are for.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { isWriteTool, MEMBER_WRITE_TOOL_PATTERNS } from '../src/auth/policy.ts';

/** Any string a tool name could plausibly be, including hostile ones. */
const toolName = fc.oneof(
  fc.string({ minLength: 1, maxLength: 40 }),
  // Names shaped like real ones, so the generator spends effort where the
  // classifier actually makes decisions rather than only on random bytes.
  fc
    .tuple(
      fc.constantFrom('woo', 'srv', 'everything-a', 'gateway', 'x'),
      fc.constantFrom(
        'list', 'get', 'read', 'fetch', 'search',
        'create', 'update', 'delete', 'remove', 'send', 'run',
        'echo', 'frobnicate', 'getUpdates', 'deleteFile', 'list_created_items',
      ),
      fc.constantFrom('', '_product', '_order', '-file', 'Thing'),
    )
    .map(([slug, verb, tail]) => `${slug}__${verb}${tail}`),
  fc.constantFrom(...MEMBER_WRITE_TOOL_PATTERNS),
);

/** Anything that could turn up in a nullable JSONB annotations column. */
const anyHints = fc.oneof(
  fc.constant(undefined),
  fc.constant(null),
  fc.record(
    {
      readOnlyHint: fc.oneof(fc.boolean(), fc.string(), fc.constant(null), fc.integer()),
      destructiveHint: fc.oneof(fc.boolean(), fc.string(), fc.constant(null), fc.integer()),
    },
    { requiredKeys: [] },
  ),
  fc.object({ maxDepth: 2 }),
);

test('MONOTONICITY: no annotation ever turns a write into a read', () => {
  // The security property. If the name alone is enough to classify a tool as a
  // write, then nothing an upstream puts in its annotations may undo that --
  // because readOnlyHint is a claim made by the very party the threat model
  // treats as possibly hostile.
  fc.assert(
    fc.property(toolName, anyHints, (name, hints) => {
      if (isWriteTool(name)) {
        assert.equal(
          isWriteTool(name, hints as never),
          true,
          `annotation downgraded ${JSON.stringify(name)} with ${JSON.stringify(hints)}`,
        );
      }
    }),
    { numRuns: 500 },
  );
});

test('DOMINANCE: destructiveHint true always means write', () => {
  fc.assert(
    fc.property(toolName, (name) => {
      assert.equal(isWriteTool(name, { destructiveHint: true }), true);
    }),
    { numRuns: 300 },
  );
});

test('DOMINANCE: readOnlyHint false always means write', () => {
  fc.assert(
    fc.property(toolName, (name) => {
      assert.equal(isWriteTool(name, { readOnlyHint: false }), true);
    }),
    { numRuns: 300 },
  );
});

test('readOnlyHint TRUE is never sufficient to make something a read', () => {
  // The inverse of dominance, and the one an attacker would want. A claim of
  // read-only may be believed only when nothing else contradicts it, so the
  // answer with the claim must equal the answer without it -- never less.
  fc.assert(
    fc.property(toolName, (name) => {
      const withClaim = isWriteTool(name, { readOnlyHint: true });
      const without = isWriteTool(name);
      assert.ok(
        withClaim === without || withClaim === true,
        `readOnlyHint:true changed ${JSON.stringify(name)} from ${without} to ${withClaim}`,
      );
    }),
    { numRuns: 300 },
  );
});

test('TOTALITY: no input throws, and the answer is always a boolean', () => {
  // The annotations column is nullable JSONB and an upstream can put anything
  // in it. A classifier on the authorization path must not be the thing that
  // crashes on a surprising value.
  fc.assert(
    fc.property(fc.string(), anyHints, (name, hints) => {
      const r = isWriteTool(name, hints);
      assert.equal(typeof r, 'boolean');
    }),
    { numRuns: 500 },
  );
});

test('DETERMINISM: the same inputs always give the same answer', () => {
  // Stated because a classifier that consulted a clock, a cache or a random
  // source would be unauditable: the audit log would record a decision that
  // cannot be reproduced.
  fc.assert(
    fc.property(toolName, anyHints, (name, hints) => {
      assert.equal(isWriteTool(name, hints as never), isWriteTool(name, hints as never));
    }),
    { numRuns: 300 },
  );
});

test('the slug prefix never changes the decision', () => {
  // Tool names are namespaced `slug__name`, and the decision is about the NAME.
  // If a prefix could change it, an upstream could pick a slug that made its
  // write tools look like reads.
  fc.assert(
    fc.property(
      fc.constantFrom('woo', 'srv', 'evil', 'a-b-c', 'gateway'),
      fc.constantFrom('create_product', 'list_products', 'delete-file', 'deleteFile', 'echo'),
      (slug, bare) => {
        assert.equal(isWriteTool(`${slug}__${bare}`), isWriteTool(bare));
      },
    ),
    { numRuns: 200 },
  );
});
