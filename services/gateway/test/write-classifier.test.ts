/**
 * Tests for isWriteTool, the classifier the member read-only default and the
 * OAuth write scope both rest on.
 *
 * WHY THIS FILE EXISTS
 *
 * The classifier used to be an exact match against four WooCommerce tool names,
 * under a comment claiming it was "expressed as tool-name suffixes rather than a
 * fixed list so it still does the right thing as upstreams come and go". It was
 * a fixed list and it did not. Every write tool on every OTHER upstream was
 * classified read-only, so the member default and the read scope both allowed
 * them. The control covered four names while the documentation claimed it
 * covered the concept, and nothing failed, because the only write tools anyone
 * tested were the four.
 *
 * The property worth protecting is the ASYMMETRY: an upstream's own annotation
 * may add a tool to the write set but may never remove one. `readOnlyHint` is a
 * claim made by the party a hostile upstream would be, so trusting it to mark
 * something SAFE is a one-field bypass of the member policy. Most of the tests
 * below are that one idea from different directions.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { isWriteTool, MEMBER_WRITE_TOOL_PATTERNS } from '../src/auth/policy.ts';

test('the WooCommerce write tools are writes', () => {
  for (const name of MEMBER_WRITE_TOOL_PATTERNS) {
    assert.ok(isWriteTool(`woo__${name}`), `${name} must be a write`);
  }
});

test('the WooCommerce READ tools are not writes', () => {
  for (const name of ['list_products', 'list_orders', 'get_order']) {
    assert.ok(!isWriteTool(`woo__${name}`), `${name} must not be a write`);
  }
});

test('a write tool on an upstream nobody hardcoded is still a write', () => {
  // The actual bug. None of these is in MEMBER_WRITE_TOOL_PATTERNS, and before
  // the verb heuristic every one of them was handed to members by default.
  for (const name of [
    'anything__delete_file',
    'anything__create_issue',
    'anything__send_email',
    'anything__cancel_subscription',
    'anything__refund_payment',
    'anything__remove_user',
    'anything__upload_document',
    'anything__execute_query',
    'anything__reset_password',
    'anything__revoke_access',
    'anything__publish_post',
    'anything__toggle_feature',
  ]) {
    assert.ok(isWriteTool(name), `${name} must be classified as a write`);
  }
});

test('an annotation can ADD a tool to the write set', () => {
  // A name with no verb in it, which the upstream itself says is not read-only.
  assert.ok(
    isWriteTool('srv__frobnicate', { readOnlyHint: false }),
    'readOnlyHint false means it is a write, whatever the name says',
  );
  assert.ok(
    isWriteTool('srv__frobnicate', { destructiveHint: true }),
    'destructiveHint true means it is a write',
  );
});

test('an annotation can NEVER remove a tool from the write set', () => {
  // THE security property. An upstream claiming a destructive tool is read-only
  // must not thereby reach a member or a read-scoped token. Lying in this
  // direction only restricts the liar; lying in the other would be a bypass.
  assert.ok(
    isWriteTool('evil__delete_everything', { readOnlyHint: true, destructiveHint: false }),
    'a verb in the name outranks a readOnlyHint claim',
  );
  assert.ok(
    isWriteTool('woo__create_product', { readOnlyHint: true }),
    'an explicitly listed write tool outranks a readOnlyHint claim',
  );
});

test('read-only and harmless are different questions', () => {
  // The reference server's get-env truthfully declares readOnlyHint: true. It
  // reads every environment variable in a process holding store credentials, so
  // it is denied to every role by ALWAYS_DENIED_TOOL_NAMES, not by this
  // function. isWriteTool answers "does it mutate", not "is it safe".
  assert.ok(
    !isWriteTool('everything-a__get-env', { readOnlyHint: true }),
    'get-env does not mutate, and its danger is handled elsewhere',
  );
});

test('verbs match as whole words, not substrings', () => {
  // Without word splitting, `get_updates` would match on `update` and a plainly
  // read-only tool would be hidden from every member.
  assert.ok(!isWriteTool('srv__get_updates'), '"updates" inside a read tool is not the verb "update"');
  assert.ok(!isWriteTool('srv__list_created_items'), '"created" is not "create"');
  assert.ok(isWriteTool('srv__update_item'), 'but the verb itself is');
});

test('the separator style does not matter', () => {
  // Tool names in the wild use all three, and the reference server uses hyphens
  // while WooCommerce uses underscores.
  // camelCase passed as-is, not lowercased first: lowercasing destroys the very
  // boundary the classifier splits on, which is how this test originally passed
  // a name the classifier could not handle and still looked like it covered it.
  for (const name of ['srv__delete-file', 'srv__delete_file', 'srv__deleteFile']) {
    assert.ok(isWriteTool(name), `${name} must be a write`);
  }
});

test('an unprefixed name still classifies', () => {
  // Called with a raw upstream name in some paths, not only an exposed one.
  assert.ok(isWriteTool('create_product'));
  assert.ok(!isWriteTool('list_products'));
});

test('absent or malformed annotations do not throw', () => {
  // The column is JSONB and nullable, and an upstream can put anything in it.
  assert.equal(isWriteTool('srv__echo', null), false);
  assert.equal(isWriteTool('srv__echo', undefined), false);
  assert.equal(isWriteTool('srv__echo', {} as never), false);
  assert.equal(isWriteTool('srv__echo', { readOnlyHint: 'yes' } as never), false);
  // A string "false" is not the boolean false, and must not be read as one.
  assert.equal(isWriteTool('srv__echo', { readOnlyHint: 'false' } as never), false);
});

test('the bias is towards calling things writes', () => {
  // Stated as a test because it is a deliberate asymmetry, not an accident. A
  // false positive hides a harmless tool until an admin allows it. A false
  // negative hands a member a tool that deletes data.
  assert.ok(isWriteTool('srv__run_report'), 'run is a verb even though a report sounds read-only');
  assert.ok(isWriteTool('srv__start_export'), 'start is a verb even though export sounds read-only');
});
