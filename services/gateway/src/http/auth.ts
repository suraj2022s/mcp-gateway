/**
 * Request authentication for both faces of the gateway.
 *
 * TWO CREDENTIAL TYPES, ONE IDENTITY
 *
 *  - An API key (`Authorization: Bearer urumi_…`) is how external MCP clients
 *    connect.
 *  - A session cookie is how the dashboard connects.
 *
 * Both resolve to the same GatewayPrincipal, which is what lets the chat agent
 * act as the logged-in user through exactly the same code path as Claude Code.
 * There is no second permission system for the agent to drift out of sync with.
 *
 * FAIL CLOSED
 *
 * An unknown, malformed or revoked credential produces 401 and nothing else.
 * There is deliberately no anonymous fallback, because "if validation fails,
 * continue with an empty identity" is how LiteLLM's CVE-2026-59822 turned a
 * fabricated Authorization header into full tool access.
 */

import type { Request, Response, NextFunction } from 'express';
import type { AuthInfo } from '@modelcontextprotocol/server';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import { challenge, resourceMatches, scopeSatisfies, sha256, SCOPE_READ } from '../auth/oauth.js';
import { bearerFromHeader, hashApiKey, hashesEqual, keyLookupPrefix, KEY_PREFIX } from '../auth/keys.js';
import { hashSessionToken } from '../auth/password.js';
import type { GatewayPrincipal } from '../mcp/server.js';
import { log } from '../log.js';

export const SESSION_COOKIE = 'urumi_session';

declare module 'express-serve-static-core' {
  interface Request {
    /** Our own resolved identity, used by the REST API. */
    principal?: GatewayPrincipal;
    /**
     * What the MCP SDK reads. `toNodeHandler` forwards this into the handler as
     * its pass-through `authInfo`, and it is the only channel by which identity
     * reaches a tool handler.
     */
    auth?: AuthInfo;
  }
}

/** Minimal cookie parsing; avoids a dependency for one header. */
function readCookie(req: Request, name: string): string | undefined {
  const raw = req.headers.cookie;
  if (!raw) return undefined;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return undefined;
}

/**
 * Resolve an API key to a principal.
 *
 * The lookup is by clear prefix, then a constant-time hash comparison, so this
 * is one indexed query regardless of how many keys exist and leaks no timing
 * signal about the secret.
 */
export async function principalFromApiKey(
  db: Db,
  cfg: Config,
  presented: string,
): Promise<GatewayPrincipal | undefined> {
  if (!presented.startsWith(KEY_PREFIX)) return undefined;

  const candidates = await db.findKeysByPrefix(keyLookupPrefix(presented));
  if (candidates.length === 0) return undefined;

  const presentedHash = hashApiKey(presented, cfg.apiKeyPepper);
  for (const row of candidates) {
    if (!hashesEqual(row.key_hash, presentedHash)) continue;

    // Revocation is checked AFTER the hash matches, so a revoked key and a
    // wrong key are indistinguishable in timing.
    if (row.revoked_at) {
      log.info('rejected revoked api key', { keyId: row.id, userId: row.user_id });
      return undefined;
    }

    const user = await db.findUserById(row.user_id);
    if (!user) return undefined;

    void db.touchApiKey(row.id);
    return {
    authMethod: 'api-key',
      userId: user.id,
      userEmail: user.email,
      role: user.role,
      apiKeyId: row.id,
      actor: 'mcp',
    };
  }
  return undefined;
}

export async function principalFromSession(
  db: Db,
  token: string,
): Promise<GatewayPrincipal | undefined> {
  const row = await db.findSession(hashSessionToken(token));
  if (!row) return undefined;
  return {
    authMethod: 'session',
    userId: row.id,
    userEmail: row.email,
    role: row.role,
    apiKeyId: null,
    // The dashboard chat agent runs under this identity, and its calls are
    // recorded as actor 'chat' so an admin can tell them apart from an external
    // client's while still attributing them to the right person.
    actor: 'chat',
  };
}

/** Accepts either credential. Used by the REST API. */
export function requireAnyAuth(db: Db, cfg: Config) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const bearer = bearerFromHeader(req.headers.authorization);
    if (bearer) {
      const p = await principalFromApiKey(db, cfg, bearer);
      if (p) {
        req.principal = p;
        next();
        return;
      }
      res.status(401).json({ error: 'invalid or revoked API key' });
      return;
    }

    const cookie = readCookie(req, SESSION_COOKIE);
    if (cookie) {
      const p = await principalFromSession(db, cookie);
      if (p) {
        req.principal = p;
        next();
        return;
      }
    }

    res.status(401).json({ error: 'authentication required' });
  };
}

export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (req.principal?.role !== 'admin') {
    res.status(403).json({ error: 'this operation requires the admin role' });
    return;
  }
  next();
}

/**
 * Authentication for the MCP endpoint itself.
 *
 * Returns the principal, or writes the 401 and returns undefined.
 *
 * THREE CREDENTIALS, ONE ENDPOINT
 *
 *   an API key          the mandatory per-user credential, hashed and revocable
 *   an OAuth token      when cfg.oauth.enabled, per the MCP authorization spec
 *   a session cookie    the dashboard chat agent, which is just another client
 *
 * A bearer token could be either an API key or an OAuth access token, and they
 * are indistinguishable by shape, so both are tried. The API key first, because
 * it is the cheaper lookup and the commoner case.
 *
 * `resource_metadata` is included in the WWW-Authenticate header ONLY when OAuth
 * is enabled. RFC 9728 makes it the sole way a client discovers the
 * authorization server, so omitting it would leave a well-behaved client with
 * nowhere to go. Advertising it when OAuth is OFF would be worse: the client
 * would discover a flow that cannot complete, turning a clear "bad key" into a
 * confusing discovery failure.
 */
export async function authenticateMcpRequest(
  db: Db,
  cfg: Config,
  req: Request,
  res: Response,
): Promise<GatewayPrincipal | undefined> {
  const bearer = bearerFromHeader(req.headers.authorization);

  if (bearer) {
    const p = await principalFromApiKey(db, cfg, bearer);
    if (p) return p;

    if (cfg.oauth.enabled) {
      const viaOAuth = await principalFromOAuthToken(db, cfg, bearer, res);
      // undefined with the response already written means the token WAS an
      // OAuth token and failed a specific check, which has its own 401 or 403.
      if (viaOAuth === 'handled') return undefined;
      if (viaOAuth) return viaOAuth;
    }

    res
      .status(401)
      .set(
        'WWW-Authenticate',
        cfg.oauth.enabled
          ? challenge(cfg, { error: 'invalid_token', scope: SCOPE_READ, description: 'unknown or revoked credential' })
          : 'Bearer error="invalid_token", error_description="unknown or revoked API key"',
      )
      .json({ error: 'invalid or revoked credential' });
    return undefined;
  }

  // The dashboard chat agent connects to this same endpoint with its session
  // cookie, which is what makes it "just another MCP client".
  const cookie = readCookie(req, SESSION_COOKIE);
  if (cookie) {
    const p = await principalFromSession(db, cookie);
    if (p) return p;
  }

  res
    .status(401)
    .set(
      'WWW-Authenticate',
      cfg.oauth.enabled
        ? // With OAuth on, this is the challenge that STARTS the flow: the client
          // reads resource_metadata, discovers the authorization server and
          // authorizes. Without it an OAuth-capable client cannot begin.
          challenge(cfg, { scope: SCOPE_READ, description: 'authorization required' })
        : 'Bearer error="invalid_request", error_description="an API key is required"',
    )
    .json({ error: cfg.oauth.enabled ? 'authorization required' : 'an API key is required' });
  return undefined;
}

/**
 * Validate an OAuth access token, per the spec's requirements for a resource
 * server.
 *
 * Returns a principal, the string 'handled' when it has written its own error
 * response, or undefined when the token simply is not one of ours and the caller
 * should carry on.
 *
 * The audience check is the load-bearing one. The spec is explicit: a server
 * "MUST validate that access tokens were issued specifically for them as the
 * intended audience" and "MUST NOT accept or transit any other tokens". Without
 * it, a token a user issued for a different MCP server would work here, which is
 * exactly the confused-deputy problem RFC 8707 exists to prevent.
 */
async function principalFromOAuthToken(
  db: Db,
  cfg: Config,
  bearer: string,
  res: Response,
): Promise<GatewayPrincipal | 'handled' | undefined> {
  const row = await db.findOAuthTokenByHash(sha256(bearer));
  if (!row) return undefined; // not an OAuth token of ours; let the caller 401

  // Audience. A token issued for another resource is refused even though it is
  // a token we minted and it has not expired.
  if (!resourceMatches(cfg, row.resource)) {
    res
      .status(401)
      .set(
        'WWW-Authenticate',
        challenge(cfg, {
          error: 'invalid_token',
          description: 'this token was issued for a different resource',
        }),
      )
      .json({ error: 'the token audience does not match this server' });
    return 'handled';
  }

  // Scope. Listing and calling need mcp:read at minimum; the per-tool write
  // check happens in the policy engine, which already knows which tools write.
  if (!scopeSatisfies(row.scope, SCOPE_READ)) {
    // 403 with insufficient_scope, not 401: the credential is valid and the
    // permission is not, and the spec distinguishes them precisely so a client
    // knows to step up rather than to reauthenticate from scratch.
    res
      .status(403)
      .set(
        'WWW-Authenticate',
        challenge(cfg, {
          error: 'insufficient_scope',
          scope: SCOPE_READ,
          description: 'this token cannot be used to list or call tools',
        }),
      )
      .json({ error: 'insufficient scope' });
    return 'handled';
  }

  void db.touchOAuthToken(row.id).catch(() => undefined);

  return {
    userId: row.user_id,
    userEmail: row.email,
    role: row.role,
    // Null because this is not an API key. The audit row still carries the user,
    // so the call is attributable; `actor` says how it arrived.
    apiKeyId: null,
    actor: 'mcp',
    // Carried so the policy layer and the audit log can tell an OAuth caller
    // from a key holder without inspecting the credential again.
    authMethod: 'oauth',
    oauthClientId: row.client_id,
    oauthScope: row.scope,
  };
}

/**
 * Host and Origin validation.
 *
 * WHY ORIGIN IS CHECKED SEPARATELY FROM THE ALLOWLIST
 *
 * The Streamable HTTP transport says a server MUST validate the Origin header.
 * The reason is DNS rebinding: a page in the user's browser resolves a name it
 * controls to 127.0.0.1, then talks to a server listening there. Host pinning
 * blunts that, and in this deployment Traefik already matches the host, which
 * is why `allowedHosts` is deliberately empty locally and set in production.
 *
 * Traefik does NOT look at Origin, so nothing covered it. This function was
 * called requireAllowedHost and its own doc comment said the spec "asks servers
 * to validate Host and Origin" -- describing a control it did not implement.
 * That is the same shape as the tool-name classifier in 67694d7: documentation
 * claiming a concept while the code covered a narrower case. An independent MCP
 * conformance run reported it as a failed MUST, which is how it surfaced.
 *
 * THE RULE, AND WHY IT NEEDS NO CONFIGURATION
 *
 * An Origin, when present, must be same-origin with the Host being addressed.
 * A browser sets Origin itself and cannot forge it, so a cross-site request
 * carries an Origin that differs from the Host -- which is exactly the rebinding
 * and CSRF case. A non-browser client sends no Origin at all and proceeds, as
 * the spec allows. So the check works with `allowedHosts` empty, which matters:
 * the earlier early-return meant an unconfigured deployment validated nothing,
 * and unconfigured is the local default.
 *
 * When `allowedHosts` IS set, an Origin naming any allowed host is accepted
 * too, so a dashboard served from one of several pinned hostnames still works.
 */
export function requireAllowedHostAndOrigin(allowed: string[]) {
  const allowLower = allowed.map((a) => a.toLowerCase());
  const bareOf = (h: string) => h.toLowerCase().split(':')[0];

  return (req: Request, res: Response, next: NextFunction): void => {
    const host = (req.headers.host ?? '').toLowerCase();

    // Host: only when an allowlist is configured. Empty means "whatever the
    // ingress let through", which is the documented local posture.
    if (allowLower.length > 0) {
      const bare = bareOf(host);
      if (!allowLower.some((a) => a === host || a === bare)) {
        log.warn('rejected request with unexpected Host header', { host });
        res.status(421).json({ error: `Host "${host}" is not in the allowed list` });
        return;
      }
    }

    // Origin: always, when the header is present.
    // An ABSENT Origin proceeds: that is a non-browser client, which the spec
    // allows. A literal `Origin: null` does NOT -- browsers send it from
    // sandboxed iframes, file:// documents and some cross-origin redirects, all
    // of which are attacker-influenced contexts, and no real MCP client sends
    // it. Absent and "null" are different answers and are treated differently.
    const origin = req.headers.origin;
    if (typeof origin === 'string' && origin !== '') {
      if (origin.toLowerCase() === 'null') {
        log.warn('rejected request with a null Origin');
        res.status(403).json({ error: 'a null Origin is not allowed' });
        return;
      }
      let originHost: string;
      try {
        originHost = new URL(origin).host.toLowerCase();
      } catch {
        log.warn('rejected request with unparseable Origin', { origin });
        res.status(403).json({ error: `Origin "${origin}" is not a valid origin` });
        return;
      }
      const sameAsHost = originHost === host || bareOf(originHost) === bareOf(host);
      const onAllowlist = allowLower.some(
        (a) => a === originHost || bareOf(a) === bareOf(originHost),
      );
      if (!sameAsHost && !onAllowlist) {
        log.warn('rejected request with untrusted Origin', { origin, host });
        res.status(403).json({ error: `Origin "${origin}" is not allowed for host "${host}"` });
        return;
      }
    }

    next();
  };
}
