/**
 * A small currency-conversion MCP server. The second of the three upstreams.
 *
 * WHY THIS EXISTS, RATHER THAN A WEATHER TOY
 *
 * Three upstreams are required. A weather or echo server would satisfy the
 * letter of that and demonstrate nothing, because no realistic prompt needs
 * weather AND WooCommerce orders together. This one makes the required
 * two-upstream prompt natural and commerce-shaped:
 *
 *     "What was today's order revenue in EUR?"
 *
 * which needs woo__list_orders and then fx__convert_currency. The gateway has
 * to aggregate two servers and the agent has to chain them.
 *
 * It also earns its place structurally:
 *
 *  - It REQUIRES a static bearer token, so the gateway's credential path is
 *    exercised end to end: an admin types the token into the dashboard, it is
 *    encrypted at rest, injected server-side on every call, and never returned
 *    to a browser. With only the Woo server, that code would be untested.
 *  - It falls back to a built-in rate table when the upstream API is
 *    unreachable, so a recorded demo does not depend on internet egress, and
 *    the fallback is reported honestly in the result rather than hidden.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { z } from 'zod';

const PORT = Number.parseInt(process.env.PORT ?? '3000', 10);
const EXPECTED_TOKEN = process.env.FX_API_TOKEN ?? '';
const RATES_URL = process.env.FX_RATES_URL ?? 'https://api.frankfurter.dev/v1/latest';
const BASE = (process.env.FX_BASE_CURRENCY ?? 'INR').toUpperCase();

if (!EXPECTED_TOKEN) {
  // Refusing to start unauthenticated is the point: this server exists partly
  // to prove the gateway carries a credential correctly, and an unauthenticated
  // one would prove nothing.
  console.error(
    JSON.stringify({
      level: 'error',
      svc: 'fx-mcp',
      msg: 'FX_API_TOKEN is required; refusing to start without authentication',
    }),
  );
  process.exit(1);
}

function logLine(level: string, msg: string, fields: Record<string, unknown> = {}): void {
  process.stdout.write(
    `${JSON.stringify({ ts: new Date().toISOString(), level, svc: 'fx-mcp', msg, ...fields })}\n`,
  );
}

/**
 * Rates relative to INR, used when the live API cannot be reached.
 *
 * Deliberately approximate and clearly labelled as a fallback in every result,
 * because silently serving stale numbers as if they were live would be worse
 * than failing.
 */
const FALLBACK_RATES: Record<string, number> = {
  INR: 1,
  USD: 0.0119,
  EUR: 0.0110,
  GBP: 0.0094,
  AED: 0.0437,
  SGD: 0.0154,
  JPY: 1.79,
  AUD: 0.0181,
};

interface RateLookup {
  rates: Record<string, number>;
  source: 'live' | 'fallback';
  asOf: string;
  note?: string;
}

let cache: { at: number; value: RateLookup } | undefined;
const CACHE_TTL_MS = 10 * 60 * 1000;

async function getRates(): Promise<RateLookup> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.value;

  try {
    const url = new URL(RATES_URL);
    url.searchParams.set('base', BASE);
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = (await res.json()) as { date?: string; rates?: Record<string, number> };
    if (!json.rates || Object.keys(json.rates).length === 0) throw new Error('no rates in response');

    const value: RateLookup = {
      rates: { [BASE]: 1, ...json.rates },
      source: 'live',
      asOf: json.date ?? new Date().toISOString().slice(0, 10),
    };
    cache = { at: Date.now(), value };
    logLine('info', 'fetched live rates', { base: BASE, count: Object.keys(json.rates).length });
    return value;
  } catch (err) {
    const value: RateLookup = {
      rates: FALLBACK_RATES,
      source: 'fallback',
      asOf: 'built-in table',
      note:
        `The live rate service was unreachable (${(err as Error).message}), so these are ` +
        `approximate built-in rates. Treat the figures as indicative.`,
    };
    logLine('warn', 'using fallback rates', { reason: (err as Error).message });
    return value;
  }
}

const handler = createMcpHandler(() => {
  const server = new McpServer({ name: 'fx-mcp', version: '0.1.0', title: 'Currency rates' });

  server.registerTool(
    'convert_currency',
    {
      title: 'Convert currency',
      description:
        'Convert an amount from one currency to another. Useful for restating order totals or ' +
        'revenue in a different currency. Returns the rate used and whether it was live.',
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: z.object({
        amount: z.number().describe('Amount to convert'),
        from: z.string().length(3).describe('Source currency code, e.g. INR'),
        to: z.string().length(3).describe('Target currency code, e.g. EUR'),
      }),
      outputSchema: z.object({
        amount: z.number(),
        from: z.string(),
        to: z.string(),
        converted: z.number(),
        rate: z.number(),
        source: z.string(),
        as_of: z.string(),
        note: z.string().optional(),
      }),
    },
    async (args) => {
      const from = args.from.toUpperCase();
      const to = args.to.toUpperCase();
      const { rates, source, asOf, note } = await getRates();

      const fromRate = rates[from];
      const toRate = rates[to];
      if (fromRate === undefined || toRate === undefined) {
        const known = Object.keys(rates).sort().join(', ');
        return {
          content: [
            {
              type: 'text',
              text: `Unknown currency code. I have rates for: ${known}.`,
            },
          ],
          isError: true,
        };
      }

      // Rates are quoted against BASE, so cross-convert through it.
      const rate = toRate / fromRate;
      const converted = Math.round(args.amount * rate * 100) / 100;
      const payload = {
        amount: args.amount,
        from,
        to,
        converted,
        rate: Math.round(rate * 1e6) / 1e6,
        source,
        as_of: asOf,
        ...(note ? { note } : {}),
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
      };
    },
  );

  server.registerTool(
    'list_rates',
    {
      title: 'List exchange rates',
      description: `List available exchange rates, quoted against ${BASE}.`,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: z.object({}),
      outputSchema: z.object({
        base: z.string(),
        rates: z.record(z.string(), z.number()),
        source: z.string(),
        as_of: z.string(),
        note: z.string().optional(),
      }),
    },
    async () => {
      const { rates, source, asOf, note } = await getRates();
      const payload = { base: BASE, rates, source, as_of: asOf, ...(note ? { note } : {}) };
      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
      };
    },
  );

  return server;
});

const mcpNodeHandler = toNodeHandler(handler, {
  onerror: (err: unknown) => logLine('error', 'mcp handler error', { err: String(err) }),
});

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  const path = (req.url ?? '/').split('?')[0];

  // Health endpoints are unauthenticated so kubelet probes work without a
  // credential, and they reveal nothing beyond liveness.
  if (path === '/healthz' || path === '/readyz') {
    json(res, 200, { status: 'ok' });
    return;
  }

  if (path === '/mcp') {
    // Static bearer token. This is what the gateway injects from its encrypted
    // credential store; a client that reaches this server without it gets 401,
    // which is how we can demonstrate that the credential really is in play.
    const auth = req.headers.authorization ?? '';
    const presented = /^Bearer\s+(.+)$/i.exec(auth.trim())?.[1]?.trim();
    if (presented !== EXPECTED_TOKEN) {
      res.writeHead(401, {
        'content-type': 'application/json',
        'www-authenticate': 'Bearer error="invalid_token"',
      });
      res.end(JSON.stringify({ error: 'a valid bearer token is required' }));
      return;
    }
    void mcpNodeHandler(req, res);
    return;
  }

  json(res, 404, { error: 'not found', hint: 'MCP endpoint is POST /mcp' });
});

server.listen(PORT, '0.0.0.0', () => {
  logLine('info', 'fx-mcp listening', { port: PORT, base: BASE, ratesUrl: RATES_URL });
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    logLine('info', 'shutting down', { signal });
    server.close(() => void handler.close().then(() => process.exit(0)));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
