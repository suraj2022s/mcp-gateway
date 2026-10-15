/**
 * Tests for two functions a ReDoS linter drew attention to.
 *
 * Neither finding was exploitable, and the interesting part was what came out
 * of checking rather than what the tool reported.
 *
 * bearerFromHeader parsed an attacker-supplied Authorization header with
 * /^Bearer\s+(.+)$/i. That was genuinely fine -- anchored, and Node caps
 * headers at 16 KB -- but fine because of two separate facts, and this sits on
 * the authentication path. It is now a prefix check and a slice, linear by
 * construction. A rewrite there needs tests, because "accepts the same
 * headers" is the whole requirement and it is easy to get subtly wrong.
 *
 * sanitiseUpstreamText capped its OUTPUT at maxLength while running both
 * regexes over the WHOLE of an upstream's text, and nothing caps how much text
 * an upstream sends. A hostile upstream could hand over megabytes and have
 * every byte scanned twice before the first 2000 characters were kept. That was
 * the real finding, and it is about unbounded work rather than backtracking.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { bearerFromHeader } from '../dist/auth/keys.js';
import { sanitiseUpstreamText } from '../dist/mcp/naming.js';

// ---------------------------------------------------------------- bearer

test('a normal header yields the token', () => {
  assert.equal(bearerFromHeader('Bearer urk_abc123'), 'urk_abc123');
});

test('the scheme is case-insensitive, as RFC 7235 requires', () => {
  for (const s of ['Bearer', 'bearer', 'BEARER', 'BeArEr']) {
    assert.equal(bearerFromHeader(`${s} tok`), 'tok', s);
  }
});

test('surrounding and separating whitespace is tolerated', () => {
  assert.equal(bearerFromHeader('  Bearer   tok  '), 'tok');
  assert.equal(bearerFromHeader('Bearer\ttok'), 'tok', 'a tab separator');
});

test('anything that is not a bearer header is refused', () => {
  for (const h of [
    undefined, '', '   ',
    'Basic dXNlcjpwYXNz',
    'Bearer',          // scheme only
    'Bearer ',         // scheme and a space, no token
    'Bearertok',       // no separator
    'xBearer tok',     // not at the start
    'Token tok',
  ]) {
    assert.equal(bearerFromHeader(h as string | undefined), undefined, JSON.stringify(h));
  }
});

test('a token containing spaces is returned whole, as before', () => {
  // The old regex captured `(.+)` greedily, so a token with an internal space
  // came back intact. Preserved deliberately: changing it would silently alter
  // which credentials are accepted.
  assert.equal(bearerFromHeader('Bearer a b c'), 'a b c');
});

test('a long run of spaces does not take meaningful time', () => {
  // The shape a ReDoS probe would send. Linear now, and asserted rather than
  // reasoned about.
  const started = process.hrtime.bigint();
  assert.equal(bearerFromHeader(`Bearer${' '.repeat(50_000)}`), undefined);
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(ms < 100, `took ${ms.toFixed(1)}ms`);
});

// ------------------------------------------------------- upstream text

test('ordinary text passes through untouched', () => {
  assert.equal(sanitiseUpstreamText('List products in the catalogue'), 'List products in the catalogue');
  assert.equal(sanitiseUpstreamText(undefined), undefined);
});

test('escape sequences and control characters are still stripped', () => {
  assert.equal(sanitiseUpstreamText('a\u001B[31mred\u001B[0mb'), 'aredb');
  assert.equal(sanitiseUpstreamText('a\u0000b\u0007c'), 'abc');
  assert.equal(sanitiseUpstreamText('keep\ttab\nand newline'), 'keep\ttab\nand newline');
});

test('the output is still capped, with the marker', () => {
  const out = sanitiseUpstreamText('x'.repeat(5_000), 100);
  assert.ok(out && out.length < 200);
  assert.ok(out.endsWith('[truncated]'));
});

test('MEGABYTES of hostile text are bounded, not scanned whole', () => {
  // The finding. 4 MB of the pattern that makes the escape regex work hardest:
  // an introducer followed by a long run of digits that never terminates.
  const hostile = `\u001B[${'9'.repeat(4_000_000)}`;
  const started = process.hrtime.bigint();
  const out = sanitiseUpstreamText(hostile, 2000);
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(out !== undefined);
  assert.ok(ms < 500, `took ${ms.toFixed(1)}ms on 4 MB of hostile input`);
});

test('a bounded input still yields a full-length result', () => {
  // The headroom exists so that text which is mostly escape sequences still
  // produces the full output budget rather than a short string.
  const noisy = `${'\u001B[0m'.repeat(3_000)}${'y'.repeat(3_000)}`;
  const out = sanitiseUpstreamText(noisy, 2000);
  assert.ok(out && out.length >= 2000, `got ${out?.length} characters`);
});
