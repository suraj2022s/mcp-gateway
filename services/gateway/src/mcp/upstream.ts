/**
 * The upstream side of the gateway: one MCP client per registered server.
 *
 * KEY BEHAVIOURS, AND WHY
 *
 * 1. tools/list is ALWAYS served from the Postgres catalog, never by fanning
 *    out to upstreams. That is what makes "a slow or dead upstream must not
 *    break tool listing" true by construction rather than by hope. Two
 *    background loops keep it current: a fast health probe, and a slower
 *    catalog refresh (see start()). The cost is that a tool added upstream is
 *    invisible for up to one catalog interval.
 *
 * 2. Clients are constructed with versionNegotiation auto. In SDK v2 a client
 *    you build yourself speaks ONLY the 2025 handshake unless you ask for
 *    negotiation, so without this flag the gateway would silently never use
 *    2026-07-28 with any upstream. The negotiated era is cached in the database
 *    so restarts and extra replicas skip the probe round trip.
 *
 * 3. Credentials are injected through the transport's custom fetch, which also
 *    deletes any inbound Authorization header and refuses redirects. Both
 *    matter: the spec forbids passing a client's token through to an upstream,
 *    and GHSA-6prh-2h8m-c8cw was exactly a client transport following a
 *    cross-origin redirect while re-sending custom headers, which would leak an
 *    upstream's bearer token to whoever controlled the redirect.
 *
 * 4. Errors are classified by code, status and cause, never by instanceof. In a
 *    process that imports both the client and server packages, an error built by
 *    one fails instanceof against the class imported from the other.
 *
 * 5. Health probing uses server/discover for modern upstreams and ping for
 *    legacy ones, because ping was REMOVED in 2026-07-28. Probing a modern
 *    server with ping would mark a healthy server dead.
 *
 * WHAT THIS DELIBERATELY DOES NOT DO
 *
 * It does not subscribe to an upstream's own notifications/tools/list_changed.
 * A 2026-era upstream can push that over a subscriptions/listen stream, and
 * acting on it would make a tool change visible immediately instead of within
 * one catalog interval. Holding a long-lived stream open per upstream is real
 * additional state and failure handling, so the polling loop is the simpler
 * trade and the cost is bounded staleness rather than a missed change.
 */

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { Config } from '../config.js';
import type { Db, UpstreamRow } from '../db/index.js';
import { log } from '../log.js';
import { decryptSecret } from '../crypto/secretbox.js';
import { assertSafeUpstreamUrl, SsrfBlocked } from './ssrf.js';
import { exposedToolName, toolDefinitionHash, sanitiseUpstreamText } from './naming.js';

export interface UpstreamToolDef {
  name: string;
  title?: string;
  description?: string;
  inputSchema: unknown;
  outputSchema?: unknown;
  annotations?: Record<string, unknown>;
}

/**
 * Bound a promise that has no timeout option of its own.
 *
 * `client.connect()` takes no deadline, so without this a dead upstream would
 * hold the caller for as long as the transport's own fetch allows. The rejection
 * is shaped so describeUpstreamError classifies it as a timeout.
 */
async function withDeadline<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`timed out after ${ms}ms while ${what}`);
          err.name = 'TimeoutError';
          reject(err);
        }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** A readable reason, derived from whatever the SDK or Node actually threw. */
export function describeUpstreamError(err: unknown): { reason: string; errorClass: string } {
  const e = err as {
    name?: string;
    message?: string;
    code?: string | number;
    status?: number;
    cause?: { code?: string; message?: string };
  };
  const causeCode = e?.cause?.code;

  if (causeCode === 'ECONNREFUSED') return { reason: 'connection refused', errorClass: 'ECONNREFUSED' };
  if (causeCode === 'ENOTFOUND') return { reason: 'DNS name not found', errorClass: 'ENOTFOUND' };
  if (causeCode === 'EHOSTUNREACH') return { reason: 'host unreachable', errorClass: 'EHOSTUNREACH' };
  if (causeCode === 'ECONNRESET') return { reason: 'connection reset', errorClass: 'ECONNRESET' };
  if (causeCode === 'UND_ERR_CONNECT_TIMEOUT' || e?.name === 'TimeoutError') {
    return { reason: 'no response before the timeout', errorClass: 'TIMEOUT' };
  }
  if (e?.name === 'AbortError') return { reason: 'request aborted by timeout', errorClass: 'TIMEOUT' };
  if (err instanceof SsrfBlocked) return { reason: err.message, errorClass: 'SSRF_BLOCKED' };

  if (e?.status === 401) return { reason: 'upstream rejected our credential (401)', errorClass: 'HTTP_401' };
  if (e?.status === 403) return { reason: 'upstream forbade the request (403)', errorClass: 'HTTP_403' };
  if (typeof e?.status === 'number' && e.status >= 500) {
    return { reason: `upstream returned HTTP ${e.status}`, errorClass: `HTTP_${e.status}` };
  }

  const code = typeof e?.code === 'string' ? e.code : undefined;
  if (code === 'REQUEST_TIMEOUT') return { reason: 'the upstream timed out', errorClass: 'TIMEOUT' };
  if (code === 'CONNECTION_CLOSED') return { reason: 'the connection closed', errorClass: 'CONNECTION_CLOSED' };
  if (code === 'ERA_NEGOTIATION_FAILED') {
    // This is what a dead upstream looks like through an auto-negotiating
    // client: the real cause hides one level down in `cause`.
    return {
      reason: `could not establish an MCP session (${e?.cause?.code ?? e?.cause?.message ?? 'unreachable'})`,
      errorClass: 'ERA_NEGOTIATION_FAILED',
    };
  }

  return { reason: e?.message ?? String(err), errorClass: code ?? e?.name ?? 'UNKNOWN' };
}

interface Connection {
  client: Client;
  era: 'modern' | 'legacy';
}

/**
 * The deadline baked into one connection's fetch.
 *
 * A connection's transport is built once and cached, so the AbortSignal its
 * fetch carries applies to every later request on that connection: the
 * handshake, tools/list, every tools/call and every health probe. It therefore
 * has to be the LOOSEST deadline any of them legitimately needs, leaving the
 * finer per-operation limits to be enforced where they belong, as SDK request
 * timeouts.
 *
 * Getting this backwards was a real bug. The fetch used to be built with
 * connectTimeoutMs (3 s), which silently became the ceiling for every
 * tools/call too, so any tool taking over three seconds failed as a timeout no
 * matter what its 30 s call timeout said.
 *
 * Exported, and pure, so the invariant can be asserted directly rather than
 * inferred from a timing test: no per-operation deadline may exceed this one.
 */
export function transportDeadlineFor(
  server: Pick<UpstreamRow, 'call_timeout_ms'>,
  cfg: Pick<
    Config,
    'defaultCallTimeoutMs' | 'listTimeoutMs' | 'healthTimeoutMs' | 'connectTimeoutMs'
  >,
): number {
  return Math.max(
    server.call_timeout_ms || cfg.defaultCallTimeoutMs,
    cfg.listTimeoutMs,
    cfg.healthTimeoutMs,
    cfg.connectTimeoutMs,
  );
}

export class UpstreamManager {
  private connections = new Map<string, Connection>();
  private healthTimer: NodeJS.Timeout | undefined;
  private catalogTimer: NodeJS.Timeout | undefined;
  /** Called after any change that alters the visible tool set. */
  private onCatalogChange: (() => void) | undefined;

  private readonly cfg: Config;
  private readonly db: Db;

  constructor(cfg: Config, db: Db) {
    this.cfg = cfg;
    this.db = db;
  }

  setCatalogChangeHandler(fn: () => void): void {
    this.onCatalogChange = fn;
  }

  /**
   * A fetch bound to one upstream: injects the credential, strips any inbound
   * Authorization, refuses redirects, and enforces a deadline.
   */
  private buildFetch(server: UpstreamRow, timeoutMs: number): typeof fetch {
    const credential = server.credential_ciphertext
      ? decryptSecret(server.credential_ciphertext, this.cfg.credentialKey)
      : undefined;
    const headerName = server.credential_header || 'Authorization';

    return async (input, init) => {
      // Re-check on EVERY connection, not only at registration. A name that was
      // safe when the admin saved it can be repointed later; Obot's SSRF
      // advisory fired during background reconciliation for this reason.
      const target = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
      await assertSafeUpstreamUrl(target, {
        allowSuffixes: this.cfg.upstreamAllowSuffixes,
        allowPublicHttps: this.cfg.upstreamAllowPublicHttps,
      });

      const headers = new Headers(init?.headers);
      // Never forward a client's credential upstream. The authorization spec is
      // explicit: "The MCP server MUST NOT pass through the token it received
      // from the MCP client."
      headers.delete('authorization');
      headers.delete('proxy-authorization');
      if (credential) {
        headers.set(
          headerName,
          headerName.toLowerCase() === 'authorization' && !/^(bearer|basic)\s/i.test(credential)
            ? `Bearer ${credential}`
            : credential,
        );
      }

      const signals = [AbortSignal.timeout(timeoutMs)];
      if (init?.signal) signals.push(init.signal as AbortSignal);

      return fetch(input as Parameters<typeof fetch>[0], {
        ...init,
        headers,
        // Refuse redirects rather than follow them. Following a cross-origin
        // redirect while re-sending custom headers is precisely
        // GHSA-6prh-2h8m-c8cw, which leaked an upstream's bearer token to
        // whoever controlled the redirect target.
        redirect: 'error',
        signal: AbortSignal.any(signals),
      });
    };
  }

  /** Open a connection, reusing the cached protocol era when we have one. */
  private async connect(server: UpstreamRow): Promise<Connection> {
    const existing = this.connections.get(server.id);
    if (existing) return existing;

    const client = new Client(
      { name: 'urumi-gateway', version: '0.1.0' },
      { versionNegotiation: { mode: 'auto' } },
    );

    // See transportDeadlineFor: the transport is cached, so its signal bounds
    // every later request on this connection and must be the loosest of them.
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      fetch: this.buildFetch(server, transportDeadlineFor(server, this.cfg)),
    });

    // The handshake still fails fast. A dead upstream must not hold a request
    // open for the full call deadline, so connect is bounded separately rather
    // than inheriting the transport's.
    await withDeadline(
      client.connect(transport),
      this.cfg.connectTimeoutMs,
      `connecting to ${server.slug}`,
    );

    // getDiscoverResult() is undefined on a connected client when the upstream
    // only speaks the 2025 protocol.
    const discover = (client as unknown as { getDiscoverResult?: () => unknown }).getDiscoverResult?.();
    const era: 'modern' | 'legacy' = discover ? 'modern' : 'legacy';

    if (server.protocol_era !== era) {
      await this.db.recordProtocolEra(server.id, era).catch(() => undefined);
    }

    const conn: Connection = { client, era };
    this.connections.set(server.id, conn);
    log.info('upstream connected', { slug: server.slug, era });
    return conn;
  }

  /** Drop a connection so the next use rebuilds it. */
  async dropConnection(serverId: string): Promise<void> {
    const conn = this.connections.get(serverId);
    this.connections.delete(serverId);
    if (conn) {
      await conn.client.close().catch(() => undefined);
    }
  }

  /**
   * Discover an upstream's tools and write them into the catalog.
   *
   * Returns the number of tools, or throws with a classified error. Callers use
   * Promise.allSettled so one failure cannot stop the others.
   */
  async refreshCatalog(server: UpstreamRow): Promise<number> {
    const conn = await this.connect(server);

    const res = (await conn.client.listTools(undefined, {
      timeout: this.cfg.listTimeoutMs,
    })) as { tools?: UpstreamToolDef[] };

    const tools = res.tools ?? [];
    const prepared = tools.map((t) => {
      // Upstream text is untrusted. It reaches the model through tools/list
      // before any tool is called, so control characters and absurd lengths are
      // stripped here rather than in the UI.
      const title = sanitiseUpstreamText(t.title, 200);
      const description = sanitiseUpstreamText(t.description, 2000);
      return {
        originalName: t.name,
        exposedName: exposedToolName(server.slug, t.name),
        title,
        description,
        inputSchema: t.inputSchema ?? { type: 'object' },
        outputSchema: t.outputSchema,
        annotations: t.annotations,
        hash: toolDefinitionHash({
          name: t.name,
          title,
          description,
          inputSchema: t.inputSchema ?? { type: 'object' },
          outputSchema: t.outputSchema,
          annotations: t.annotations,
        }),
      };
    });

    const delta = await this.db.replaceCatalog(server.id, prepared);
    if (delta.added || delta.changed || delta.removed) {
      log.info('catalog updated', { slug: server.slug, ...delta, total: prepared.length });
      this.onCatalogChange?.();
    }
    return prepared.length;
  }

  /**
   * Call a tool on an upstream.
   *
   * The call is re-issued through the SDK client using the ORIGINAL tool name.
   * We never forward the client's raw body: parsing once and re-issuing is what
   * prevents a parser differential, where a gateway authorises one view of the
   * arguments and the backend executes another. ToolHive shipped exactly that
   * as GHSA-hxx3-f8cg-r974, where duplicate keys of differing case passed
   * policy and then ran a denied tool.
   */
  async callTool(
    server: UpstreamRow,
    originalName: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    /*
     * The per-server value always wins, and it always exists: the column is
     * NOT NULL DEFAULT 30000 and the API bounds it to 1000..120000, so the
     * fallback below is unreachable for any row that came from the database.
     * It is kept only for a hand-constructed row in a test.
     *
     * The consequence, which is easy to miss: UPSTREAM_CALL_TIMEOUT_MS does
     * NOT change the deadline for an already-registered upstream. It is the
     * default applied when one is REGISTERED (see http/api.ts), so changing the
     * environment variable affects new servers, not existing ones. Changing an
     * existing server's deadline is an edit in the dashboard.
     */
    const timeout = server.call_timeout_ms || this.cfg.defaultCallTimeoutMs;
    let conn: Connection;
    try {
      conn = await this.connect(server);
    } catch (err) {
      await this.dropConnection(server.id);
      throw err;
    }

    try {
      return await conn.client.callTool({ name: originalName, arguments: args }, { timeout });
    } catch (err) {
      const { errorClass } = describeUpstreamError(err);
      // A lost or expired session, a closed connection, or an upstream restart
      // all need a fresh client. Real servers are inconsistent here: the
      // reference server answers 400 "No valid session ID provided" after a
      // restart where the spec calls for 404, so both are treated as reconnect.
      if (
        errorClass === 'CONNECTION_CLOSED' ||
        errorClass === 'ECONNRESET' ||
        errorClass === 'HTTP_400' ||
        errorClass === 'HTTP_404' ||
        errorClass === 'ERA_NEGOTIATION_FAILED'
      ) {
        await this.dropConnection(server.id);
      }
      throw err;
    }
  }

  // ------------------------------------------------------------------ health

  /**
   * Probe one upstream.
   *
   * server/discover for modern upstreams, ping for legacy. A server is only
   * marked unreachable after `unhealthyThreshold` consecutive failures, so a
   * single blip does not flap the dashboard or storm clients with
   * list_changed notifications.
   */
  async probe(server: UpstreamRow): Promise<void> {
    if (!server.enabled) {
      if (server.status !== 'disabled') {
        await this.db.recordHealth(server.id, 'disabled', null, 0);
        this.onCatalogChange?.();
      }
      return;
    }

    try {
      const conn = await this.connect(server);
      if (conn.era === 'modern') {
        // `ping` was REMOVED in 2026-07-28, so probing a modern upstream with
        // it would mark a perfectly healthy server dead. server/discover is
        // mandatory in that revision, which makes it the right probe.
        await conn.client.discover({ timeout: this.cfg.healthTimeoutMs });
      } else {
        await conn.client.ping({ timeout: this.cfg.healthTimeoutMs });
      }

      if (server.status !== 'connected') {
        await this.db.recordHealth(server.id, 'connected', null, 0);
        log.info('upstream recovered', { slug: server.slug });
        // Its tools become visible again, so clients need to know.
        this.onCatalogChange?.();
        await this.refreshCatalog(server).catch((err) =>
          log.warn('catalog refresh after recovery failed', {
            slug: server.slug,
            err: describeUpstreamError(err).reason,
          }),
        );
      } else {
        await this.db.recordHealth(server.id, 'connected', null, 0);
      }
    } catch (err) {
      const { reason } = describeUpstreamError(err);
      const failures = server.consecutive_failures + 1;
      await this.dropConnection(server.id);

      if (failures >= this.cfg.unhealthyThreshold) {
        const wasConnected = server.status !== 'unreachable';
        await this.db.recordHealth(server.id, 'unreachable', reason, failures);
        if (wasConnected) {
          log.warn('upstream marked unreachable', { slug: server.slug, reason, failures });
          this.onCatalogChange?.();
        }
      } else {
        // Not yet over the threshold: remember the failure but do not change
        // the public status.
        await this.db.recordHealth(server.id, server.status, reason, failures);
        log.debug('upstream probe failed', { slug: server.slug, reason, failures });
      }
    }
  }

  /** Probe every server once, concurrently, tolerating individual failures. */
  async probeAll(): Promise<void> {
    const servers = await this.db.listUpstreams();
    await Promise.allSettled(servers.map((s) => this.probe(s)));
  }

  /** Refresh every enabled server's catalog, concurrently. */
  async refreshAll(): Promise<void> {
    const servers = (await this.db.listUpstreams()).filter((s) => s.enabled);
    const results = await Promise.allSettled(servers.map((s) => this.refreshCatalog(s)));
    results.forEach((r, i) => {
      if (r.status === 'rejected') {
        log.warn('catalog refresh failed', {
          slug: servers[i]?.slug,
          reason: describeUpstreamError(r.reason).reason,
        });
      }
    });
  }

  start(): void {
    if (this.healthTimer) return;

    const probeTick = () => {
      void this.probeAll().catch((err) => log.error('health loop error', { err: String(err) }));
    };
    // Probe soon after boot so the dashboard is not blank, then on the interval.
    setTimeout(probeTick, 2000).unref();
    this.healthTimer = setInterval(probeTick, this.cfg.healthIntervalMs);
    this.healthTimer.unref();

    /*
     * A SEPARATE, slower loop re-reads every enabled upstream's tool list.
     *
     * This was missing, and its absence quietly disabled a security control.
     * refreshAll() ran once at boot, and probe() re-read the catalog only when
     * a server RECOVERED from being unreachable. So a server that stayed
     * healthy was never re-discovered, which means the definition hash in
     * tool_catalog could never detect a change: the whole rug-pull defence
     * depended on a refresh that only happened after an outage.
     *
     * It is deliberately slower than the health probe. Health is a cheap
     * server/discover or ping; this is a full tools/list per upstream plus a
     * transaction, so running it every 30 seconds would be wasteful for data
     * that rarely changes.
     */
    const catalogTick = () => {
      void this.refreshAll().catch((err) =>
        log.error('catalog loop error', { err: String(err) }),
      );
    };
    this.catalogTimer = setInterval(catalogTick, this.cfg.catalogIntervalMs);
    this.catalogTimer.unref();

    log.info('health and catalog loops started', {
      healthIntervalMs: this.cfg.healthIntervalMs,
      catalogIntervalMs: this.cfg.catalogIntervalMs,
      threshold: this.cfg.unhealthyThreshold,
    });
  }

  async stop(): Promise<void> {
    if (this.healthTimer) clearInterval(this.healthTimer);
    if (this.catalogTimer) clearInterval(this.catalogTimer);
    this.healthTimer = undefined;
    this.catalogTimer = undefined;
    await Promise.allSettled([...this.connections.keys()].map((id) => this.dropConnection(id)));
  }
}
