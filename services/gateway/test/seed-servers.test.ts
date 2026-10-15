/**
 * Tests for SEED_SERVERS parsing.
 *
 * WHY THIS FILE EXISTS
 *
 * The gateway used to register no upstreams at all. The chart deployed the fx
 * and reference workloads, but a row in `upstream_servers` was only ever created
 * by POST /api/servers, so a fresh install came up with every pod healthy and an
 * EMPTY dashboard, and the end-to-end suite failed its "all upstreams report
 * Connected" assertion because there were none. The brief asks specifically that
 * an admin open the dashboard and see the WooCommerce server already registered.
 *
 * It was invisible here because the development cluster had the servers added by
 * hand months of commits ago. Every test passed, the demo worked, and the one
 * path nobody re-ran was the first one a reviewer would take. Published
 * post-mortems of the same shape say it plainly: a passing local run does not
 * prove a fresh-install run, so the fresh path needs its own test.
 *
 * This file covers the parsing half, which is pure and cheap to test. The half
 * that needs a database — does a boot from an empty table actually produce the
 * four servers, the catalogue and the member denials, and does a second boot add
 * nothing — is scripts/verify-cold-start.sh.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
// From dist/, not src/: config.ts now imports a sibling with a compiled `.js`
// specifier, which --experimental-strip-types cannot resolve against the
// TypeScript. See the note in refresh-ttl.test.ts.
import { parseSeedServers } from '../dist/config.js';

/** Run `fn` with SEED_SERVERS set, then restore it. */
function withEnv<T>(value: string | undefined, fn: () => T): T {
  const had = Object.prototype.hasOwnProperty.call(process.env, 'SEED_SERVERS');
  const previous = process.env.SEED_SERVERS;
  if (value === undefined) delete process.env.SEED_SERVERS;
  else process.env.SEED_SERVERS = value;
  try {
    return fn();
  } finally {
    if (had) process.env.SEED_SERVERS = previous;
    else delete process.env.SEED_SERVERS;
  }
}

test('an unset variable seeds nothing, rather than failing to boot', () => {
  // A deployment that deliberately registers everything by hand is valid, and
  // must still start.
  assert.deepEqual(withEnv(undefined, parseSeedServers), []);
});

test('an empty value and an empty array both seed nothing', () => {
  // Helm renders an empty list as "[]", and a chart with the key omitted can
  // render an empty string. Both have to mean the same thing.
  assert.deepEqual(withEnv('', parseSeedServers), []);
  assert.deepEqual(withEnv('[]', parseSeedServers), []);
  assert.deepEqual(withEnv('   ', parseSeedServers), []);
});

test('a well-formed entry parses, including the optional fields', () => {
  const [a, b] = withEnv(
    JSON.stringify([
      { slug: 'woo', name: 'WooCommerce (store-a)', url: 'http://woo.store-a.svc:3000/mcp' },
      {
        slug: 'fx',
        name: 'Currency rates',
        url: 'http://fx.urumi.svc:3000/mcp',
        credentialHeader: 'Authorization',
        credentialFromEnv: 'FX_API_TOKEN',
      },
    ]),
    parseSeedServers,
  );

  assert.equal(a.slug, 'woo');
  assert.equal(a.credentialHeader, undefined, 'an absent credential stays absent');
  assert.equal(a.credentialFromEnv, undefined);

  assert.equal(b.slug, 'fx');
  assert.equal(b.credentialHeader, 'Authorization');
  assert.equal(b.credentialFromEnv, 'FX_API_TOKEN');
});

test('the credential itself is never carried in the config, only the env var name', () => {
  // The whole point of credentialFromEnv. A seed entry travels through a values
  // file and a ConfigMap-shaped env var, so a literal secret in it would be
  // readable by anyone who can describe the Deployment. The parser must not
  // invent a field that could hold one.
  const [only] = withEnv(
    JSON.stringify([
      {
        slug: 'fx',
        name: 'fx',
        url: 'http://fx:3000/mcp',
        credentialFromEnv: 'FX_API_TOKEN',
        // A hostile or careless values file might include this. It must not
        // survive parsing into something the seeder would use.
        credential: 'super-secret-token',
      },
    ]),
    parseSeedServers,
  );
  assert.equal(
    (only as unknown as Record<string, unknown>).credential,
    undefined,
    'a literal credential in a seed entry must be dropped, not carried through',
  );
});

test('invalid JSON throws at boot instead of seeding nothing', () => {
  // The important half of this test is "instead of seeding nothing". A silent
  // skip would reproduce the exact failure the feature exists to prevent: every
  // pod healthy, and an empty dashboard. Failing to start is loud and findable.
  assert.throws(() => withEnv('{not json', parseSeedServers), /not valid JSON/);
});

test('a JSON value that is not an array throws', () => {
  assert.throws(() => withEnv('{"slug":"woo"}', parseSeedServers), /must be a JSON array/);
  assert.throws(() => withEnv('"woo"', parseSeedServers), /must be a JSON array/);
});

test('a missing or empty required field throws, naming the field and the index', () => {
  // Naming both matters: the operator is looking at a values file, and "entry 1
  // is missing url" is actionable where "invalid config" is not.
  for (const field of ['slug', 'name', 'url']) {
    const entry: Record<string, string> = {
      slug: 'woo',
      name: 'WooCommerce',
      url: 'http://woo:3000/mcp',
    };
    delete entry[field];
    assert.throws(
      () => withEnv(JSON.stringify([entry]), parseSeedServers),
      new RegExp(`SEED_SERVERS\\[0\\].*"${field}"`),
      `a missing ${field} should throw and name it`,
    );

    // Present but empty is the same mistake, usually a values key left blank.
    const blank = { ...entry, [field]: '' };
    assert.throws(
      () => withEnv(JSON.stringify([blank]), parseSeedServers),
      new RegExp(`SEED_SERVERS\\[0\\].*"${field}"`),
      `an empty ${field} should throw too`,
    );
  }
});

test('the failing index is the real one, so the operator looks at the right entry', () => {
  const good = { slug: 'woo', name: 'WooCommerce', url: 'http://woo:3000/mcp' };
  assert.throws(
    () => withEnv(JSON.stringify([good, good, { slug: 'fx', name: 'fx' }]), parseSeedServers),
    /SEED_SERVERS\[2\]/,
  );
});

test('a non-string field is rejected rather than coerced', () => {
  // YAML turns an unquoted value into a number or boolean readily enough that
  // this is a realistic mistake, and a slug of 123 would produce a tool prefix
  // no grammar allows.
  assert.throws(
    () =>
      withEnv(
        JSON.stringify([{ slug: 123, name: 'n', url: 'http://u:3000/mcp' }]),
        parseSeedServers,
      ),
    /"slug"/,
  );
});
