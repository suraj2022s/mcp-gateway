/**
 * Tests for the GCM authentication tag on stored credentials.
 *
 * WHY THIS FILE EXISTS
 *
 * semgrep's node-crypto gcm-no-tag-length rule found that decryptSecret called
 * createDecipheriv without `authTagLength`. Node accepts GCM tags of 4, 8, 12,
 * 13, 14, 15 or 16 bytes, and setAuthTag takes any of them when the length is
 * not pinned -- while the tag here is parsed out of the STORED string at
 * whatever length it happens to be. So a record carrying a deliberately
 * truncated 4-byte tag was accepted, and a 4-byte tag is forgeable with around
 * 2^32 work instead of 2^128, with GCM truncation attacks able to recover the
 * authentication subkey across repeated attempts.
 *
 * Writing such a record needs access to the credentials table, which is a high
 * bar, so this is hardening rather than a hole. It is tested because the whole
 * purpose of this module is to narrow a blast radius rather than to assume one,
 * and because a control with no test is a claim.
 *
 * The round-trip assertions matter as much as the refusals: pinning a length is
 * an easy way to break decryption of every existing record, and these would
 * catch that immediately.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { encryptSecret, decryptSecret, DecryptFailed } from '../dist/crypto/secretbox.js';

const key = randomBytes(32);
// Deliberately not shaped like a credential. The first version of this was
// 'woo_consumer_secret_abc123', which gitleaks matched as a generic API key and
// which failed CI -- correctly, since the scanner cannot tell a fixture from the
// real thing and should not try. A test about protecting secrets is a poor place
// to write something that looks like one.
const SECRET = 'plaintext-under-test-not-a-credential';

/** Rebuild a stored blob with one field replaced. */
function withField(stored: string, index: number, value: Buffer): string {
  const parts = stored.split('.');
  parts[index] = value.toString('base64url');
  return parts.join('.');
}

test('a value survives the round trip', () => {
  assert.equal(decryptSecret(encryptSecret(SECRET, key), key), SECRET);
});

test('the tag it writes is the full 16 bytes', () => {
  const tag = Buffer.from(encryptSecret(SECRET, key).split('.')[2], 'base64url');
  assert.equal(tag.length, 16);
});

test('a TRUNCATED auth tag is refused', () => {
  // The finding. Every length Node would otherwise have accepted.
  const stored = encryptSecret(SECRET, key);
  const full = Buffer.from(stored.split('.')[2], 'base64url');
  for (const n of [4, 8, 12, 13, 14, 15]) {
    assert.throws(
      () => decryptSecret(withField(stored, 2, full.subarray(0, n)), key),
      (err: unknown) => err instanceof DecryptFailed && /auth tag/.test((err as Error).message),
      `a ${n}-byte tag must be refused by name`,
    );
  }
});

test('an over-long auth tag is refused too', () => {
  const stored = encryptSecret(SECRET, key);
  const full = Buffer.from(stored.split('.')[2], 'base64url');
  assert.throws(
    () => decryptSecret(withField(stored, 2, Buffer.concat([full, Buffer.alloc(4)])), key),
    DecryptFailed,
  );
});

test('a wrong-length nonce is refused', () => {
  // Not the semgrep finding, but the same unchecked-input shape: a nonce other
  // than 12 bytes changes how GCM derives its counter block.
  const stored = encryptSecret(SECRET, key);
  for (const n of [8, 11, 13, 16]) {
    assert.throws(
      () => decryptSecret(withField(stored, 1, randomBytes(n)), key),
      (err: unknown) => err instanceof DecryptFailed && /nonce/.test((err as Error).message),
      `a ${n}-byte nonce must be refused`,
    );
  }
});

test('a full-length but WRONG tag still fails, vaguely', () => {
  // A correct-length tag that does not authenticate is a crypto failure, and
  // the message stays deliberately uninformative -- the usual cause is the
  // wrong key, and crypto internals should not reach a UI.
  const stored = encryptSecret(SECRET, key);
  assert.throws(() => decryptSecret(withField(stored, 2, randomBytes(16)), key), (err: unknown) => {
    assert.ok(err instanceof DecryptFailed);
    assert.match((err as Error).message, /could not decrypt/);
    return true;
  });
});

test('a tampered ciphertext fails', () => {
  const stored = encryptSecret(SECRET, key);
  const ct = Buffer.from(stored.split('.')[3], 'base64url');
  ct[0] ^= 0xff;
  assert.throws(() => decryptSecret(withField(stored, 3, ct), key), DecryptFailed);
});

test('the wrong key fails', () => {
  assert.throws(() => decryptSecret(encryptSecret(SECRET, key), randomBytes(32)), DecryptFailed);
});
