/**
 * Encryption for upstream credentials at rest.
 *
 * AES-256-GCM with a random 96-bit nonce per encryption, under a key supplied
 * from a Kubernetes Secret. GCM is authenticated, so a tampered ciphertext
 * fails to decrypt rather than silently yielding altered plaintext.
 *
 * WHY ENCRYPT AT ALL, GIVEN THE DATABASE IS ALREADY PRIVATE
 *
 * Because the brief's threat model asks what a member can do with a credential
 * they never see. Encrypting with a key held outside the database means a
 * database backup, a logged query, a `pg_dump` in someone's downloads folder, or
 * read access to the volume does not hand over the upstream credentials. It
 * narrows the blast radius from "anyone who reads the DB" to "anyone who also
 * holds the Secret".
 *
 * MCPJungle, the closest prior art to this layer, stores upstream bearer tokens
 * in plaintext with a TODO in the code, which is a concrete illustration of why
 * this is worth doing rather than assuming.
 *
 * The stored format is versioned so the scheme can change later without
 * ambiguity about how to read old rows.
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const VERSION = 'v1';
const ALGO = 'aes-256-gcm';
const NONCE_BYTES = 12;

/*
 * The GCM authentication tag length, pinned at the full 16 bytes.
 *
 * Node accepts tags of 4, 8, 12, 13, 14, 15 or 16 bytes, and `setAuthTag` will
 * take any of them unless `authTagLength` is given to createDecipheriv. The tag
 * here is parsed out of the STORED string at whatever length it happens to be,
 * so a blob carrying a deliberately truncated 4-byte tag was accepted -- and a
 * 4-byte tag is forgeable with around 2^32 work rather than 2^128, with GCM
 * truncation attacks able to recover the authentication subkey from repeated
 * attempts.
 *
 * Reaching that requires write access to the credentials table, which is a high
 * bar. But this file exists to narrow a blast radius rather than to assume one,
 * and the cost of pinning the length is one option and one comparison. Found by
 * semgrep's node-crypto gcm-no-tag-length rule.
 */
const TAG_BYTES = 16;

export class DecryptFailed extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DecryptFailed';
  }
}

/** Returns `v1.<nonce>.<tag>.<ciphertext>`, all base64url. */
export function encryptSecret(plaintext: string, key: Buffer): string {
  if (key.length !== 32) throw new Error('credential key must be 32 bytes');
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(ALGO, key, nonce, { authTagLength: TAG_BYTES });
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, nonce.toString('base64url'), tag.toString('base64url'), ct.toString('base64url')].join(
    '.',
  );
}

export function decryptSecret(stored: string, key: Buffer): string {
  const parts = stored.split('.');
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new DecryptFailed('stored credential is not in the expected v1 format');
  }
  // Parsed and length-checked OUTSIDE the try, deliberately.
  //
  // The catch below rewrites every error into one vague message, which is right
  // for a crypto failure and wrong for a malformed stored value: a specific
  // DecryptFailed thrown inside the try would be swallowed and replaced. These
  // two cases are a corrupt or tampered record and should say so. Buffer.from
  // with base64url does not throw on bad input, it returns what it could
  // decode, so there is nothing here that needs catching.
  const nonce = Buffer.from(parts[1], 'base64url');
  const tag = Buffer.from(parts[2], 'base64url');
  const ct = Buffer.from(parts[3], 'base64url');
  if (nonce.length !== NONCE_BYTES) {
    throw new DecryptFailed(
      `stored credential has a ${nonce.length}-byte nonce; expected ${NONCE_BYTES}`,
    );
  }
  // authTagLength would refuse a short tag on its own. This refuses it by name.
  if (tag.length !== TAG_BYTES) {
    throw new DecryptFailed(
      `stored credential has a ${tag.length}-byte auth tag; expected ${TAG_BYTES}`,
    );
  }

  try {
    const decipher = createDecipheriv(ALGO, key, nonce, { authTagLength: TAG_BYTES });
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch {
    // Deliberately vague: the usual cause is the wrong key, and echoing crypto
    // internals into an error that may reach a UI helps nobody.
    throw new DecryptFailed(
      'could not decrypt the stored credential. The most likely cause is that ' +
        'CREDENTIAL_ENCRYPTION_KEY changed since it was written.',
    );
  }
}

/**
 * What the admin API returns in place of a credential.
 *
 * The field is write-only: reads never return the secret, only whether one is
 * set and a short tail so a human can tell two credentials apart. Anything more
 * would put the credential in a browser, which is exactly what the brief says
 * must never happen.
 */
export function describeSecret(stored: string | null | undefined, key: Buffer): {
  set: boolean;
  hint?: string;
} {
  if (!stored) return { set: false };
  try {
    const plain = decryptSecret(stored, key);
    const tail = plain.length > 4 ? plain.slice(-4) : '';
    return { set: true, hint: tail ? `…${tail}` : '(set)' };
  } catch {
    return { set: true, hint: '(undecryptable)' };
  }
}
