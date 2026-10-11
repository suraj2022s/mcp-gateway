/**
 * Configuration. Read once, validated loudly, no secret defaults.
 *
 * The gateway refuses to start when a secret is missing or left at a
 * placeholder. That is deliberate: a gateway that boots with a default signing
 * key is how ContextForge shipped GHSA-5424-f25v-29r8, where the literal string
 * "changeme" was accepted as a valid JWT key in production. Failing closed at
 * boot is far better than failing open under load.
 */

export type Role = 'admin' | 'member';

function required(name: string, opts: { minLength?: number } = {}): string {
  const v = process.env[name];
  if (v === undefined || v === '') {
    throw new Error(`${name} is required. The gateway will not start without it.`);
  }
  const placeholders = ['changeme', 'change-me', 'secret', 'password', 'replace-me', 'todo', 'xxx'];
  if (placeholders.includes(v.toLowerCase())) {
    throw new Error(
      `${name} is set to the placeholder ${JSON.stringify(v)}. Refusing to start: ` +
        `a gateway running on a well-known secret is worse than one that is down.`,
    );
  }
  if (opts.minLength && v.length < opts.minLength) {
    throw new Error(`${name} must be at least ${opts.minLength} characters, got ${v.length}.`);
  }
  return v;
}

function optionalInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive integer`);
  return n;
}

export interface Config {
  port: number;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  databaseUrl: string;

  /** Pepper for API-key HMAC. Rotating it invalidates every issued key. */
  apiKeyPepper: string;
  /** AES-256-GCM key (32 bytes, base64) encrypting upstream credentials at rest. */
  credentialKey: Buffer;

  /** Seeded on first boot so the dashboard is usable without a manual step. */
  bootstrapAdminEmail: string;
  bootstrapAdminPassword: string;

  /** Upstream timeouts, in milliseconds. */
  connectTimeoutMs: number;
  listTimeoutMs: number;
  defaultCallTimeoutMs: number;

  /** Health loop. */
  healthIntervalMs: number;
  healthTimeoutMs: number;
  unhealthyThreshold: number;

  /** Per-key rate limit. */
  rateLimitPerMinute: number;

  /** Chat agent LLM. Provider-agnostic: anything OpenAI-compatible. */
  llm: {
    baseUrl: string;
    apiKey: string | undefined;
    model: string;
    maxToolRounds: number;
  };

  /**
   * Hosts allowed in the Host header. The MCP spec requires servers to validate
   * Host and Origin to blunt DNS-rebinding attacks from a browser on the user's
   * machine.
   */
  allowedHosts: string[];

  /**
   * Hosts or CIDRs an admin-registered upstream URL may point at.
   *
   * An allowlist, not a private-IP blocklist. Our own upstreams ARE private
   * cluster addresses, so blocking RFC1918 wholesale would break the product;
   * the risk is an admin pointing the gateway at something it should not reach,
   * such as a cloud metadata endpoint. See src/mcp/ssrf.ts.
   */
  upstreamAllowSuffixes: string[];
  upstreamAllowPublicHttps: boolean;
}

export function loadConfig(): Config {
  const level = (process.env.LOG_LEVEL ?? 'info') as Config['logLevel'];
  if (!['debug', 'info', 'warn', 'error'].includes(level)) {
    throw new Error(`LOG_LEVEL must be debug|info|warn|error`);
  }

  const rawKey = required('CREDENTIAL_ENCRYPTION_KEY', { minLength: 32 });
  let credentialKey: Buffer;
  try {
    credentialKey = Buffer.from(rawKey, 'base64');
  } catch {
    throw new Error('CREDENTIAL_ENCRYPTION_KEY must be base64');
  }
  if (credentialKey.length !== 32) {
    throw new Error(
      `CREDENTIAL_ENCRYPTION_KEY must decode to exactly 32 bytes for AES-256-GCM, ` +
        `got ${credentialKey.length}. Generate one with: openssl rand -base64 32`,
    );
  }

  return {
    port: optionalInt('PORT', 8080),
    logLevel: level,
    databaseUrl: required('DATABASE_URL'),

    apiKeyPepper: required('API_KEY_PEPPER', { minLength: 32 }),
    credentialKey,

    bootstrapAdminEmail: required('BOOTSTRAP_ADMIN_EMAIL'),
    bootstrapAdminPassword: required('BOOTSTRAP_ADMIN_PASSWORD', { minLength: 12 }),

    connectTimeoutMs: optionalInt('UPSTREAM_CONNECT_TIMEOUT_MS', 3000),
    listTimeoutMs: optionalInt('UPSTREAM_LIST_TIMEOUT_MS', 5000),
    defaultCallTimeoutMs: optionalInt('UPSTREAM_CALL_TIMEOUT_MS', 30000),

    healthIntervalMs: optionalInt('HEALTH_INTERVAL_MS', 30000),
    healthTimeoutMs: optionalInt('HEALTH_TIMEOUT_MS', 10000),
    unhealthyThreshold: optionalInt('UNHEALTHY_THRESHOLD', 3),

    rateLimitPerMinute: optionalInt('RATE_LIMIT_PER_MINUTE', 120),

    llm: {
      baseUrl: process.env.LLM_BASE_URL ?? 'https://generativelanguage.googleapis.com/v1beta/openai',
      apiKey: process.env.LLM_API_KEY || undefined,
      model: process.env.LLM_MODEL ?? 'gemini-3.5-flash-lite',
      maxToolRounds: optionalInt('LLM_MAX_TOOL_ROUNDS', 6),
    },

    allowedHosts: (process.env.ALLOWED_HOSTS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),

    upstreamAllowSuffixes: (process.env.UPSTREAM_ALLOW_SUFFIXES ?? '.svc.cluster.local,.svc')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    upstreamAllowPublicHttps: process.env.UPSTREAM_ALLOW_PUBLIC_HTTPS !== 'false',
  };
}
