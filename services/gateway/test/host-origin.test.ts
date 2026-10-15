/**
 * Tests for requireAllowedHostAndOrigin.
 *
 * WHY THIS FILE EXISTS
 *
 * Two reasons, and the second is the better one.
 *
 * First: the Origin half did not exist. The function was called
 * requireAllowedHost and validated only Host, while its own doc comment said
 * the spec "asks servers to validate Host and Origin". The Streamable HTTP
 * transport makes Origin validation a MUST. An independent MCP conformance run
 * graded it a failure, which is how it was found -- not by reading the code,
 * which said the right thing in prose and did a narrower thing in fact.
 *
 * Second: docs/threat-model.md listed this control with "no test" beside it, in
 * the table of its own defences. A security control with no test is a claim.
 * The row now has one.
 *
 * The case that matters most is the unconfigured one. `allowedHosts` is
 * deliberately empty locally, because Traefik already pins the host, and the
 * previous implementation returned early on an empty allowlist -- so it
 * validated nothing at all in the configuration that is the default.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
// From dist/, not src/, and deliberately.
//
// src/http/auth.ts imports runtime values from sibling modules using compiled
// `.js` specifiers, which --experimental-strip-types cannot resolve against the
// TypeScript sources. The other tests that reach into modules with runtime
// imports do the same -- see stores.test.ts -- and `npm test` runs tsc before
// node, so dist is always current.
import { requireAllowedHostAndOrigin } from '../dist/http/auth.js';

type Result = { status?: number; body?: unknown; passed: boolean };

function run(allowed: string[], headers: Record<string, string>): Result {
  const out: Result = { passed: false };
  const req = { headers } as never;
  const res = {
    status(code: number) {
      out.status = code;
      return this;
    },
    json(body: unknown) {
      out.body = body;
      return this;
    },
  } as never;
  requireAllowedHostAndOrigin(allowed)(req, res, () => {
    out.passed = true;
  });
  return out;
}

const HOST = 'app.example.com';

test('no allowlist and no Origin: a non-browser client proceeds', () => {
  assert.equal(run([], { host: HOST }).passed, true);
});

test('no allowlist and a same-origin Origin proceeds', () => {
  assert.equal(run([], { host: HOST, origin: `https://${HOST}` }).passed, true);
});

test('UNCONFIGURED still refuses a cross-origin request', () => {
  // The case the previous implementation missed entirely: with an empty
  // allowlist it returned early and never looked at Origin, and empty is the
  // local default.
  const r = run([], { host: HOST, origin: 'https://evil.example.com' });
  assert.equal(r.passed, false, 'must not reach the handler');
  assert.equal(r.status, 403);
});

test('a port difference does not make an Origin foreign', () => {
  // A browser on app.example.com:8080 sends that port in Origin while the Host
  // header may carry it or not, depending on the proxy in front.
  assert.equal(run([], { host: `${HOST}:8080`, origin: `http://${HOST}` }).passed, true);
  assert.equal(run([], { host: HOST, origin: `http://${HOST}:8080` }).passed, true);
});

test('a null Origin is refused, and absent is not the same as null', () => {
  // Browsers send `Origin: null` from sandboxed iframes, file:// documents and
  // some cross-origin redirects. A real MCP client sends no Origin at all.
  assert.equal(run([], { host: HOST, origin: 'null' }).status, 403);
  assert.equal(run([], { host: HOST }).passed, true, 'absent still proceeds');
});

test('an unparseable Origin is refused rather than ignored', () => {
  assert.equal(run([], { host: HOST, origin: 'not a url' }).status, 403);
});

test('with an allowlist, a foreign Host gets 421', () => {
  const r = run([HOST], { host: 'evil.example.com' });
  assert.equal(r.passed, false);
  assert.equal(r.status, 421, 'Misdirected Request, not 403: the HOST is wrong');
});

test('an allowlist entry matches the host with or without its port', () => {
  assert.equal(run([HOST], { host: HOST }).passed, true);
  assert.equal(run([HOST], { host: `${HOST}:8080` }).passed, true);
  assert.equal(run([`${HOST}:8080`], { host: `${HOST}:8080` }).passed, true);
});

test('an Origin naming another ALLOWED host is accepted', () => {
  // A dashboard served from one pinned hostname calling the gateway on another
  // is a legitimate deployment, so the allowlist widens what Origin may be.
  const r = run([HOST, 'dash.example.com'], { host: HOST, origin: 'https://dash.example.com' });
  assert.equal(r.passed, true);
});

test('the Host check still runs before the Origin check', () => {
  // A request with both wrong should report the Host problem, because that is
  // the one the operator can act on.
  const r = run([HOST], { host: 'evil.example.com', origin: 'https://evil.example.com' });
  assert.equal(r.status, 421);
});
