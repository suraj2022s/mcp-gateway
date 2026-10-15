/**
 * The OAuth 2.1 endpoints.
 *
 * Six routes, and each one's security property is stated where it is enforced
 * rather than in a document somebody has to find:
 *
 *   GET  /.well-known/oauth-protected-resource   RFC 9728. A MUST for an MCP
 *                                                server, and the only way a
 *                                                client discovers the AS.
 *   GET  /.well-known/oauth-authorization-server RFC 8414.
 *   GET  /oauth/authorize                        Consent, as the logged-in user.
 *   POST /oauth/authorize                        Approve, issuing the code.
 *   POST /oauth/token                            Code or refresh exchange.
 *   POST /oauth/register                         RFC 7591, deprecated, kept for
 *                                                clients that cannot do CIMD.
 *   POST /oauth/revoke                           RFC 7009.
 *
 * WHY CONSENT REUSES THE DASHBOARD SESSION
 *
 * The authorization endpoint requires a logged-in user, and this service already
 * has sessions and a login page. Building a second login would mean a second
 * password path to get wrong. So an unauthenticated authorize request is sent to
 * the dashboard login with a return URL, and comes back here once there is a
 * session.
 *
 * WHAT IS DELIBERATELY ABSENT
 *
 * No client_credentials grant: every tool call has to be attributable to a
 * person, and a machine-to-machine token is attributable to nobody. No implicit
 * grant, which OAuth 2.1 removes. No client secrets, because every MCP client
 * this serves is a desktop or CLI application that cannot keep one; PKCE is what
 * protects the code instead.
 */

import { Router, type Request, type Response } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import { log } from '../log.js';
import { SESSION_COOKIE, requireAnyAuth } from './auth.js';
import type { ClientMetadata } from '../auth/oauth.js';
import {
  ACCESS_TTL_MS,
  CODE_TTL_MS,
  refreshTokenExpired,
  SCOPE_READ,
  authorizationServerMetadata,
  canonicalResource,
  fetchClientIdMetadata,
  isCimdClientId,
  issuer,
  narrowScope,
  protectedResourceMetadata,
  randomToken,
  resourceMatches,
  sha256,
  validateRedirectUri,
  verifyPkce,
} from '../auth/oauth.js';

/** An OAuth error response, in the shape RFC 6749 section 5.2 defines. */
function oauthError(res: Response, status: number, error: string, description: string): void {
  // no-store, because an error can carry detail about a client or a code.
  res.status(status).set('cache-control', 'no-store').json({
    error,
    error_description: description,
  });
}

/**
 * Redirect an error back to the client, when it is safe to.
 *
 * Only after the redirect_uri has been VALIDATED. Sending an error to an
 * unvalidated URI is open redirection with extra steps, so a bad client_id or a
 * bad redirect_uri is shown to the user instead and never bounced onward.
 */
function redirectError(
  res: Response,
  cfg: Config,
  redirectUri: string,
  error: string,
  description: string,
  state?: string,
): void {
  const u = new URL(redirectUri);
  u.searchParams.set('error', error);
  u.searchParams.set('error_description', description);
  // RFC 9207. Included on errors too, which the spec asks for explicitly, so a
  // client can tell which authorization server rejected it.
  u.searchParams.set('iss', issuer(cfg));
  if (state) u.searchParams.set('state', state);
  res.redirect(302, u.toString());
}

export function createOAuthRouter(deps: { cfg: Config; db: Db }): Router {
  const { cfg, db } = deps;
  const router = Router();
  const auth = requireAnyAuth(db, cfg);

  // ------------------------------------------------------------- discovery

  // Cacheable: these documents are static for a deployment, and a client fetches
  // them before every flow.
  const metadataHeaders = { 'cache-control': 'public, max-age=3600' };

  /*
   * Served at BOTH the root and the endpoint-path-suffixed URL.
   *
   * RFC 9728 constructs the metadata URL by inserting
   * /.well-known/oauth-protected-resource between the host and the RESOURCE'S
   * PATH. This gateway's resource is <publicUrl>/mcp, so the constructed URL is
   * <publicUrl>/.well-known/oauth-protected-resource/mcp -- and only the root
   * form was served, so that one returned 404.
   *
   * In practice the root form is the one clients reach, because the
   * WWW-Authenticate challenge advertises an absolute URL and the MCP spec says
   * clients MUST use what is advertised. But a client that constructs the URL
   * from the resource identifier instead, which is what RFC 9728 describes, got
   * nothing. An independent conformance run did exactly that and reported it.
   *
   * Both paths return the same document, so neither kind of client has to be
   * right about which one exists.
   */
  const prm = (_req: Request, res: Response): void => {
    res.set(metadataHeaders).json(protectedResourceMetadata(cfg));
  };
  router.get('/.well-known/oauth-protected-resource', prm);
  router.get('/.well-known/oauth-protected-resource/mcp', prm);

  /*
   * Served at BOTH paths.
   *
   * RFC 8414 puts the document at /.well-known/oauth-authorization-server, and
   * OpenID Connect Discovery at /.well-known/openid-configuration. The MCP spec
   * requires a server to provide at least one and requires clients to support
   * both, so clients in the wild try either. Serving both costs one line and
   * removes a whole class of "discovery failed" report.
   */
  const asMetadata = (_req: Request, res: Response) => {
    res.set(metadataHeaders).json(authorizationServerMetadata(cfg));
  };
  router.get('/.well-known/oauth-authorization-server', asMetadata);
  router.get('/.well-known/openid-configuration', asMetadata);

  // ----------------------------------------------------------- authorize

  const authorizeQuery = z.object({
    response_type: z.string(),
    client_id: z.string().min(1).max(2000),
    redirect_uri: z.string().min(1).max(2000),
    code_challenge: z.string().min(43).max(128),
    code_challenge_method: z.string(),
    // RFC 8707. The client MUST send it; a client that does not is told so
    // rather than being issued a token with a guessed audience.
    resource: z.string().min(1).max(2000),
    scope: z.string().max(500).optional(),
    state: z.string().max(500).optional(),
  });

  /**
   * Resolve the client, preferring a Client ID Metadata Document.
   *
   * CIMD first because the 2026 revision prefers it and DCR is deprecated. The
   * document is re-fetched on each authorization rather than trusted from the
   * database, because that liveness is the entire point of the mechanism: a
   * client that rotates its redirect URIs says so at its own URL.
   */
  type Resolved = { client: ClientMetadata; error?: undefined } | { error: string; client?: undefined };

  async function resolveClient(clientId: string): Promise<Resolved> {
    if (isCimdClientId(clientId)) {
      const meta = await fetchClientIdMetadata(clientId);
      if ('error' in meta) return { error: meta.error };
      await db.upsertOAuthClient(meta);
      return { client: meta };
    }
    const row = await db.findOAuthClient(clientId);
    if (!row) {
      return {
        error:
          'unknown client_id. Either register dynamically at /oauth/register, or use an https ' +
          'URL that serves a client metadata document as your client_id.',
      };
    }
    return {
      client: {
        clientId: row.client_id,
        clientName: row.client_name ?? undefined,
        redirectUris: row.redirect_uris,
        source: row.source,
      },
    };
  }

  router.get('/oauth/authorize', async (req, res) => {
    const parsed = authorizeQuery.safeParse(req.query);
    if (!parsed.success) {
      // No validated redirect_uri yet, so this cannot be redirected anywhere.
      return oauthError(
        res,
        400,
        'invalid_request',
        `missing or malformed parameters: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`,
      );
    }
    const q = parsed.data;

    const resolved = await resolveClient(q.client_id);
    if (resolved.error !== undefined) {
      return oauthError(res, 400, 'invalid_client', resolved.error);
    }
    const client = resolved.client;

    // Exact string equality against the registered set. No prefix matching, no
    // wildcards: this is the check that prevents open redirection.
    if (!client.redirectUris.includes(q.redirect_uri)) {
      return oauthError(
        res,
        400,
        'invalid_request',
        'redirect_uri is not one this client registered',
      );
    }
    const shapeProblem = validateRedirectUri(q.redirect_uri);
    if (shapeProblem) {
      return oauthError(res, 400, 'invalid_request', `redirect_uri ${shapeProblem}`);
    }

    // From here the redirect_uri is validated, so errors may be redirected.
    if (q.response_type !== 'code') {
      return redirectError(res, cfg, q.redirect_uri, 'unsupported_response_type',
        'only the authorization code flow is supported', q.state);
    }
    if (q.code_challenge_method !== 'S256') {
      // OAuth 2.1 forbids `plain`, and accepting it would make the code
      // interceptable.
      return redirectError(res, cfg, q.redirect_uri, 'invalid_request',
        'code_challenge_method must be S256', q.state);
    }
    if (!resourceMatches(cfg, q.resource)) {
      // Refused rather than silently narrowed: a client asking for a token for
      // somewhere else must learn that, not receive one that will not work.
      return redirectError(res, cfg, q.redirect_uri, 'invalid_target',
        `this authorization server only issues tokens for ${canonicalResource(cfg)}`, q.state);
    }

    // Consent requires a logged-in user, and the dashboard already has login.
    const sessionCookie = req.headers.cookie?.includes(`${SESSION_COOKIE}=`);
    if (!sessionCookie) {
      const back = `${issuer(cfg)}${req.originalUrl}`;
      return res.redirect(302, `/?login=1&next=${encodeURIComponent(back)}`);
    }

    // The consent page. Plain server-rendered HTML rather than part of the React
    // app: it must work before any bundle loads, and it must not be reachable
    // from a client-side route where a stale build could change what is being
    // consented to.
    const scope = narrowScope(q.scope);
    res
      .status(200)
      .set('content-type', 'text/html; charset=utf-8')
      // The consent form must never be framed: clickjacking it would mean a user
      // approving access without seeing what they approved.
      .set('x-frame-options', 'DENY')
      .set('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'")
      .send(consentPage({ cfg, client, scope, query: req.originalUrl }));
  });

  router.post('/oauth/authorize', auth, async (req, res) => {
    const parsed = authorizeQuery.safeParse(req.body);
    if (!parsed.success) {
      return oauthError(res, 400, 'invalid_request', 'missing or malformed parameters');
    }
    const q = parsed.data;
    const principal = req.principal;
    if (!principal) return oauthError(res, 401, 'access_denied', 'sign in first');

    const resolved = await resolveClient(q.client_id);
    if (resolved.error !== undefined) return oauthError(res, 400, 'invalid_client', resolved.error);
    const client = resolved.client;

    // Re-validated on the POST, not trusted from the GET. The form is a round
    // trip through a browser, so everything in it is client-supplied again.
    if (!client.redirectUris.includes(q.redirect_uri)) {
      return oauthError(res, 400, 'invalid_request', 'redirect_uri is not one this client registered');
    }
    if (q.code_challenge_method !== 'S256') {
      return redirectError(res, cfg, q.redirect_uri, 'invalid_request',
        'code_challenge_method must be S256', q.state);
    }
    if (!resourceMatches(cfg, q.resource)) {
      return redirectError(res, cfg, q.redirect_uri, 'invalid_target',
        'wrong resource', q.state);
    }

    const code = randomToken();
    const scope = narrowScope(q.scope);
    await db.createOAuthCode({
      codeHash: sha256(code),
      clientId: client.clientId,
      userId: principal.userId,
      redirectUri: q.redirect_uri,
      codeChallenge: q.code_challenge,
      scope,
      // Stored from the AUTHORIZATION request, so the token request cannot widen
      // the audience afterwards.
      resource: canonicalResource(cfg),
      expiresAt: new Date(Date.now() + CODE_TTL_MS),
    });

    log.info('oauth code issued', {
      client: client.clientId,
      user: principal.userEmail,
      scope,
    });

    const u = new URL(q.redirect_uri);
    u.searchParams.set('code', code);
    // RFC 9207, and we advertise authorization_response_iss_parameter_supported,
    // so a client is entitled to reject a response without it.
    u.searchParams.set('iss', issuer(cfg));
    if (q.state) u.searchParams.set('state', q.state);
    res.redirect(302, u.toString());
  });

  // --------------------------------------------------------------- token

  router.post('/oauth/token', async (req, res) => {
    const grant = String((req.body as Record<string, unknown>)?.grant_type ?? '');

    if (grant === 'authorization_code') {
      const body = z
        .object({
          code: z.string().min(1).max(500),
          redirect_uri: z.string().min(1).max(2000),
          client_id: z.string().min(1).max(2000),
          code_verifier: z.string().min(43).max(128),
          resource: z.string().min(1).max(2000).optional(),
        })
        .safeParse(req.body);
      if (!body.success) {
        return oauthError(res, 400, 'invalid_request', 'missing or malformed parameters');
      }

      /*
       * The code is CONSUMED by the attempt, not by success.
       *
       * claimOAuthCode marks it used atomically before PKCE is checked, so a
       * presentation with the wrong code_verifier burns it. That is deliberate.
       * A code offered with a verifier that does not match is evidence the code
       * leaked, since the legitimate client is the only party that holds the
       * verifier, and the conservative response to a possibly-intercepted code
       * is to destroy it. OAuth 2.1 permits revoking a code on a misuse attempt.
       *
       * The cost is that a client which sends a wrong verifier must reauthorize
       * rather than retry. That is acceptable: PKCE verifiers are 256 bits of
       * randomness, so a mismatch is a bug or an attack, never bad luck.
       */
      const row = await db.claimOAuthCode(sha256(body.data.code));
      if (!row) {
        // Distinguish replay from unknown for the LOG, never for the client: the
        // response is identical either way so it cannot be probed.
        const seen = await db.findOAuthCode(sha256(body.data.code));
        if (seen?.used_at) {
          log.warn('oauth code replayed', { client: body.data.client_id, codeAge: Date.now() - seen.created_at.getTime() });
        }
        return oauthError(res, 400, 'invalid_grant', 'the code is unknown, already used, or expired');
      }

      // The code was issued TO a client, FOR a redirect URI. Both must match, or
      // a different client could redeem a code it intercepted.
      if (row.client_id !== body.data.client_id) {
        return oauthError(res, 400, 'invalid_grant', 'this code was not issued to that client');
      }
      if (row.redirect_uri !== body.data.redirect_uri) {
        return oauthError(res, 400, 'invalid_grant', 'redirect_uri does not match the authorization request');
      }
      if (!verifyPkce(body.data.code_verifier, row.code_challenge)) {
        log.warn('oauth pkce verification failed', { client: row.client_id });
        return oauthError(res, 400, 'invalid_grant', 'code_verifier does not match code_challenge');
      }
      // If the client sends `resource` again it must agree with the one the code
      // was issued for; it cannot be used to widen the audience.
      if (body.data.resource && !resourceMatches(cfg, body.data.resource)) {
        return oauthError(res, 400, 'invalid_target', 'resource does not match the authorization request');
      }

      return issueTokens(res, {
        clientId: row.client_id,
        userId: row.user_id,
        scope: row.scope,
        resource: row.resource,
      });
    }

    if (grant === 'refresh_token') {
      const body = z
        .object({
          refresh_token: z.string().min(1).max(500),
          client_id: z.string().min(1).max(2000),
          scope: z.string().max(500).optional(),
        })
        .safeParse(req.body);
      if (!body.success) {
        return oauthError(res, 400, 'invalid_request', 'missing or malformed parameters');
      }

      const row = await db.findOAuthTokenByRefresh(sha256(body.data.refresh_token));
      if (!row) return oauthError(res, 400, 'invalid_grant', 'unknown or revoked refresh token');
      if (row.client_id !== body.data.client_id) {
        return oauthError(res, 400, 'invalid_grant', 'this refresh token was not issued to that client');
      }
      // One message for unknown, revoked and expired alike. Distinguishing them
      // would turn this endpoint into an oracle for which tokens exist.
      if (refreshTokenExpired(row.created_at)) {
        return oauthError(res, 400, 'invalid_grant', 'unknown or revoked refresh token');
      }

      /*
       * Rotation, with the old token revoked.
       *
       * OAuth 2.1 requires public clients to rotate refresh tokens. Revoking the
       * old one is what makes a stolen refresh token detectable: the thief and
       * the legitimate client both present it, the second presentation fails,
       * and the legitimate client is forced to reauthorize rather than the theft
       * continuing silently.
       */
      await db.revokeOAuthToken(row.id);

      // A refresh may narrow scope but never widen it.
      const requested = body.data.scope ? narrowScope(body.data.scope) : row.scope;
      const granted = requested
        .split(/\s+/)
        .filter((sc) => row.scope.split(/\s+/).includes(sc));

      return issueTokens(res, {
        clientId: row.client_id,
        userId: row.user_id,
        scope: granted.length > 0 ? granted.join(' ') : SCOPE_READ,
        resource: row.resource,
      });
    }

    return oauthError(
      res,
      400,
      'unsupported_grant_type',
      'only authorization_code and refresh_token are supported. There is no ' +
        'client_credentials grant: every tool call must be attributable to a person.',
    );
  });

  async function issueTokens(
    res: Response,
    input: { clientId: string; userId: string; scope: string; resource: string },
  ): Promise<void> {
    const access = randomToken();
    const refresh = randomToken();
    await db.createOAuthToken({
      id: randomUUID(),
      tokenHash: sha256(access),
      refreshHash: sha256(refresh),
      clientId: input.clientId,
      userId: input.userId,
      scope: input.scope,
      resource: input.resource,
      expiresAt: new Date(Date.now() + ACCESS_TTL_MS),
    });

    res.status(200).set('cache-control', 'no-store').json({
      access_token: access,
      token_type: 'Bearer',
      expires_in: Math.floor(ACCESS_TTL_MS / 1000),
      refresh_token: refresh,
      // Reported because the granted scope may be narrower than what was asked
      // for, and the client has to be able to tell.
      scope: input.scope,
    });
  }

  // ------------------------------------------------------------ register

  /**
   * RFC 7591 Dynamic Client Registration.
   *
   * Deprecated in this revision of the MCP spec, retained for clients that
   * cannot use Client ID Metadata Documents. Open registration, which is what
   * RFC 7591 describes and what MCP clients expect: anyone may register. That is
   * sound here because a client_id grants nothing by itself. It cannot obtain a
   * token without a user completing the consent flow in a browser, the
   * redirect_uris are validated on registration AND at use, and there is no
   * client secret to leak.
   */
  router.post('/oauth/register', async (req, res) => {
    const body = z
      .object({
        redirect_uris: z.array(z.string().min(1).max(2000)).min(1).max(10),
        client_name: z.string().max(200).optional(),
        grant_types: z.array(z.string()).optional(),
        response_types: z.array(z.string()).optional(),
        token_endpoint_auth_method: z.string().optional(),
      })
      .safeParse(req.body);
    if (!body.success) {
      return oauthError(res, 400, 'invalid_client_metadata', 'redirect_uris is required');
    }

    for (const uri of body.data.redirect_uris) {
      const problem = validateRedirectUri(uri);
      if (problem) {
        return oauthError(res, 400, 'invalid_redirect_uri', `${uri}: ${problem}`);
      }
    }
    if (body.data.token_endpoint_auth_method && body.data.token_endpoint_auth_method !== 'none') {
      return oauthError(
        res,
        400,
        'invalid_client_metadata',
        'only public clients are supported, so token_endpoint_auth_method must be "none"',
      );
    }

    // Not guessable and not derived from anything the registrant supplied, so one
    // client cannot register over another's id.
    const clientId = `mcp-${randomToken().slice(0, 24)}`;
    const row = await db.upsertOAuthClient({
      clientId,
      clientName: body.data.client_name,
      redirectUris: body.data.redirect_uris,
      source: 'dcr',
    });
    log.info('oauth client registered dynamically', {
      clientId,
      name: row.client_name,
      redirectUris: row.redirect_uris.length,
    });

    res.status(201).set('cache-control', 'no-store').json({
      client_id: clientId,
      client_id_issued_at: Math.floor(row.created_at.getTime() / 1000),
      redirect_uris: row.redirect_uris,
      ...(row.client_name ? { client_name: row.client_name } : {}),
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
  });

  // -------------------------------------------------------------- revoke

  /**
   * RFC 7009. Either token revokes the pair.
   *
   * Always 200, even for an unknown token, which RFC 7009 requires: a different
   * answer would turn this into an oracle for which tokens exist.
   */
  router.post('/oauth/revoke', async (req, res) => {
    const token = String((req.body as Record<string, unknown>)?.token ?? '');
    if (token) {
      const revoked = await db.revokeOAuthTokenByHash(sha256(token));
      if (revoked) log.info('oauth token revoked');
    }
    res.status(200).set('cache-control', 'no-store').json({});
  });

  return router;
}

/** Escape for HTML text and attribute content. */
function esc(v: string): string {
  return v
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * The consent page.
 *
 * Server-rendered and dependency-free, because it must work before any
 * JavaScript bundle loads and it is the one screen where what the user sees has
 * to be exactly what they are approving.
 *
 * The client NAME is untrusted: it comes from a metadata document at a URL the
 * client controls, or from a registration request. So it is escaped, and the
 * client_id is shown alongside it, because a name is a claim and the id is the
 * identity.
 */
function consentPage(opts: {
  cfg: Config;
  client: { clientId: string; clientName?: string; redirectUris: string[] };
  scope: string;
  query: string;
}): string {
  const { client, scope, query } = opts;
  const params = new URLSearchParams(query.split('?')[1] ?? '');
  const hidden = [...params.entries()]
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
    .join('\n      ');

  const scopeRows = scope
    .split(/\s+/)
    .filter(Boolean)
    .map((sc) => {
      const what =
        sc === 'mcp:write'
          ? 'Call tools that CHANGE data, such as creating a product or changing an order'
          : 'List tools and call read-only tools';
      return `<li><code>${esc(sc)}</code><br><span class="muted">${esc(what)}</span></li>`;
    })
    .join('\n        ');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Authorize an MCP client</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 34rem; margin: 3rem auto; padding: 0 1rem; }
  h1 { font-size: 1.3rem; }
  .card { border: 1px solid currentColor; border-radius: 8px; padding: 1rem 1.25rem; opacity: 0.95; }
  .muted { opacity: 0.7; font-size: 0.9rem; }
  code { font-family: ui-monospace, monospace; font-size: 0.9em; }
  ul { padding-left: 1.2rem; }
  li { margin-bottom: 0.6rem; }
  .row { display: flex; gap: 0.75rem; margin-top: 1.5rem; }
  button { font: inherit; padding: 0.5rem 1rem; border-radius: 6px; cursor: pointer; }
  .primary { font-weight: 600; }
</style>
</head>
<body>
  <h1>Authorize an MCP client</h1>
  <div class="card">
    <p><strong>${esc(client.clientName ?? 'An MCP client')}</strong> is asking to use this
    gateway's tools as you.</p>
    <p class="muted">Client id: <code>${esc(client.clientId)}</code><br>
    It will be sent back to <code>${esc(client.redirectUris[0] ?? '')}</code>.</p>
    <p>It is asking for:</p>
    <ul>
        ${scopeRows}
    </ul>
    <p class="muted">Its calls will appear in the audit log under your account, and it can only
    use the tools your role allows. You can revoke this at any time from the dashboard.</p>
    <form method="POST" action="/oauth/authorize">
      ${hidden}
      <div class="row">
        <button type="submit" class="primary">Authorize</button>
        <button type="button" onclick="history.back()">Cancel</button>
      </div>
    </form>
  </div>
</body>
</html>`;
}
