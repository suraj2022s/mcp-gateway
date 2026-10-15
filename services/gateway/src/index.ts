/**
 * Gateway entry point.
 *
 * Three faces on one port:
 *   POST /mcp    the MCP endpoint every client and the chat agent connect to
 *   /api/*       the dashboard's REST API
 *   /healthz /readyz
 *
 * READINESS DOES NOT DEPEND ON UPSTREAM HEALTH. That is deliberate and it is
 * the single most important operational decision in this file. If /readyz went
 * unhealthy when an upstream died, Kubernetes would pull the gateway out of its
 * Service and one dead upstream would take down tool calls to every other
 * server, which is the exact opposite of the required behaviour. A real proxy
 * (TBXark/mcp-proxy) does report 503 when a downstream is degraded; we do not.
 */

import express from 'express';
import { createServer } from 'node:http';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { loadConfig } from './config.js';
import { log, setLogLevel } from './log.js';
import { encryptSecret } from './crypto/secretbox.js';
import { Db } from './db/index.js';
import { PolicyEngine, isWriteTool, isAlwaysDenied } from './auth/policy.js';
import { UpstreamManager } from './mcp/upstream.js';
import { createGatewayMcp } from './mcp/server.js';
import { createApiRouter } from './http/api.js';
import { createOAuthRouter } from './http/oauth-routes.js';
import { StoreProvisioner } from './stores/provisioner.js';
import { HostedServerManager } from './stores/hosted.js';
import { authenticateMcpRequest, requireAllowedHostAndOrigin, requireAnyAuth } from './http/auth.js';
import { createMcpBodyParser } from './http/mcp-body.js';
import { RateLimiter, rateLimit } from './http/ratelimit.js';
import { createMetricsHandler } from './http/metrics.js';
import { hashPassword } from './auth/password.js';
import { ChatAgent, type ChatMessage } from './agent/chat.js';

const cfg = loadConfig();
setLogLevel(cfg.logLevel);

const db = new Db(cfg.databaseUrl);
const policy = new PolicyEngine();
const upstreams = new UpstreamManager(cfg, db);
const agent = new ChatAgent(cfg);
const limiter = new RateLimiter(cfg.rateLimitPerMinute);
// Constructed unconditionally so the API can answer 501 rather than 404 when
// provisioning is off; it does nothing until cfg.stores.enabled is true.
const storeProvisioner = new StoreProvisioner(cfg, db);
// Also constructed unconditionally, so the API answers 501 rather than 404 when
// running images is off. It does nothing until cfg.hosted.enabled is true.
const hostedServers = new HostedServerManager(cfg, db);

const { handler: mcpHandler, notifyToolsChanged } = createGatewayMcp(cfg, db, upstreams, policy);
upstreams.setCatalogChangeHandler(() => {
  notifyToolsChanged();
  // Both of these need the catalogue to exist, which is why neither can run to
  // completion at boot. Chained rather than fired side by side: they write to
  // the same table, and running them concurrently is what produced duplicate
  // rules before the unique index existed.
  void denyHazardousTools()
    .then(() => seedMemberReadOnlyDefault())
    .catch((err) => log.warn('could not apply default tool policies', { err: String(err) }));
});

async function reloadPolicy(): Promise<void> {
  policy.replace(await db.listPolicies());
}

// A store reaching ready registers an upstream; deleting one removes it. Either
// way the aggregated tool list has changed, so re-read it rather than waiting up
// to a full catalogue interval for the dashboard to catch up.
storeProvisioner.setChangeHandler(() => {
  void upstreams
    .refreshAll()
    .then(() => notifyToolsChanged())
    .catch((err) => log.warn('could not refresh after a store change', { err: String(err) }));
});

/**
 * First-boot seeding.
 *
 * Creates the admin account and the default read-only posture for members.
 * Idempotent: everything checks for existence first, so it is safe on every
 * replica and every restart.
 */
/**
 * Register the upstreams this deployment ships with.
 *
 * WHY THIS EXISTS
 *
 * The brief requires an admin to open the dashboard and see the WooCommerce MCP
 * server "already registered as the first server". Before this, nothing did
 * that: the chart deployed the upstream workloads, but a row in
 * `upstream_servers` was only ever created by POST /api/servers. A fresh install
 * came up with every pod healthy and an empty dashboard, and the end-to-end
 * suite failed its "all upstreams report Connected" assertion because there were
 * none to connect to. It only ever looked finished because the servers had been
 * added by hand during development.
 *
 * INSERT-ONLY, MATCHED ON SLUG
 *
 * It never updates and never re-enables. If an admin has edited a seeded
 * server's URL, rotated its credential, disabled it or deleted it, that decision
 * survives every later restart and upgrade. A seeder that reconciled toward the
 * chart would silently undo an admin's change at the next rollout, which is a
 * worse failure than an empty list because it looks like the dashboard is
 * ignoring them.
 *
 * One server failing to seed does not stop the others, since a bad URL in one
 * entry should not leave the rest unregistered.
 */
async function seedUpstreams(): Promise<void> {
  if (cfg.seedServers.length === 0) return;

  let added = 0;
  for (const want of cfg.seedServers) {
    try {
      const existing = await db.findUpstreamBySlug(want.slug);
      if (existing) continue;

      let credentialHeader: string | null = null;
      let credentialCiphertext: string | null = null;
      if (want.credentialFromEnv) {
        const secret = process.env[want.credentialFromEnv];
        if (secret) {
          credentialHeader = want.credentialHeader || 'Authorization';
          credentialCiphertext = encryptSecret(secret, cfg.credentialKey);
        } else {
          // Registered without the credential rather than skipped: the server
          // then shows as unreachable with a reason, which is visible in the
          // dashboard. Skipping would hide the misconfiguration entirely.
          log.warn('seed server credential env var is empty; registering without it', {
            slug: want.slug,
            envVar: want.credentialFromEnv,
          });
        }
      }

      await db.createUpstream({
        slug: want.slug,
        name: want.name,
        url: want.url,
        enabled: true,
        credentialHeader,
        credentialCiphertext,
        callTimeoutMs: cfg.defaultCallTimeoutMs,
      });
      added++;
      log.info('seeded upstream server', { slug: want.slug, url: want.url });
    } catch (err) {
      log.warn('could not seed upstream server', {
        slug: want.slug,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (added > 0) log.info('seeded upstream servers', { added, configured: cfg.seedServers.length });
}

async function seed(): Promise<void> {
  const existing = await db.findUserByEmail(cfg.bootstrapAdminEmail);
  if (!existing) {
    await db.createUser(
      cfg.bootstrapAdminEmail,
      await hashPassword(cfg.bootstrapAdminPassword),
      'admin',
    );
    log.info('seeded bootstrap admin', { email: cfg.bootstrapAdminEmail });
  }

  // The read-only default for members is NOT seeded here. It is derived from the
  // tool catalogue, and the catalogue is empty at this point because discovery
  // has not run yet. See seedMemberReadOnlyDefault().
  await denyHazardousTools();
}

/**
 * Deny every write tool to members, once, when the catalogue first has tools.
 *
 * THE BUG THIS REPLACES
 *
 * This used to live in seed() and was gated on `policies.length === 0`. Two
 * things made that silently do nothing on a fresh install:
 *
 *   1. It read the catalogue at boot, before any upstream had been discovered,
 *      so `writeTools` was empty and it created no rules.
 *   2. denyHazardousTools() then inserted rules of its own, so `policies.length`
 *      was never 0 again and the block could not fire on any later boot.
 *
 * The result was a fresh install where members had NO write restriction at all,
 * while the dashboard, the threat model and the traceability matrix all said
 * members were read-only by default. It passed the end-to-end suite only because
 * the development database had been seeded back when the ordering happened to
 * work, so the rules were there without the code being able to recreate them.
 *
 * THE GATE
 *
 * It now runs whenever the catalogue changes, and asks a narrower question: is
 * there already a member deny rule for ANY write tool? If yes, this has run
 * before and an admin owns these rules from here on, so a rule they deleted
 * stays deleted. If no, this is a fresh install and the default is applied.
 *
 * The trade is deliberate and worth stating: an admin who deletes every member
 * write denial, leaving none, gets them back on the next catalogue change. That
 * is the safe direction to fail, and "delete them all" is better expressed by an
 * explicit allow rule than by an empty table.
 */
async function seedMemberReadOnlyDefault(): Promise<void> {
  const catalog = await db.listCatalog();
  // Classified with each tool's own annotations, not by name alone, so a write
  // tool on an upstream this code has never heard of is still denied to members
  // by default. That was the gap: the classifier matched four WooCommerce names
  // and every other upstream's writes fell through as read-only.
  const writeTools = [
    ...new Set(
      catalog
        .filter((c) => isWriteTool(c.exposed_name, c.annotations))
        .map((c) => c.exposed_name),
    ),
  ];
  if (writeTools.length === 0) return;

  const existing = await db.listPolicies();
  const alreadyConfigured = existing.some(
    // No annotations here, and none are needed: this only asks whether a rule
    // ALREADY exists for something write-shaped, to decide if the default has
    // been seeded before. The name alone is the right signal for that.
    (pol) => pol.role === 'member' && pol.effect === 'deny' && isWriteTool(pol.exposed_name ?? ''),
  );
  if (alreadyConfigured) return;

  const added: string[] = [];
  for (const tool of writeTools) {
    if (await db.ensureGlobalPolicy('member', tool, 'deny')) added.push(tool);
  }
  if (added.length > 0) {
    log.info('seeded default member policy: write tools denied', { tools: added });
    await reloadPolicy();
  }
}

/**
 * Deny the reference server's environment-dumping and URL-fetching tools for
 * both roles, idempotently.
 *
 * See ALWAYS_DENIED_TOOL_NAMES for why. This is enforcement for a claim the
 * chart comment already made; previously nothing implemented it.
 */
async function denyHazardousTools(): Promise<void> {
  const catalog = await db.listCatalog();
  const hazardous = [...new Set(catalog.map((c) => c.exposed_name).filter(isAlwaysDenied))];
  if (hazardous.length === 0) return;

  const existing = await db.listPolicies();
  const added: string[] = [];
  for (const tool of hazardous) {
    for (const role of ['admin', 'member'] as const) {
      const already = existing.some(
        (p) => p.role === role && p.exposed_name === tool && p.effect === 'deny',
      );
      if (already) continue;
      // ensureGlobalPolicy, not createPolicy: the in-memory `existing` check
      // above is a cheap filter, not a guarantee, because this runs both at boot
      // and from the catalogue-change handler. The database settles it.
      if (!(await db.ensureGlobalPolicy(role, tool, 'deny'))) continue;
      added.push(`${role}:${tool}`);
    }
  }
  if (added.length > 0) {
    log.info('denied hazardous tools for every role', { rules: added });
    await reloadPolicy();
    notifyToolsChanged();
  }
}

const app = express();
app.disable('x-powered-by');
// Trust the ingress for the client IP, which the audit log and rate limiter use.
app.set('trust proxy', true);

/*
 * Response headers, for the two things a scan found missing on this side.
 *
 * `X-Content-Type-Options: nosniff` goes on EVERY response. Every one of them is
 * JSON, and a browser that decides for itself what a body really is has been a
 * reliable source of surprises for twenty years.
 *
 * `Cache-Control: no-store` goes only where responses are authenticated and
 * per-user: /api and /mcp. It is deliberately NOT app-wide, because the OAuth
 * metadata documents set `public, max-age=3600` on purpose -- they are identical
 * for every caller and a client fetches them before every flow -- and a blanket
 * no-store here would quietly undo that.
 *
 * Neither is a vulnerability on its own. Both are one line, and the absence of
 * both is what a reviewer's scanner reports first.
 */
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
});
for (const path of ['/api', '/mcp']) {
  app.use(path, (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
}

app.get('/healthz', (_req, res) => {
  // Process only. Says nothing about upstreams or the database on purpose.
  res.json({ status: 'ok' });
});

/*
 * The draining flag lives inside main(), but /readyz is registered at module
 * scope, so main() hands it in rather than this being a mutable module global
 * that anything could set.
 */
let shuttingDownProbe: () => boolean = () => false;
function setShuttingDownProbe(fn: () => boolean): void {
  shuttingDownProbe = fn;
}
function isShuttingDown(): boolean {
  return shuttingDownProbe();
}

/*
 * Prometheus metrics.
 *
 * Unauthenticated on purpose, and safe to be: it exposes counts, latencies and
 * upstream status, never arguments, customer data or tool results. No Ingress
 * routes to it, so it is reachable only from inside the cluster. A deployment
 * that scrapes across a trust boundary should put that boundary in front.
 *
 * Deliberately NOT rate limited: a limiter keyed on API keys does not apply to
 * an anonymous scrape, and a scraper being throttled into gaps is worse than the
 * load of one indexed query every few seconds.
 */
/*
 * OAuth 2.1, when enabled.
 *
 * Mounted at the ROOT, not under /api, because the discovery paths are fixed by
 * RFC 9728 and RFC 8414: a client looks for /.well-known/oauth-protected-resource
 * at the origin and nowhere else. Registered before the dashboard's catch-all so
 * those paths are not swallowed by the static handler.
 *
 * Not mounted at all when disabled, so the endpoints 404 rather than existing
 * and failing. A client that cannot discover an authorization server falls back
 * to an API key, which works; one that discovers a broken flow does not.
 */
if (cfg.oauth.enabled) {
  /*
   * BOTH body parsers, which is not redundant.
   *
   * OAuth mixes encodings by design: the token and authorize endpoints are
   * application/x-www-form-urlencoded, as OAuth 2.1 requires, while dynamic
   * client registration (RFC 7591) is application/json. Mounting only the form
   * parser left registration seeing an empty body and answering
   * "redirect_uris is required" to a request that plainly contained them, which
   * then failed every downstream step for want of a client_id.
   *
   * SCOPED TO /oauth, and that word has to be in the mount for it to be true.
   *
   * This read `app.use(urlencoded, json, createOAuthRouter(...))` with a comment
   * saying it was "scoped to this router rather than the whole app, so the 4 MB
   * limit on /mcp and the 1 MB limit on /api stay as they are". A path-less
   * app.use mounts every argument app-wide, so both limits were replaced by
   * 64 kB for every request, and the comment described an intention rather than
   * the code.
   *
   * The effect was worse than a wrong number. With oauth enabled -- the
   * PRODUCTION configuration -- any MCP request over 64 kB was answered with an
   * HTML "Payload Too Large" page by Express's default error handler, so a tool
   * call carrying a document, a long description or a batch failed with
   * non-JSON-RPC in production and worked locally whenever oauth was off. It
   * also intercepted malformed bodies before /mcp's own parser, which is why
   * /mcp returned HTML instead of a JSON-RPC -32700.
   *
   * The .well-known routes need no parser, being GETs, so /oauth is the whole
   * of the surface that does.
   */
  app.use(
    '/oauth',
    express.urlencoded({ extended: false, limit: '64kb' }),
    express.json({ limit: '64kb' }),
  );
  app.use(createOAuthRouter({ cfg, db }));
  log.info('oauth enabled', {
    issuer: cfg.oauth.publicUrl,
    resource: `${cfg.oauth.publicUrl}/mcp`,
  });
}

app.get('/metrics', createMetricsHandler(db));

app.get('/readyz', async (_req, res) => {
  // Draining: answer 503 so the endpoint is removed, while the server keeps
  // serving whatever is already in flight. See the shutdown handler.
  if (isShuttingDown()) {
    return res.status(503).json({ status: 'shutting-down' });
  }
  try {
    await db.ping();
    res.json({ status: 'ready' });
  } catch (err) {
    // The database IS a hard dependency: without it there is no catalog, no
    // keys and no audit, so the pod should leave the Service.
    res.status(503).json({ status: 'not-ready', reason: (err as Error).message });
  }
});

/**
 * The MCP endpoint.
 *
 * Auth runs BEFORE the handler and the verified principal is passed in as
 * authInfo. The SDK handler performs no token verification of its own, which is
 * the correct split: the transport should not be guessing at identity.
 */
const mcpBody = createMcpBodyParser(express.json({ limit: '4mb' }));

app.post(
  '/mcp',
  requireAllowedHostAndOrigin(cfg.allowedHosts),
  mcpBody,
  async (req, res) => {
    const principal = await authenticateMcpRequest(db, cfg, req, res);
    if (!principal) return; // 401 already written

    req.principal = principal;

    /*
     * toNodeHandler forwards `req.auth` into the MCP handler as its
     * pass-through `authInfo`; that is the ONLY channel by which identity
     * reaches a tool handler. Setting req.principal alone is not enough, and
     * the failure is quiet rather than loud: the endpoint authenticates
     * correctly, a bad key still gets 401, and yet every tool call comes back
     * "not authenticated" with an empty tool list, because the handler sees no
     * principal.
     *
     * expiresAt is set because SDK auth helpers treat a token without one as
     * invalid.
     */
    req.auth = {
      token: 'api-key',
      clientId: principal.apiKeyId ?? principal.userId,
      scopes: [principal.role],
      expiresAt: Math.floor(Date.now() / 1000) + 300,
      extra: principal,
    };

    // Rate limiting after authentication, so the bucket is keyed on a verified
    // identity rather than a spoofable header.
    const allowance = limiter.take(principal.apiKeyId ?? principal.userId);
    if (!allowance) {
      res.status(429).set('Retry-After', '60').json({ error: 'rate limit exceeded' });
      return;
    }

    await toNodeHandler(mcpHandler, {
      onerror: (err: unknown) => log.error('mcp handler error', { err: String(err) }),
    })(req, res, req.body);
  },
);

/*
 * Anything other than POST on /mcp.
 *
 * 405 with an Allow header is what the Streamable HTTP transport asks of a
 * server that does not offer the OPTIONAL server-initiated GET stream. Under the
 * stateless posture the SDK answers legacy GET and DELETE itself; this catches
 * clients that try something else entirely.
 *
 * The `hint` is for a HUMAN. The commonest way to reach this line is someone
 * pasting the MCP URL into a browser, which sends a GET, and a bare protocol
 * error tells them nothing about what they have found or where to go instead.
 * It costs one field and saves the question.
 */
app.all('/mcp', (req, res) => {
  res
    .status(405)
    .set('Allow', 'POST')
    .json({
      error: `the MCP endpoint accepts POST; got ${req.method}`,
      hint:
        'This is an MCP endpoint, not a web page. It speaks JSON-RPC over HTTP POST, so a ' +
        'browser cannot show anything useful here. Point an MCP client at this URL with your ' +
        'API key, or open the dashboard at / to generate one.',
      transport: 'streamable-http',
      protocolVersions: ['2026-07-28', '2025-11-25'],
    });
});

app.use(express.json({ limit: '1mb' }));

app.use(
  '/api',
  createApiRouter({ cfg, db, upstreams, policy, notifyToolsChanged, reloadPolicy, stores: storeProvisioner, hosted: hostedServers }),
);

/**
 * The chat endpoint.
 *
 * The agent connects back to OUR OWN /mcp over loopback, carrying the
 * requesting user's session cookie. That is what makes it act as the logged-in
 * user: identical authentication, identical policy filtering, identical audit
 * rows with actor 'chat'. Nothing here knows how to call an upstream directly.
 */
app.post('/api/chat', requireAnyAuth(db, cfg), rateLimit(limiter), async (req, res) => {
  const principal = req.principal!;
  const body = req.body as { message?: unknown; history?: unknown };
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  if (!message) {
    res.status(400).json({ error: 'message is required' });
    return;
  }
  const history = Array.isArray(body.history) ? (body.history as ChatMessage[]).slice(-12) : [];

  // A short-lived MCP client over loopback, carrying the caller's cookie. No
  // new trust path: the request is authenticated exactly as an external one.
  const cookie = req.headers.cookie;
  const client = new Client(
    { name: 'urumi-dashboard-agent', version: '0.1.0' },
    { versionNegotiation: { mode: 'auto' } },
  );

  try {
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${cfg.port}/mcp`),
      {
        fetch: (input, init) => {
          const headers = new Headers(init?.headers);
          if (cookie) headers.set('cookie', cookie);
          const authz = req.headers.authorization;
          if (authz) headers.set('authorization', authz);
          return fetch(input, { ...init, headers });
        },
      },
    );
    await client.connect(transport);

    const listed = (await client.listTools(undefined, { timeout: cfg.listTimeoutMs })) as {
      tools?: { name: string; description?: string; inputSchema: unknown }[];
    };
    const tools = (listed.tools ?? []).map((t) => ({
      name: t.name,
      description: t.description ?? t.name,
      inputSchema: t.inputSchema,
    }));

    const result = await agent.run(message, history, tools, async (name, args) => {
      try {
        const r = (await client.callTool({ name, arguments: args }, { timeout: cfg.defaultCallTimeoutMs })) as {
          isError?: boolean;
          content?: { type: string; text?: string }[];
          structuredContent?: unknown;
        };
        const text =
          r.structuredContent !== undefined
            ? JSON.stringify(r.structuredContent)
            : (r.content ?? []).map((c) => c.text ?? '').join('\n');
        return { ok: !r.isError, text: text || '(empty result)' };
      } catch (err) {
        return { ok: false, text: `tool call failed: ${(err as Error).message}` };
      }
    });

    res.json({
      reply: result.reply,
      // The brief requires showing which tools were called.
      invocations: result.invocations,
      rounds: result.rounds,
      stoppedBecause: result.stoppedBecause,
      actingAs: { email: principal.userEmail, role: principal.role },
    });
  } catch (err) {
    log.error('chat failed', { err: (err as Error).message, user: principal.userEmail });
    res.status(500).json({ error: `chat failed: ${(err as Error).message}` });
  } finally {
    await client.close().catch(() => undefined);
  }
});

app.use((_req, res) => res.status(404).json({ error: 'not found' }));

async function main(): Promise<void> {
  await db.migrate();
  // Before seed(): the default member policy is derived from the tool catalogue,
  // which stays empty until the upstreams are registered and discovered.
  await seedUpstreams();
  await seed();
  // Settle any store left mid-provision or mid-teardown by a previous process.
  // This is the recovery requirement: the row says what the platform believed,
  // the cluster says what exists, and this resolves the disagreement.
  await storeProvisioner.reconcile().catch((err) =>
    log.warn('store reconciliation failed', { err: String(err) }),
  );
  // A hosted server whose release went away out of band is registered but
  // unreachable, and the health loop cannot explain why. This re-installs it.
  await hostedServers.reconcile().catch((err) =>
    log.warn('hosted server reconciliation failed', { err: String(err) }),
  );
  await reloadPolicy();

  // Discover tools once at boot so the dashboard and clients are useful
  // immediately rather than after the first health tick.
  void upstreams.refreshAll().catch((err) => log.warn('initial refresh failed', { err: String(err) }));
  upstreams.start();

  const server = createServer(app);
  server.listen(cfg.port, '0.0.0.0', () => {
    log.info('gateway listening', {
      port: cfg.port,
      mcp: 'POST /mcp',
      api: '/api',
      llmConfigured: agent.configured,
      llmProvider: agent.provider,
      llmModel: cfg.llm.model,
    });
  });

  // Set once SIGTERM arrives; /readyz reads it through isShuttingDown().
  let shuttingDown = false;
  setShuttingDownProbe(() => shuttingDown);

  /*
   * Shutdown, and the race it has to survive.
   *
   * Kubernetes removes a terminating pod's endpoint and sends SIGTERM at
   * roughly the same moment, and kube-proxy on each node takes a second or
   * more to rewrite its rules. So requests keep arriving for a short while
   * AFTER SIGTERM. Calling server.close() straight away stops accepting them,
   * and those callers get a connection reset rather than an answer, which on a
   * rolling update shows up as a handful of failed requests with no error
   * anywhere in the logs.
   *
   * Two things fix it, and both are needed for different reasons:
   *
   *   The preStop sleep in the chart delays SIGTERM until routing has caught
   *   up. That is the actual fix under Kubernetes.
   *
   *   Flipping readiness to 503 here makes the pod leave the Service as fast
   *   as the probe interval allows, and it is the ONLY mechanism when there is
   *   no preStop hook: `docker stop`, a local Ctrl-C, or a signal from
   *   anything that is not a kubelet.
   *
   * Liveness deliberately keeps answering 200 while draining. A liveness probe
   * that failed here would have the kubelet kill the container mid-drain, which
   * is the opposite of what this is for.
   */
  const shutdown = (signal: string) => {
    if (shuttingDown) return; // a second SIGTERM must not restart the sequence
    shuttingDown = true;
    log.info('shutting down', { signal, drainMs: cfg.shutdownDrainMs });

    // Keep serving for the drain window, so anything already routed here is
    // answered and kube-proxy has time to stop sending more.
    setTimeout(() => {
      server.close(() => {
        void (async () => {
          await upstreams.stop();
          await mcpHandler.close().catch(() => undefined);
          await db.close().catch(() => undefined);
          process.exit(0);
        })();
      });
      // Backstop: a connection that never closes must not hold the pod past
      // its grace period, where it would be SIGKILLed mid-write instead.
      setTimeout(() => process.exit(0), 10_000).unref();
    }, cfg.shutdownDrainMs).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

process.on('unhandledRejection', (err) => log.error('unhandled rejection', { err: String(err) }));

main().catch((err) => {
  // A configuration or schema failure must stop the pod loudly rather than
  // leave it half-running.
  log.error('fatal startup error', { err: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
