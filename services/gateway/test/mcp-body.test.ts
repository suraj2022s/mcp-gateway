/**
 * Tests for the /mcp body parser.
 *
 * Three faults, all found by running an independent MCP conformance suite
 * against the live gateway rather than by reading the code:
 *
 *  - a malformed body answered with an HTML page instead of JSON-RPC -32700;
 *  - a JSON-RPC BATCH was executed, returning two results for two pings with a
 *    200, although MCP removed batching in revision 2025-06-18 (a REQUIRED
 *    check on the 2025-11-25 catalogue);
 *  - an oversized body also answered with HTML.
 *
 * The batch one is the one that needed a test rather than a comment. A batch is
 * a way to get several calls past anything that inspects one request at a time:
 * the per-request envelope check, the Mcp-Method header, the rate limiter. The
 * audit log would then hold one HTTP request standing for several tool calls.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createMcpBodyParser } from '../dist/http/mcp-body.js';

type Seen = { status?: number; body?: any; passed: boolean };

/** Drives the middleware with a stub parser, so no socket is involved. */
function run(opts: { body?: unknown; err?: unknown }): Seen {
  const seen: Seen = { passed: false };
  const req: any = { headers: {}, body: opts.body };
  const res: any = {
    status(code: number) {
      seen.status = code;
      return this;
    },
    json(body: unknown) {
      seen.body = body;
      return this;
    },
  };
  const stubParser = (_q: any, _s: any, done: any) => done(opts.err);
  createMcpBodyParser(stubParser as any)(req, res, () => {
    seen.passed = true;
  });
  return seen;
}

test('a single request object passes through', () => {
  const r = run({ body: { jsonrpc: '2.0', id: 1, method: 'ping' } });
  assert.equal(r.passed, true);
  assert.equal(r.status, undefined);
});

test('a JSON-RPC batch is refused with -32600', () => {
  const r = run({
    body: [
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { jsonrpc: '2.0', id: 2, method: 'ping' },
    ],
  });
  assert.equal(r.passed, false, 'a batch must not reach the handler');
  assert.equal(r.status, 400);
  assert.equal(r.body.error.code, -32600);
  assert.match(r.body.error.message, /batching was removed/i);
  assert.equal(r.body.id, null, 'no single id can be attributed to a batch');
});

test('an EMPTY array is still a batch', () => {
  // Zero-length is the easy one to forget, and `[]` is not a request object.
  const r = run({ body: [] });
  assert.equal(r.passed, false);
  assert.equal(r.status, 400);
});

test('a single-element batch is still a batch', () => {
  // A client could wrap one call in an array to look like a batch of one; the
  // answer must not depend on how many were packed in.
  const r = run({ body: [{ jsonrpc: '2.0', id: 1, method: 'ping' }] });
  assert.equal(r.passed, false);
  assert.equal(r.status, 400);
});

test('malformed JSON becomes -32700 with a null id', () => {
  const r = run({ err: { type: 'entity.parse.failed' } });
  assert.equal(r.status, 400);
  assert.equal(r.body.error.code, -32700);
  assert.equal(r.body.jsonrpc, '2.0');
  assert.equal(r.body.id, null, 'the id could not be read, so it is null');
});

test('an oversized body becomes 413 with -32600, not -32700', () => {
  // The JSON may be perfectly well formed and merely too big, so calling it a
  // parse error would be a lie to the client.
  const r = run({ err: { type: 'entity.too.large' } });
  assert.equal(r.status, 413);
  assert.equal(r.body.error.code, -32600);
});

test('every refusal is JSON-RPC shaped, never HTML', () => {
  // The original fault: a JSON-RPC client receiving `<pre>Bad Request</pre>`.
  for (const r of [
    run({ err: { type: 'entity.parse.failed' } }),
    run({ err: { type: 'entity.too.large' } }),
    run({ body: [] }),
  ]) {
    assert.equal(r.body.jsonrpc, '2.0');
    assert.equal(typeof r.body.error.code, 'number');
    assert.equal(typeof r.body.error.message, 'string');
  }
});
