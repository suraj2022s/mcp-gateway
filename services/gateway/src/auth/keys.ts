/**
 * Per-user API keys for the MCP endpoint.
 *
 * FORMAT
 *
 *     urumi_<43 chars base64url>      (32 bytes of CSPRNG entropy)
 *
 * The first 14 characters are stored in clear as a `prefix` so verification is
 * one indexed lookup. The rest is never stored.
 *
 * WHY HMAC-SHA256 AND NOT BCRYPT
 *
 * bcrypt, scrypt and argon2 are deliberately slow, which is correct for
 * passwords because passwords are low-entropy and guessable. An API key here is
 * 32 bytes from a CSPRNG: there is nothing to guess, so slowness buys no
 * security. It does buy latency, and it would be paid on EVERY MCP tool call,
 * which is the hot path of the whole system. A keyed hash with a server-side
 * pepper gives what actually matters: a database dump alone does not yield
 * working keys, because the pepper lives in a Kubernetes Secret and not in the
 * database.
 *
 * Comparison is constant-time, so a timing signal cannot be used to recover a
 * hash byte by byte.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const KEY_PREFIX = 'urumi_';
/** Characters of the full key kept in clear for lookup, including the prefix. */
const LOOKUP_PREFIX_LENGTH = 14;

export interface GeneratedKey {
  /** Shown to the user exactly once. */
  plaintext: string;
  prefix: string;
  hash: string;
}

export function generateApiKey(pepper: string): GeneratedKey {
  const secret = randomBytes(32).toString('base64url');
  const plaintext = `${KEY_PREFIX}${secret}`;
  return {
    plaintext,
    prefix: plaintext.slice(0, LOOKUP_PREFIX_LENGTH),
    hash: hashApiKey(plaintext, pepper),
  };
}

export function hashApiKey(plaintext: string, pepper: string): string {
  return createHmac('sha256', pepper).update(plaintext).digest('hex');
}

export function keyLookupPrefix(plaintext: string): string {
  return plaintext.slice(0, LOOKUP_PREFIX_LENGTH);
}

/** Exactly the shape hashApiKey produces: 64 lowercase hex characters. */
const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * Constant-time compare of two sha256 hex digests.
 *
 * Both inputs are validated before decoding, which is not pedantry:
 * `Buffer.from('zz', 'hex')` does not throw, it silently returns an EMPTY
 * buffer, so two malformed strings of equal length would decode to two empty
 * buffers and compare equal. Our hashes are always well-formed in practice, but
 * a comparison function that can return true for garbage is the wrong thing to
 * have sitting on the authentication path.
 */
export function hashesEqual(a: string, b: string): boolean {
  if (!SHA256_HEX.test(a) || !SHA256_HEX.test(b)) return false;
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Pull the bearer token out of an Authorization header.
 *
 * Only `Bearer` is accepted. There is deliberately no fallback to a query
 * parameter: a key in a URL ends up in access logs, proxy logs and browser
 * history. And there is no anonymous path at all, because an auth handler that
 * falls back to an empty identity when validation fails is precisely how
 * LiteLLM's CVE-2026-59822 turned a fabricated header into full tool access.
 */
export function bearerFromHeader(header: string | undefined): string | undefined {
  if (!header) return undefined;
  // No regex, deliberately. This runs on an attacker-supplied header on the
  // authentication path, and a prefix check plus a slice is linear by
  // construction rather than by argument about backtracking. The old
  // /^Bearer\s+(.+)$/i was in fact fine -- anchored, and Node caps headers at
  // 16 KB -- but "fine because of two separate facts" is weaker than "fine
  // because there is nothing to backtrack".
  const t = header.trim();
  if (t.length < 7) return undefined;
  if (t.slice(0, 6).toLowerCase() !== 'bearer') return undefined;
  const sep = t.charCodeAt(6);
  // One whitespace character must separate the scheme from the token.
  if (sep !== 32 && sep !== 9) return undefined;
  const token = t.slice(7).trim();
  return token.length > 0 ? token : undefined;
}
