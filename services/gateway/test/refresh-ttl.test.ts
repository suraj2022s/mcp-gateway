/**
 * Tests that a refresh token actually stops working.
 *
 * WHY THIS FILE EXISTS
 *
 * REFRESH_TTL_MS was declared as thirty days, exported, imported into the token
 * endpoint, and then used by nothing. Refresh tokens therefore never expired.
 * Presenting one returned a fresh access token and a fresh refresh token, for
 * ever, with no reauthorization — and because rotation issues a new row each
 * time, the chain could be walked indefinitely.
 *
 * Nothing failed. The OAuth suite passed 28 of 28, because every assertion in it
 * uses a token minted seconds earlier, and no test can wait thirty days. The
 * access-token path was right all along — its lookup carries
 * `AND t.expires_at > now()` — so the omission was invisible beside a
 * neighbouring control that did the same job correctly.
 *
 * It was found by a linter reporting an unused variable. Not by the rule the
 * linter was installed for.
 *
 * The lesson shapes these tests: the expiry decision is a pure function of two
 * timestamps, so it can be tested at the boundary in microseconds. A rule
 * expressed only inside a SQL string cannot be.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
// From dist/, not src/.
//
// This module now imports a sibling with a compiled `.js` specifier, which
// --experimental-strip-types cannot resolve against the TypeScript source. That
// is a structural constraint of the repo's test strategy rather than a choice:
// a test may import src/ only while the module under test has no runtime
// sibling imports, and gains one the moment a shared helper is extracted. The
// other tests that reach into such modules do the same, and `npm test` runs tsc
// before node so dist is always current.
import { REFRESH_TTL_MS, refreshTokenExpired } from '../dist/auth/oauth.js';

const DAY = 24 * 60 * 60 * 1000;
const now = new Date('2026-06-15T12:00:00.000Z');
const ago = (ms: number) => new Date(now.getTime() - ms);

test('the TTL is thirty days', () => {
  // Pinned because the whole bug was this value having no effect. If someone
  // shortens or lengthens it, that should be a deliberate edit to a test.
  assert.equal(REFRESH_TTL_MS, 30 * DAY);
});

test('a token issued now is usable', () => {
  assert.equal(refreshTokenExpired(now, now), false);
});

test('a token inside the window is usable', () => {
  for (const days of [1, 7, 29, 29.9]) {
    assert.equal(refreshTokenExpired(ago(days * DAY), now), false, `${days} days old`);
  }
});

test('a token past the window is refused', () => {
  for (const days of [31, 60, 365]) {
    assert.equal(refreshTokenExpired(ago(days * DAY), now), true, `${days} days old`);
  }
});

test('the boundary is exact', () => {
  // Exactly at the TTL is still valid, one millisecond past it is not. Stated
  // because an off-by-one here is a security control that is a day out.
  assert.equal(refreshTokenExpired(ago(REFRESH_TTL_MS), now), false, 'exactly at the TTL');
  assert.equal(refreshTokenExpired(ago(REFRESH_TTL_MS + 1), now), true, 'one ms past it');
});

test('a clock that went backwards does not expire anything', () => {
  // created_at in the future gives a negative age. It must not wrap round into
  // "expired", which would reject every live token after a clock correction.
  assert.equal(refreshTokenExpired(new Date(now.getTime() + DAY), now), false);
});
