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
 * Returns the principal, or writes the 401 and returns undefined. The
 * WWW-Authenticate header deliberately omits `resource_metadata`: advertising
 * it would send OAuth-capable clients off to discover an authorization server
 * we do not run, turning a clear "bad key" into a confusing discovery failure.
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
    res
      .status(401)
      .set('WWW-Authenticate', 'Bearer error="invalid_token", error_description="unknown or revoked API key"')
      .json({ error: 'invalid or revoked API key' });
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
    .set('WWW-Authenticate', 'Bearer error="invalid_request", error_description="an API key is required"')
    .json({ error: 'an API key is required' });
  return undefined;
}

/**
 * Host header allowlist.
 *
 * The MCP spec asks servers to validate Host and Origin, because a page in the
 * user's browser can otherwise be made to resolve a name to 127.0.0.1 and talk
 * to a local server, which is DNS rebinding. Empty configuration means "accept
 * anything", which is only appropriate behind an ingress that already pins the
 * host.
 */
export function requireAllowedHost(allowed: string[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (allowed.length === 0) {
      next();
      return;
    }
    const host = (req.headers.host ?? '').toLowerCase();
    const bare = host.split(':')[0];
    if (allowed.some((a) => a.toLowerCase() === host || a.toLowerCase() === bare)) {
      next();
      return;
    }
    log.warn('rejected request with unexpected Host header', { host });
    res.status(421).json({ error: `Host "${host}" is not in the allowed list` });
  };
}
