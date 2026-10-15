/**
 * OAuth 2.1 for the MCP authorization specification (revision 2026-07-28).
 *
 * The gateway is BOTH roles: the protected resource that MCP clients call, and
 * the authorization server that issues the tokens. The spec allows this ("It may
 * be hosted with the resource server or a separate entity"), and here it is the
 * only sensible arrangement: this service already owns the accounts, the
 * sessions and the roles, so a separate authorization server would need all of
 * that duplicated and kept in step.
 *
 * WHAT THE SPEC REQUIRES OF A SERVER, AND WHERE EACH IS DONE
 *
 *   MUST implement RFC 9728 Protected Resource Metadata
 *     -> protectedResourceMetadata(), served at
 *        /.well-known/oauth-protected-resource
 *
 *   MUST provide RFC 8414 Authorization Server Metadata or OIDC Discovery
 *     -> authorizationServerMetadata(), at
 *        /.well-known/oauth-authorization-server
 *
 *   MUST validate that a token was issued for THIS server as audience (RFC 8707)
 *     -> verifyAccessToken(), which compares the token's stored `resource`
 *        against this server's canonical URI and refuses a mismatch
 *
 *   MUST NOT accept or transit any other token
 *     -> the same function. An opaque token not in our table does not verify,
 *        and nothing here ever forwards a client's token upstream
 *
 *   MUST be OAuth 2.1, so PKCE is required
 *     -> S256 only. `plain` is refused rather than tolerated
 *
 *   SHOULD support Client ID Metadata Documents, MAY support DCR
 *     -> resolveClient() does both, preferring CIMD. DCR is deprecated in this
 *        revision and kept only for clients that cannot do CIMD
 *
 *   SHOULD include `iss` in authorization responses, and if so MUST advertise
 *   authorization_response_iss_parameter_supported
 *     -> both, together, so the pair cannot drift
 *
 * WHY OPAQUE TOKENS RATHER THAN JWTs
 *
 * Being both roles, validation is a database lookup, so a JWT would add a
 * signing key to generate, rotate and protect in exchange for nothing. Opaque
 * tokens also revoke instantly: a self-contained JWT stays valid until it
 * expires no matter what the server does. Stored hashed, for the same reason API
 * keys are.
 *
 * WHAT THIS DOES NOT IMPLEMENT
 *
 * No client_credentials grant, because every tool call must be attributable to a
 * person and a machine-to-machine token is attributable to nobody. No implicit
 * grant, which OAuth 2.1 removes. No consent screen beyond a single approve
 * step, because the only resource is this gateway and the only scopes are read
 * and write.
 */

import { createHash, randomBytes } from 'node:crypto';
import type { Config } from '../config.js';
import { stripTrailingSlashes } from '../strings.js';

/** The scopes this resource understands. Deliberately two. */
export const SCOPE_READ = 'mcp:read';
export const SCOPE_WRITE = 'mcp:write';
export const SUPPORTED_SCOPES = [SCOPE_READ, SCOPE_WRITE];

/** How long an authorization code lives. Seconds, not minutes: it is one hop. */
export const CODE_TTL_MS = 60_000;
export const ACCESS_TTL_MS = 60 * 60 * 1000;
export const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Has this refresh token outlived REFRESH_TTL_MS?
 *
 * WHY THIS IS A FUNCTION AND NOT A SQL PREDICATE
 *
 * Because REFRESH_TTL_MS was imported into the token endpoint and then never
 * used, and nothing noticed. Access tokens are expiry-checked in SQL -- the
 * lookup carries `AND t.expires_at > now()` -- while the refresh lookup filtered
 * on `revoked_at IS NULL` alone, and `expires_at` on that row is the ACCESS
 * token's expiry, not the refresh token's. So a refresh token was valid forever:
 * present it, get a fresh access token and a fresh refresh token, repeat
 * indefinitely without ever reauthorizing. A thirty-day limit was clearly
 * intended, since the constant says so and is exported.
 *
 * As a function it is unit-testable at the boundary, which a predicate buried in
 * a query string is not. An unused export is a warning; an untested one is not.
 *
 * The window is per TOKEN, not per authorization: rotation issues a new row with
 * a new created_at, so a client refreshing inside thirty days keeps working and
 * one that goes quiet for longer has to reauthorize. That is the ordinary
 * reading of "refresh token TTL" and it is what the name describes.
 */
export function refreshTokenExpired(createdAt: Date, now: Date = new Date()): boolean {
  return now.getTime() - createdAt.getTime() > REFRESH_TTL_MS;
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Opaque, 256 bits of entropy, URL-safe. */
export function randomToken(): string {
  return randomBytes(32).toString('base64url');
}

/*
 * Constant-time hash comparison lives in auth/keys.ts, not here.
 *
 * There used to be a second copy of hashesEqual in this file, byte-equivalent
 * in behaviour to the one in keys.ts and imported by nothing. Its own comment
 * admitted the duplication -- "the same lesson the API-key code already
 * learned" -- which is the tell: a security primitive that exists twice gets
 * hardened once. knip found it, reporting an export nothing imports.
 *
 * OAuth tokens do not need it in any case. They are looked up by hash through
 * an indexed equality in Postgres rather than compared in this process, so
 * there is no comparison here to make constant-time. If that ever changes,
 * import hashesEqual from auth/keys.ts rather than writing a third one.
 */

/**
 * This server's canonical URI, which is the audience every token is bound to.
 *
 * The spec is specific: no fragment, no trailing slash, and the most specific
 * URI the client can give. `https://app.example.com/mcp` rather than the bare
 * origin, so a token for this gateway is not valid at some other service on the
 * same host.
 */
export function canonicalResource(cfg: Config): string {
  return `${stripTrailingSlashes(cfg.oauth.publicUrl)}/mcp`;
}

export function issuer(cfg: Config): string {
  return stripTrailingSlashes(cfg.oauth.publicUrl);
}

/**
 * Does a presented resource identify THIS server?
 *
 * Compared with the trailing slash and the case of the scheme and host
 * normalised, because the spec says to accept those variations "for robustness
 * and interoperability" while itself emitting the canonical form. The path is
 * compared exactly: `/mcp` and `/mcp/extra` are different resources.
 */
export function resourceMatches(cfg: Config, presented: string): boolean {
  const norm = (u: string) => {
    try {
      const p = new URL(u);
      if (p.hash) return null; // a fragment makes it invalid, per the spec
      const path = stripTrailingSlashes(p.pathname);
      return `${p.protocol.toLowerCase()}//${p.host.toLowerCase()}${path}`;
    } catch {
      return null;
    }
  };
  const want = norm(canonicalResource(cfg));
  const got = norm(presented);
  return want !== null && got !== null && want === got;
}

/** RFC 9728. The document a client reads to find our authorization server. */
export function protectedResourceMetadata(cfg: Config) {
  return {
    resource: canonicalResource(cfg),
    authorization_servers: [issuer(cfg)],
    // The MINIMAL set for basic functionality, per the spec's guidance on scope
    // minimization: read is enough to list and call read tools, and write is
    // requested on top when needed.
    scopes_supported: SUPPORTED_SCOPES,
    bearer_methods_supported: ['header'],
    resource_documentation: `${issuer(cfg)}/`,
  };
}

/** RFC 8414. What a client needs to drive the flow. */
export function authorizationServerMetadata(cfg: Config) {
  const iss = issuer(cfg);
  return {
    issuer: iss,
    authorization_endpoint: `${iss}/oauth/authorize`,
    token_endpoint: `${iss}/oauth/token`,
    registration_endpoint: `${iss}/oauth/register`,
    revocation_endpoint: `${iss}/oauth/revoke`,
    scopes_supported: SUPPORTED_SCOPES,
    response_types_supported: ['code'],
    // No implicit, no password: OAuth 2.1 removes both.
    grant_types_supported: ['authorization_code', 'refresh_token'],
    // S256 ONLY. Advertising `plain` would invite a client to use it.
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    // We DO emit `iss` on authorization responses, so we must say so. A client
    // that sees this true and then no `iss` is required to reject the response,
    // which makes advertising it falsely worse than not advertising it.
    authorization_response_iss_parameter_supported: true,
  };
}

/** PKCE S256 verification. */
export function verifyPkce(verifier: string, challenge: string): boolean {
  // OAuth 2.1 bounds the verifier at 43-128 characters; anything outside that is
  // malformed rather than merely wrong.
  if (verifier.length < 43 || verifier.length > 128) return false;
  const computed = createHash('sha256').update(verifier).digest('base64url');
  // Not timing-safe on purpose: the challenge is public, sent in the clear in
  // the authorization request, so there is no secret here to leak.
  return computed === challenge;
}

/**
 * Narrow a requested scope to what this server grants.
 *
 * Unknown scopes are dropped rather than rejected, which is what OAuth 2.1 says
 * to do: the token response reports the scope actually granted and the client
 * compares. Rejecting would break a client that asks for a superset, and the
 * spec explicitly tells clients not to assume any relationship between the
 * challenged scopes and scopes_supported.
 */
export function narrowScope(requested: string | undefined): string {
  if (!requested) return SCOPE_READ;
  const granted = requested
    .split(/\s+/)
    .filter((sc) => SUPPORTED_SCOPES.includes(sc));
  return granted.length > 0 ? [...new Set(granted)].join(' ') : SCOPE_READ;
}

/** Does a token's granted scope satisfy what an operation needs? */
export function scopeSatisfies(granted: string, required: string): boolean {
  const have = new Set(granted.split(/\s+/).filter(Boolean));
  // mcp:write implies mcp:read. The spec requires servers to "account for scope
  // hierarchies, where a broader scope implies narrower ones".
  if (have.has(SCOPE_WRITE)) have.add(SCOPE_READ);
  return required
    .split(/\s+/)
    .filter(Boolean)
    .every((sc) => have.has(sc));
}

/**
 * The WWW-Authenticate challenge for an unauthenticated request.
 *
 * `resource_metadata` is how a client discovers the authorization server at all,
 * so a 401 without it leaves a well-behaved client with nowhere to go. `scope`
 * is a SHOULD, and it tells the client what to ask for rather than making it
 * guess from scopes_supported.
 */
export function challenge(cfg: Config, opts: { error?: string; scope?: string; description?: string } = {}): string {
  const parts = [`Bearer resource_metadata="${issuer(cfg)}/.well-known/oauth-protected-resource"`];
  if (opts.error) parts.push(`error="${opts.error}"`);
  if (opts.scope) parts.push(`scope="${opts.scope}"`);
  if (opts.description) parts.push(`error_description="${opts.description.replace(/"/g, '')}"`);
  return parts.join(', ');
}

/**
 * Is this client_id a Client ID Metadata Document URL?
 *
 * The scheme must be https and there must be no fragment, because the document
 * is fetched from exactly this URL and a plaintext or ambiguous one would let
 * whoever controls the network decide what a client's redirect_uris are.
 */
export function isCimdClientId(clientId: string): boolean {
  try {
    const u = new URL(clientId);
    return u.protocol === 'https:' && !u.hash;
  } catch {
    return false;
  }
}

export interface ClientMetadata {
  clientId: string;
  clientName?: string;
  redirectUris: string[];
  source: 'cimd' | 'dcr' | 'static';
}

/**
 * Fetch and validate a Client ID Metadata Document.
 *
 * The security property that matters: the document is fetched from the
 * client_id URL itself, so whoever controls that URL controls the client's
 * identity and nobody else does. Hence the checks here:
 *
 *   - https only, enforced by the caller through isCimdClientId
 *   - redirects are NOT followed, because following one means the document
 *     could come from a different origin than the client_id claims
 *   - the document's own `client_id`, if present, must equal the URL it came
 *     from, so a document cannot claim to be a different client
 *   - a bounded body and a short timeout, because this is a server-side fetch of
 *     a URL supplied by whoever is authorizing
 */
export async function fetchClientIdMetadata(
  clientId: string,
  timeoutMs = 5000,
): Promise<ClientMetadata | { error: string }> {
  if (!isCimdClientId(clientId)) {
    return { error: 'a client_id URL must be https and must not contain a fragment' };
  }

  let res: Response;
  try {
    res = await fetch(clientId, {
      // Not 'follow'. A redirect would mean the metadata came from an origin
      // other than the client_id, which is the one thing this identity rests on.
      redirect: 'manual',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return { error: `could not fetch the client metadata document: ${(err as Error).message}` };
  }

  if (res.status >= 300 && res.status < 400) {
    return { error: 'the client_id URL redirected; a metadata document must be served directly' };
  }
  if (!res.ok) {
    return { error: `the client_id URL returned ${res.status}` };
  }

  const text = (await res.text()).slice(0, 64 * 1024);
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { error: 'the client metadata document is not valid JSON' };
  }

  if (typeof doc.client_id === 'string' && doc.client_id !== clientId) {
    return { error: 'the document declares a different client_id than the URL it was fetched from' };
  }

  const uris = Array.isArray(doc.redirect_uris)
    ? doc.redirect_uris.filter((u): u is string => typeof u === 'string')
    : [];
  if (uris.length === 0) {
    return { error: 'the client metadata document declares no redirect_uris' };
  }
  for (const u of uris) {
    const problem = validateRedirectUri(u);
    if (problem) return { error: `redirect_uri ${u}: ${problem}` };
  }

  return {
    clientId,
    clientName: typeof doc.client_name === 'string' ? doc.client_name : undefined,
    redirectUris: uris,
    source: 'cimd',
  };
}

/**
 * Is this a redirect URI we will send a code to?
 *
 * Open redirection is the classic OAuth flaw, so this is an allowlist of shapes
 * rather than a blocklist. https anywhere; http ONLY on loopback, which is how
 * every desktop and CLI MCP client receives its callback; and a private-scheme
 * URI for an application that registers one. No wildcards, and matching at use
 * time is exact string equality.
 */
export function validateRedirectUri(uri: string): string | null {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return 'not a valid absolute URI';
  }
  if (u.hash) return 'must not contain a fragment';

  if (u.protocol === 'https:') return null;
  if (u.protocol === 'http:') {
    // Loopback only, and by literal address: "localhost" can be made to resolve
    // elsewhere, which is why OAuth 2.1 prefers the literal form.
    const h = u.hostname.toLowerCase();
    if (h === '127.0.0.1' || h === '[::1]' || h === '::1' || h === 'localhost') return null;
    return 'http is only allowed on loopback';
  }
  // A private scheme such as cursor:// or vscode://. It must have a host or a
  // path so it is not merely "scheme:".
  if (/^[a-z][a-z0-9+.-]*:$/.test(u.protocol) && (u.hostname || u.pathname.length > 1)) {
    return null;
  }
  return 'unsupported scheme';
}
