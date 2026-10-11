/**
 * Tests for the security-critical helpers: the SSRF guard, the policy engine,
 * credential encryption and API-key hashing.
 *
 * These exist because each one is a control the threat-model note claims, and a
 * claimed control that is not tested is just a comment.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { assertSafeUpstreamUrl, SsrfBlocked } from '../src/mcp/ssrf.ts';
import { PolicyEngine, isWriteTool } from '../src/auth/policy.ts';
import { encryptSecret, decryptSecret, describeSecret, DecryptFailed } from '../src/crypto/secretbox.ts';
import { generateApiKey, hashApiKey, hashesEqual, keyLookupPrefix } from '../src/auth/keys.ts';
import { randomBytes } from 'node:crypto';

const CLUSTER_POLICY = { allowSuffixes: ['.svc.cluster.local', '.svc'], allowPublicHttps: true };

// ------------------------------------------------------------------- SSRF

test('in-cluster service names are allowed', async () => {
  const r = await assertSafeUpstreamUrl('http://woo-mcp.store-a.svc.cluster.local:3000/mcp', CLUSTER_POLICY);
  assert.equal(r.kind, 'in-cluster');
});

test('a bare service name is treated as in-cluster', async () => {
  const r = await assertSafeUpstreamUrl('http://woo-mcp:3000/mcp', CLUSTER_POLICY);
  assert.equal(r.kind, 'in-cluster');
});

test('the cloud metadata address is blocked over https, by address', async () => {
  // This is the one that matters: it hands out instance credentials. Using
  // https so the check reaches the ADDRESS rules rather than being short-
  // circuited by the "external upstreams must use https" rule.
  await assert.rejects(
    () => assertSafeUpstreamUrl('https://169.254.169.254/latest/meta-data/', CLUSTER_POLICY),
    (err: Error) => err instanceof SsrfBlocked && /link-local|metadata/i.test(err.message),
  );
});

test('the cloud metadata address is blocked over plain http too', async () => {
  // Blocked here by the https requirement. Different rule, same outcome: there
  // is no scheme that reaches it.
  await assert.rejects(
    () => assertSafeUpstreamUrl('http://169.254.169.254/latest/meta-data/', CLUSTER_POLICY),
    SsrfBlocked,
  );
});

test('metadata.google.internal is blocked by name', async () => {
  await assert.rejects(
    () => assertSafeUpstreamUrl('https://metadata.google.internal/', CLUSTER_POLICY),
    SsrfBlocked,
  );
});

test('loopback is blocked', async () => {
  await assert.rejects(() => assertSafeUpstreamUrl('https://127.0.0.1/mcp', CLUSTER_POLICY), SsrfBlocked);
  await assert.rejects(() => assertSafeUpstreamUrl('http://localhost/mcp', CLUSTER_POLICY), SsrfBlocked);
});

test('a private address given directly is blocked, with advice', async () => {
  await assert.rejects(
    () => assertSafeUpstreamUrl('https://10.0.0.5/mcp', CLUSTER_POLICY),
    (err: Error) => err instanceof SsrfBlocked && /Service name/.test(err.message),
  );
});

test('non-http schemes are blocked', async () => {
  for (const url of ['file:///etc/passwd', 'gopher://x/', 'ftp://x/']) {
    await assert.rejects(() => assertSafeUpstreamUrl(url, CLUSTER_POLICY), SsrfBlocked);
  }
});

test('credentials embedded in the URL are refused', async () => {
  await assert.rejects(
    () => assertSafeUpstreamUrl('https://user:pass@example.com/mcp', CLUSTER_POLICY),
    (err: Error) => err instanceof SsrfBlocked && /credential/i.test(err.message),
  );
});

test('an external upstream must use https', async () => {
  await assert.rejects(
    () => assertSafeUpstreamUrl('http://example.com/mcp', CLUSTER_POLICY),
    (err: Error) => err instanceof SsrfBlocked && /https/.test(err.message),
  );
});

test('public upstreams can be disabled entirely', async () => {
  await assert.rejects(
    () => assertSafeUpstreamUrl('https://example.com/mcp', { ...CLUSTER_POLICY, allowPublicHttps: false }),
    SsrfBlocked,
  );
});

test('an unresolvable name fails closed rather than being assumed safe', async () => {
  await assert.rejects(
    () =>
      assertSafeUpstreamUrl(
        'https://this-name-should-not-resolve-urumi-test.invalid/mcp',
        CLUSTER_POLICY,
      ),
    (err: Error) => err instanceof SsrfBlocked && /could not resolve|refusing/.test(err.message),
  );
});

// ----------------------------------------------------------------- policy

function rule(
  role: 'admin' | 'member',
  effect: 'allow' | 'deny',
  opts: { serverId?: string; exposedName?: string },
) {
  return {
    id: Math.random().toString(36).slice(2),
    role,
    server_id: opts.serverId ?? null,
    exposed_name: opts.exposedName ?? null,
    effect,
  };
}

test('with no rules everything is allowed', () => {
  const p = new PolicyEngine([]);
  assert.equal(p.evaluate('member', { exposedName: 'woo__list_orders', serverId: 's1' }).allowed, true);
});

test('a tool-level deny blocks that tool for that role only', () => {
  const p = new PolicyEngine([rule('member', 'deny', { exposedName: 'woo__create_product' })]);
  assert.equal(p.evaluate('member', { exposedName: 'woo__create_product', serverId: 's1' }).allowed, false);
  assert.equal(p.evaluate('admin', { exposedName: 'woo__create_product', serverId: 's1' }).allowed, true);
  assert.equal(p.evaluate('member', { exposedName: 'woo__list_orders', serverId: 's1' }).allowed, true);
});

test('a server-level deny blocks every tool from that server', () => {
  const p = new PolicyEngine([rule('member', 'deny', { serverId: 's2' })]);
  assert.equal(p.evaluate('member', { exposedName: 'fx__list_rates', serverId: 's2' }).allowed, false);
  assert.equal(p.evaluate('member', { exposedName: 'woo__list_orders', serverId: 's1' }).allowed, true);
});

test('a tool-level allow overrides a server-level deny', () => {
  const p = new PolicyEngine([
    rule('member', 'deny', { serverId: 's2' }),
    rule('member', 'allow', { exposedName: 'fx__list_rates' }),
  ]);
  assert.equal(p.evaluate('member', { exposedName: 'fx__list_rates', serverId: 's2' }).allowed, true);
  assert.equal(p.evaluate('member', { exposedName: 'fx__convert', serverId: 's2' }).allowed, false);
});

test('deny wins over allow at the same level', () => {
  const p = new PolicyEngine([
    rule('member', 'allow', { exposedName: 'woo__create_product' }),
    rule('member', 'deny', { exposedName: 'woo__create_product' }),
  ]);
  assert.equal(p.evaluate('member', { exposedName: 'woo__create_product', serverId: 's1' }).allowed, false);
});

test('a denial carries a reason the caller can be shown', () => {
  const p = new PolicyEngine([rule('member', 'deny', { exposedName: 'woo__create_product' })]);
  const d = p.evaluate('member', { exposedName: 'woo__create_product', serverId: 's1' });
  assert.match(d.reason ?? '', /member/);
});

test('filter uses the same decision as evaluate', () => {
  const p = new PolicyEngine([rule('member', 'deny', { exposedName: 'woo__create_product' })]);
  const rows = [
    { exposed_name: 'woo__list_orders', server_id: 's1' },
    { exposed_name: 'woo__create_product', server_id: 's1' },
  ];
  const visible = p.filter('member', rows, (r) => ({
    exposedName: r.exposed_name,
    serverId: r.server_id,
  }));
  assert.deepEqual(visible.map((r) => r.exposed_name), ['woo__list_orders']);
});

test('write tools are recognised regardless of which server they came from', () => {
  assert.equal(isWriteTool('woo__create_product'), true);
  assert.equal(isWriteTool('store-b__update_order_status'), true);
  assert.equal(isWriteTool('woo__list_orders'), false);
});

// ------------------------------------------------------------- credentials

test('a credential round-trips through encryption', () => {
  const key = randomBytes(32);
  const secret = 'Bearer super-secret-upstream-token';
  const stored = encryptSecret(secret, key);
  assert.notEqual(stored, secret);
  assert.ok(!stored.includes('super-secret'));
  assert.equal(decryptSecret(stored, key), secret);
});

test('each encryption uses a fresh nonce, so ciphertexts differ', () => {
  const key = randomBytes(32);
  assert.notEqual(encryptSecret('same', key), encryptSecret('same', key));
});

test('the wrong key cannot decrypt', () => {
  const stored = encryptSecret('x', randomBytes(32));
  assert.throws(() => decryptSecret(stored, randomBytes(32)), DecryptFailed);
});

test('a tampered ciphertext is rejected rather than silently altered', () => {
  // This is what the authentication tag in GCM buys.
  const key = randomBytes(32);
  const stored = encryptSecret('abcdefghij', key);
  const parts = stored.split('.');
  const bytes = Buffer.from(parts[3], 'base64url');
  bytes[0] ^= 0xff;
  parts[3] = bytes.toString('base64url');
  assert.throws(() => decryptSecret(parts.join('.'), key), DecryptFailed);
});

test('describeSecret never returns the secret itself', () => {
  const key = randomBytes(32);
  const stored = encryptSecret('abcd1234secrettail', key);
  const described = describeSecret(stored, key);
  assert.equal(described.set, true);
  assert.equal(described.hint, '…tail');
  assert.ok(!JSON.stringify(described).includes('abcd1234'));
});

test('an absent credential describes as unset', () => {
  assert.deepEqual(describeSecret(null, randomBytes(32)), { set: false });
});

// ---------------------------------------------------------------- api keys

test('a generated key verifies against its stored hash and nothing else', () => {
  const pepper = 'a'.repeat(40);
  const k = generateApiKey(pepper);
  assert.ok(k.plaintext.startsWith('urumi_'));
  assert.ok(hashesEqual(k.hash, hashApiKey(k.plaintext, pepper)));
  assert.ok(!hashesEqual(k.hash, hashApiKey(`${k.plaintext}x`, pepper)));
});

test('the stored hash does not contain the key', () => {
  const k = generateApiKey('b'.repeat(40));
  assert.ok(!k.hash.includes(k.plaintext.slice(6)));
});

test('a different pepper produces a different hash for the same key', () => {
  // This is the property that makes a database dump alone useless.
  const k = generateApiKey('c'.repeat(40));
  assert.notEqual(hashApiKey(k.plaintext, 'c'.repeat(40)), hashApiKey(k.plaintext, 'd'.repeat(40)));
});

test('the lookup prefix is derivable from the presented key', () => {
  const k = generateApiKey('e'.repeat(40));
  assert.equal(keyLookupPrefix(k.plaintext), k.prefix);
  assert.equal(k.prefix.length, 14);
});

test('hashesEqual rejects malformed input instead of comparing empty buffers', () => {
  assert.equal(hashesEqual('abc', 'abcd'), false, 'different lengths');
  // The important case: Buffer.from('zz','hex') does not throw, it returns an
  // empty buffer, so a naive implementation would call these equal.
  assert.equal(hashesEqual('zz'.repeat(32), 'zz'.repeat(32)), false, 'not valid hex');
  assert.equal(hashesEqual('', ''), false, 'empty is never a match');
  assert.equal(hashesEqual('A'.repeat(64), 'A'.repeat(64)), false, 'uppercase is not our format');
  // A genuine pair still matches.
  const h = 'a'.repeat(64);
  assert.equal(hashesEqual(h, h), true);
});
