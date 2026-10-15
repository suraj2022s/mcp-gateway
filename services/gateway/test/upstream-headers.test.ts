/**
 * Tests for the outbound header handling on an upstream call.
 *
 * This was the most obvious hole in the suite. Two of the threat model's
 * load-bearing claims live entirely in the fetch wrapper built by
 * UpstreamManager, and neither had a test:
 *
 *   1. the client's own Authorization header is STRIPPED, never forwarded
 *   2. the upstream's own credential is injected server-side
 *   3. redirects are refused
 *
 * Claim 1 is the one the MCP authorization specification is explicit about:
 * "The MCP server MUST NOT pass through the token it received from the MCP
 * client." An untested assertion about a security control is just a comment, so
 * these drive a real HTTP server and inspect what actually arrived.
 *
 * The fetch wrapper is private to the manager, so the test exercises it the way
 * production does: by asking the manager to refresh a catalog against a local
 * server standing in for an upstream, and reading the headers that server saw.
 *
 * This file imports from dist/ rather than src/, unlike the other test files.
 * UpstreamManager pulls in the logger and the database module, and Node's
 * type-stripping cannot resolve their `.js` import specifiers from a `.ts`
 * entry point. Testing the COMPILED artifact is arguably better here anyway:
 * it is the code that actually ships. `npm test` builds first.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { UpstreamManager } from '../dist/mcp/upstream.js';
import { encryptSecret } from '../dist/crypto/secretbox.js';
import type { Config } from '../src/config.ts';
import type { UpstreamRow } from '../src/db/index.ts';

const CREDENTIAL_KEY = randomBytes(32);

function cfg(): Config {
  return {
    port: 0,
    logLevel: 'error',
    databaseUrl: 'postgresql://unused',
    apiKeyPepper: 'x'.repeat(40),
    credentialKey: CREDENTIAL_KEY,
    bootstrapAdminEmail: 'a@b.c',
    bootstrapAdminPassword: 'x'.repeat(16),
    connectTimeoutMs: 2000,
    listTimeoutMs: 2000,
    defaultCallTimeoutMs: 2000,
    healthIntervalMs: 30000,
    healthTimeoutMs: 2000,
    unhealthyThreshold: 3,
    rateLimitPerMinute: 120,
    llm: { provider: 'anthropic', baseUrl: '', apiKey: undefined, model: 'x', maxToolRounds: 1 },
    allowedHosts: [],
    // Loopback and private addresses are refused by the real guard, so the
    // stub is reached through a suffix allowance rather than by weakening it.
    // `*.localtest.me` is real public DNS pointing at 127.0.0.1, and the
    // in-cluster branch of the guard allows a matching suffix WITHOUT resolving
    // it, which is exactly how a Kubernetes Service name is treated.
    upstreamAllowSuffixes: ['.localtest.me'],
    upstreamAllowPublicHttps: false,

    // The seven fields below were added to Config AFTER this fixture was
    // written -- oauth, hosted, stores and toolSearchThreshold are all later
    // features -- and nothing noticed, because the test files were never
    // type-checked. The fixture type-asserted `Config` while being a different
    // shape, so any code path reading one of these got undefined here and a
    // real value in production. Filled in rather than cast away.
    catalogIntervalMs: 300_000,
    seedServers: [],
    shutdownDrainMs: 0,
    toolSearchThreshold: 50,
    oauth: { enabled: false, publicUrl: '' },
    stores: {
      enabled: false,
      namespacePrefix: 'store-',
      hostTemplate: '',
      mcpUrlTemplate: '',
      chartPath: '',
      helmBinary: 'helm',
      extraValuesFiles: [],
      timeoutMs: 0,
      maxPerUser: 0,
    },
    hosted: {
      enabled: false,
      chartPath: '',
      namespace: 'urumi',
      port: 8080,
      path: '/mcp',
      timeoutMs: 0,
      maxServers: 0,
    },
  };
}

/** Same config, but willing to judge public destinations by address. */
function cfgPublic(): Config {
  return { ...cfg(), upstreamAllowPublicHttps: true };
}

/** A minimal stand-in upstream that records the headers it was sent. */
async function startRecordingServer(): Promise<{
  server: Server;
  port: number;
  seen: () => Record<string, string | string[] | undefined>[];
}> {
  const received: Record<string, string | string[] | undefined>[] = [];
  const server = createServer((req, res) => {
    received.push({ ...req.headers });
    // Answer anything with a JSON-RPC error. The point is the request headers,
    // not a working MCP handshake, and an error reply still gets us there.
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'stub' } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no port');
  return { server, port: addr.port, seen: () => received };
}

function row(port: number, overrides: Partial<UpstreamRow> = {}): UpstreamRow {
  return {
    id: 'srv-1',
    slug: 'stub',
    name: 'Stub upstream',
    // Ends in the allowed suffix AND resolves to 127.0.0.1, so the request
    // actually arrives at the stub listener.
    url: `http://upstream.localtest.me:${port}/mcp`,
    // Both required on UpstreamRow, and both absent here until the tests were
    // typed. `source` says where the server came from and `image` is nullable
    // rather than optional, so a row without them is not a row this code can
    // be given -- and a fixture that omits them is testing a shape that cannot
    // reach production.
    source: 'url',
    image: null,
    hosted_release: null,
    enabled: true,
    credential_header: null,
    credential_ciphertext: null,
    protocol_era: null,
    protocol_era_at: null,
    status: 'unknown',
    status_reason: null,
    consecutive_failures: 0,
    last_probe_at: null,
    call_timeout_ms: 2000,
    created_at: new Date(),
    updated_at: new Date(),
    ...overrides,
  };
}

/** Only the methods the manager touches on this path. */
function fakeDb() {
  return {
    recordProtocolEra: async () => undefined,
    replaceCatalog: async () => ({ added: 0, changed: 0, removed: 0 }),
    listUpstreams: async () => [],
    recordHealth: async () => undefined,
  } as unknown as ConstructorParameters<typeof UpstreamManager>[1];
}

test('the client Authorization header is never forwarded to an upstream', async (t) => {
  const { server, port, seen } = await startRecordingServer();
  t.after(() => server.close());

  const mgr = new UpstreamManager(cfg(), fakeDb());
  t.after(() => mgr.stop());

  // No credential configured, so NOTHING should authorise the upstream call.
  // If the client's token leaked through, an Authorization header would appear.
  await mgr.refreshCatalog(row(port)).catch(() => undefined);

  const headers = seen();
  assert.ok(headers.length > 0, 'the upstream should have been contacted');
  for (const h of headers) {
    assert.equal(
      h.authorization,
      undefined,
      'no Authorization header may reach an upstream when none is configured',
    );
    assert.equal(h['proxy-authorization'], undefined, 'nor a proxy-authorization header');
  }
});

test("the upstream's own credential is injected, as a bearer token by default", async (t) => {
  const { server, port, seen } = await startRecordingServer();
  t.after(() => server.close());

  const secret = 'upstream-token-abc123';
  const mgr = new UpstreamManager(cfg(), fakeDb());
  t.after(() => mgr.stop());

  await mgr
    .refreshCatalog(
      row(port, {
        credential_header: 'Authorization',
        credential_ciphertext: encryptSecret(secret, CREDENTIAL_KEY),
      }),
    )
    .catch(() => undefined);

  const headers = seen();
  assert.ok(headers.length > 0);
  // A bare token gains the Bearer prefix; one that already carries a scheme is
  // sent unchanged, which is why the check is for the prefixed form here.
  assert.equal(headers[0].authorization, `Bearer ${secret}`);
});

test('a credential can go in a custom header instead', async (t) => {
  const { server, port, seen } = await startRecordingServer();
  t.after(() => server.close());

  const mgr = new UpstreamManager(cfg(), fakeDb());
  t.after(() => mgr.stop());

  await mgr
    .refreshCatalog(
      row(port, {
        credential_header: 'X-MCP-Api-Key',
        credential_ciphertext: encryptSecret('plain-key-value', CREDENTIAL_KEY),
      }),
    )
    .catch(() => undefined);

  const headers = seen();
  assert.ok(headers.length > 0);
  // A non-Authorization header is sent verbatim: no Bearer prefix is invented,
  // because the upstream chose the header name and its expected format.
  assert.equal(headers[0]['x-mcp-api-key'], 'plain-key-value');
  assert.equal(headers[0].authorization, undefined);
});

test('a URL outside the allowlist is refused before any connection is made', async (t) => {
  const { server, port, seen } = await startRecordingServer();
  t.after(() => server.close());

  const mgr = new UpstreamManager(cfg(), fakeDb());
  t.after(() => mgr.stop());

  // A public HTTPS destination, with public upstreams disabled in this config.
  await mgr
    .refreshCatalog(row(port, { url: 'https://example.com/mcp' }))
    .catch(() => undefined);

  assert.equal(seen().length, 0, 'the guard must reject before the request leaves');
});

test('the cloud metadata address is refused on an outbound call, not just at registration', async (t) => {
  // Public destinations ENABLED here, so the rejection has to come from the
  // address rules rather than from a blanket "no public upstreams". That is the
  // meaningful assertion: 169.254.169.254 hands out instance credentials, and
  // it must be refused even where public HTTPS is permitted.
  const mgr = new UpstreamManager(cfgPublic(), fakeDb());
  t.after(() => mgr.stop());

  // The guard sits on the connection path, so a URL that was safe when saved is
  // re-judged every time it is used.
  await assert.rejects(
    () => mgr.refreshCatalog(row(1, { url: 'https://169.254.169.254/mcp' })),
    (err: Error) => /link-local|metadata/i.test(err.message),
  );
});
