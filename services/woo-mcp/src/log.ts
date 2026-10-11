/**
 * Structured JSON logging to stdout.
 *
 * JSON because these lines get read out of `kubectl logs` and grepped under
 * time pressure; a consistent shape beats pretty printing. One line per event,
 * no multi-line stack dumps interleaving between pods.
 *
 * Deliberately never logs credentials. The redact list covers the fields that
 * would actually appear here if someone passed the wrong object.
 */

type Level = 'debug' | 'info' | 'warn' | 'error';

const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

let threshold = ORDER.info;

export function setLogLevel(level: Level): void {
  threshold = ORDER[level];
}

const REDACT = new Set([
  'password',
  'app_password',
  'appPassword',
  'authorization',
  'authHeader',
  'token',
  'secret',
  'apiKey',
  'api_key',
]);

function scrub(value: unknown, depth = 0): unknown {
  if (depth > 4 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => scrub(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = REDACT.has(k) ? '[redacted]' : scrub(v, depth + 1);
  }
  return out;
}

function emit(level: Level, msg: string, fields?: Record<string, unknown>): void {
  if (ORDER[level] < threshold) return;
  const line = {
    ts: new Date().toISOString(),
    level,
    svc: 'woo-mcp',
    msg,
    ...(fields ? (scrub(fields) as Record<string, unknown>) : {}),
  };
  // stdout for everything: one stream is easier to follow in kubectl logs.
  process.stdout.write(`${JSON.stringify(line)}\n`);
}

export const log = {
  debug: (msg: string, fields?: Record<string, unknown>) => emit('debug', msg, fields),
  info: (msg: string, fields?: Record<string, unknown>) => emit('info', msg, fields),
  warn: (msg: string, fields?: Record<string, unknown>) => emit('warn', msg, fields),
  error: (msg: string, fields?: Record<string, unknown>) => emit('error', msg, fields),
};
