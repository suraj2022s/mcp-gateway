/**
 * WooCommerce MCP server, Streamable HTTP, written for this assignment.
 *
 * Protocol posture: ONE endpoint serves both the 2026-07-28 revision (stateless,
 * `server/discover`, `subscriptions/listen`) and 2025-era clients that still
 * send `initialize`. `createMcpHandler` does this with its default
 * `legacy: 'stateless'`, so no session store and no sticky routing are needed
 * and the pod scales horizontally. The gateway's MCP client negotiates
 * whichever revision it prefers and both work.
 *
 * Reachability: this server has a ClusterIP Service, no Ingress and no NodePort,
 * and a NetworkPolicy that admits only the gateway namespace. It is not exposed
 * outside the cluster by design.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { loadConfig } from './config.js';
import { log, setLogLevel } from './log.js';
import { WooClient } from './woo/client.js';
import { registerTools } from './tools/index.js';

const cfg = loadConfig();
setLogLevel(cfg.logLevel);

const woo = new WooClient(cfg);

/**
 * The factory runs once per HTTP request and the instance is discarded after.
 *
 * Per request is not wasteful here: registering five tools is cheap, and it
 * keeps the process free of cross-caller state. Sharing one McpServer across
 * callers is what caused a cross-client response leak in the SDK
 * (CVE-2026-25536), so the per-request model is the safe default. The WooClient
 * is shared deliberately: it holds only configuration and a cached store
 * timezone, no per-caller state.
 */
const handler = createMcpHandler((ctx) => {
  const server = new McpServer({
    name: `woo-mcp:${cfg.storeLabel}`,
    version: '0.1.0',
    title: `WooCommerce (${cfg.storeLabel})`,
  });
  registerTools(server, woo, cfg);
  log.debug('built server instance', { era: ctx.era });
  return server;
});

const mcpNodeHandler = toNodeHandler(handler, {
  onerror: (err: unknown) => log.error('mcp handler error', { err: String(err) }),
});

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  const url = req.url ?? '/';
  const path = url.split('?')[0];

  // Liveness: process only. It must NOT call WordPress — a slow store would
  // otherwise restart-loop this pod, turning a degraded dependency into an
  // outage of our own.
  if (path === '/healthz') {
    json(res, 200, { status: 'ok', store: cfg.storeLabel });
    return;
  }

  // Readiness: does check the store, because an MCP server that cannot reach
  // its store has nothing useful to offer and should leave the Service.
  if (path === '/readyz') {
    woo
      .ping()
      .then(() => json(res, 200, { status: 'ready', store: cfg.storeLabel }))
      .catch((err) => {
        log.warn('readiness check failed', { err: err?.message ?? String(err) });
        json(res, 503, { status: 'not-ready', reason: err?.message ?? String(err) });
      });
    return;
  }

  if (path === '/mcp') {
    void mcpNodeHandler(req, res);
    return;
  }

  json(res, 404, { error: 'not found', hint: 'MCP endpoint is POST /mcp' });
});

server.listen(cfg.port, '0.0.0.0', () => {
  log.info('woo-mcp listening', {
    port: cfg.port,
    store: cfg.storeLabel,
    wpBaseUrl: cfg.wpBaseUrl,
    wpCanonicalHost: cfg.wpCanonicalHost,
    mcpPath: '/mcp',
  });
});

// Kubernetes sends SIGTERM and waits terminationGracePeriodSeconds. Closing the
// handler aborts in-flight modern exchanges rather than dropping them silently.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    log.info('shutting down', { signal });
    server.close(() => {
      void handler.close().then(() => process.exit(0));
    });
    // Do not hang forever if a connection refuses to drain.
    setTimeout(() => process.exit(0), 8000).unref();
  });
}

process.on('unhandledRejection', (err) => {
  log.error('unhandled rejection', { err: String(err) });
});
