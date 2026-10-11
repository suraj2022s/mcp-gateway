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
import { Db } from './db/index.js';
import { PolicyEngine, isWriteTool, isAlwaysDenied } from './auth/policy.js';
import { UpstreamManager } from './mcp/upstream.js';
import { createGatewayMcp } from './mcp/server.js';
import { createApiRouter } from './http/api.js';
import { authenticateMcpRequest, requireAllowedHost, requireAnyAuth } from './http/auth.js';
import { RateLimiter, rateLimit } from './http/ratelimit.js';
import { hashPassword } from './auth/password.js';
import { ChatAgent, type ChatMessage } from './agent/chat.js';

const cfg = loadConfig();
setLogLevel(cfg.logLevel);

const db = new Db(cfg.databaseUrl);
const policy = new PolicyEngine();
const upstreams = new UpstreamManager(cfg, db);
const agent = new ChatAgent(cfg);
const limiter = new RateLimiter(cfg.rateLimitPerMinute);

const { handler: mcpHandler, notifyToolsChanged } = createGatewayMcp(cfg, db, upstreams, policy);
upstreams.setCatalogChangeHandler(() => {
  notifyToolsChanged();
  // A newly discovered hazardous tool must be denied as soon as it appears,
  // not at the next restart.
  void denyHazardousTools().catch((err) =>
    log.warn('could not apply hazardous-tool denials', { err: String(err) }),
  );
});

async function reloadPolicy(): Promise<void> {
  policy.replace(await db.listPolicies());
}

/**
 * First-boot seeding.
 *
 * Creates the admin account and the default read-only posture for members.
 * Idempotent: everything checks for existence first, so it is safe on every
 * replica and every restart.
 */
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

  // Members are read-only by default. This mirrors Urumi's own published advice
  // for WooCommerce agents: spend the first week read-only, and keep catalogue
  // access separate from order access. An admin can delete these rules.
  const policies = await db.listPolicies();
  if (policies.length === 0) {
    const catalog = await db.listCatalog();
    const writeTools = [...new Set(catalog.map((c) => c.exposed_name).filter(isWriteTool))];
    for (const tool of writeTools) {
      await db.createPolicy('member', null, tool, 'deny');
    }
    if (writeTools.length > 0) {
      log.info('seeded default member policy: write tools denied', { tools: writeTools });
    }
  }

  // Hazardous tools are denied to EVERY role, including admins, and this runs
  // on every boot rather than only on a fresh install. That is deliberate: these
  // tools arrive when an upstream is registered, which can be long after
  // seeding, so a one-shot check would miss them entirely.
  await denyHazardousTools();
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
      await db.createPolicy(role, null, tool, 'deny');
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

app.get('/healthz', (_req, res) => {
  // Process only. Says nothing about upstreams or the database on purpose.
  res.json({ status: 'ok' });
});

app.get('/readyz', async (_req, res) => {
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
app.post(
  '/mcp',
  requireAllowedHost(cfg.allowedHosts),
  express.json({ limit: '4mb' }),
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

// Anything other than POST on /mcp. Under the stateless posture the SDK answers
// legacy GET and DELETE with 405 itself; this is for clients that try something
// else entirely and deserve a clear message.
app.all('/mcp', (req, res) => {
  res
    .status(405)
    .set('Allow', 'POST')
    .json({ error: `the MCP endpoint accepts POST; got ${req.method}` });
});

app.use(express.json({ limit: '1mb' }));

app.use(
  '/api',
  createApiRouter({ cfg, db, upstreams, policy, notifyToolsChanged, reloadPolicy }),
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
          return fetch(input as Parameters<typeof fetch>[0], { ...init, headers });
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
  await seed();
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

  const shutdown = (signal: string) => {
    log.info('shutting down', { signal });
    server.close(() => {
      void (async () => {
        await upstreams.stop();
        await mcpHandler.close().catch(() => undefined);
        await db.close().catch(() => undefined);
        process.exit(0);
      })();
    });
    setTimeout(() => process.exit(0), 10_000).unref();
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
