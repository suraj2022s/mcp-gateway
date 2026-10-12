/**
 * Tests for the two pieces of store provisioning that fail silently when wrong.
 *
 * Neither is covered by the end-to-end suite in any useful way. The locking only
 * matters under concurrency the demo never creates, and the secret derivation
 * only matters on a RETRY, which a successful run never performs. Both are the
 * kind of thing that looks fine until the one case it was written for.
 *
 * Imported from dist/, not src/: provisioner.ts pulls in the logger, and Node's
 * type-stripping cannot resolve a `.js` import specifier from a `.ts` entry
 * point. `npm test` builds first, so this exercises the code that actually
 * ships, which is arguably the better target anyway.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { KeyedLock, deriveStoreSecret, STORE_SECRET_KEYS } from '../dist/stores/provisioner.js';

const KEY = randomBytes(32);

// ---------------------------------------------------------------- the lock
//
// Helm does not lock releases. Two operations on the same release can interleave
// and produce a mixed result, and the fix Helm's own maintainers point to is a
// per-release lock in the calling application. The brief also asks that several
// stores provision at the same time, so the requirement is precisely: parallel
// across different stores, serial within one.

test('two operations on the SAME store never overlap', async () => {
  const lock = new KeyedLock();
  let active = 0;
  let maxActive = 0;
  const order: string[] = [];

  const task = (tag: string, ms: number) => async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    order.push(`start:${tag}`);
    await new Promise((r) => setTimeout(r, ms));
    order.push(`end:${tag}`);
    active--;
  };

  // The first is slower, so without a lock the second would finish inside it.
  await Promise.all([
    lock.run('bee', task('first', 40)),
    lock.run('bee', task('second', 5)),
  ]);

  assert.equal(maxActive, 1, 'only one operation per store may be in flight');
  assert.deepEqual(order, ['start:first', 'end:first', 'start:second', 'end:second']);
});

test('operations on DIFFERENT stores do overlap, which the brief asks for', async () => {
  const lock = new KeyedLock();
  let active = 0;
  let maxActive = 0;

  const task = () => async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 30));
    active--;
  };

  await Promise.all([
    lock.run('bee', task()),
    lock.run('cee', task()),
    lock.run('dee', task()),
  ]);

  assert.equal(maxActive, 3, 'different stores must provision concurrently');
});

test('a failed operation releases the lock, so the next one still runs', async () => {
  // The failure mode this prevents: one store fails to provision and that slug
  // can never be operated on again, including to delete it.
  const lock = new KeyedLock();

  await assert.rejects(
    lock.run('bee', async () => {
      throw new Error('helm exploded');
    }),
    /helm exploded/,
  );

  let ran = false;
  await lock.run('bee', async () => {
    ran = true;
  });
  assert.ok(ran, 'a later operation on the same store must still run');
});

test('a rejected predecessor does not reject its successor', async () => {
  const lock = new KeyedLock();
  const failing = lock.run('bee', async () => {
    throw new Error('first fails');
  });
  const following = lock.run('bee', async () => 'second succeeds');

  await assert.rejects(failing);
  assert.equal(await following, 'second succeeds');
});

test('the lock table does not grow without bound', async () => {
  // It is keyed by store slug and lives for the process lifetime, so an entry
  // left behind per store ever provisioned would be a slow leak.
  //
  // The cleanup is EVENTUAL, not synchronous: it runs in a `finally` on the
  // chain, which settles one microtask after the caller's own await resolves.
  // An earlier version of this test asserted immediately after the last await
  // and failed on the final key, having measured the implementation one tick too
  // early rather than found a leak. So: drain the queue, then assert.
  const lock = new KeyedLock();
  for (let i = 0; i < 50; i++) {
    await lock.run(`store-${i}`, async () => undefined);
  }
  await new Promise((r) => setImmediate(r));
  assert.equal(lock.busy, 0, 'settled keys must be removed');
});

// ------------------------------------------------------ secret derivation
//
// Why derived rather than random: provisioning retries with
// `helm upgrade --install`, so a second attempt with fresh random values would
// hand MariaDB a new root password while its data directory still holds the one
// it was initialised with. The database would then reject the application it
// just told to use the new password.

test('the same store and purpose always derive the same secret', () => {
  const a = deriveStoreSecret(KEY, 'bee', 'mariadbRootPassword');
  const b = deriveStoreSecret(KEY, 'bee', 'mariadbRootPassword');
  assert.equal(a, b, 'a retry must reuse the value the database was initialised with');
});

test('different stores get different secrets', () => {
  // Per-store Secrets are a requirement, and the reason one leaked password must
  // not open every store's database.
  const bee = deriveStoreSecret(KEY, 'bee', 'mariadbRootPassword');
  const cee = deriveStoreSecret(KEY, 'cee', 'mariadbRootPassword');
  assert.notEqual(bee, cee);
});

test('different purposes get different secrets within one store', () => {
  // Otherwise the WordPress admin password would equal the database root
  // password, and compromising the storefront would hand over the database.
  const seen = new Set(STORE_SECRET_KEYS.map((k) => deriveStoreSecret(KEY, 'bee', k)));
  assert.equal(
    seen.size,
    STORE_SECRET_KEYS.length,
    'every purpose must derive a distinct value',
  );
});

test('a different platform key derives different secrets', () => {
  const other = randomBytes(32);
  assert.notEqual(
    deriveStoreSecret(KEY, 'bee', 'mariadbRootPassword'),
    deriveStoreSecret(other, 'bee', 'mariadbRootPassword'),
  );
});

test('derived secrets are safe in a --set argument and as a MySQL password', () => {
  // They travel as `secrets.x=VALUE` in argv. A '=' would be read as part of the
  // key/value split, and a comma would be read as a separator between values, so
  // base64url with the padding stripped is the only safe alphabet here.
  for (const key of STORE_SECRET_KEYS) {
    const value = deriveStoreSecret(KEY, 'bee', key);
    assert.match(value, /^[A-Za-z0-9_-]+$/, `${key} must contain no shell or Helm metacharacters`);
    assert.ok(value.length >= 24, `${key} must be long enough to resist guessing`);
  }
});

test('the derived key list covers every secret the chart requires', () => {
  // The chart fails its render when one is missing, which is how the eight
  // WordPress salts were found after the first four were added. This pins the
  // list so a chart change that adds a secret is caught here rather than by a
  // failed provision.
  const expected = [
    'mariadbRootPassword',
    'mariadbPassword',
    'wpAdminPassword',
    'mcpAppPassword',
    'wpAuthKey',
    'wpSecureAuthKey',
    'wpLoggedInKey',
    'wpNonceKey',
    'wpAuthSalt',
    'wpSecureAuthSalt',
    'wpLoggedInSalt',
    'wpNonceSalt',
  ];
  assert.deepEqual(
    [...STORE_SECRET_KEYS].sort(),
    expected.sort(),
    'STORE_SECRET_KEYS must match `grep -rhoE "\\.Values\\.secrets\\.[a-zA-Z0-9_]+" charts/store/templates`',
  );
});
