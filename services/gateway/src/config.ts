/**
 * Configuration. Read once, validated loudly, no secret defaults.
 *
 * The gateway refuses to start when a secret is missing or left at a
 * placeholder. That is deliberate: a gateway that boots with a default signing
 * key is how ContextForge shipped GHSA-5424-f25v-29r8, where the literal string
 * "changeme" was accepted as a valid JWT key in production. Failing closed at
 * boot is far better than failing open under load.
 */

import { stripTrailingSlashes } from './strings.js';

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

/**
 * One upstream the gateway registers for itself at boot.
 *
 * `credentialFromEnv` names an environment variable rather than carrying the
 * secret, so a credential reaches the database through the Kubernetes Secret and
 * never appears in a values file, a ConfigMap or this process's own config dump.
 */
export interface SeedServer {
  slug: string;
  name: string;
  url: string;
  credentialHeader?: string;
  credentialFromEnv?: string;
}

/**
 * Parse SEED_SERVERS.
 *
 * Invalid JSON throws at boot rather than being skipped. A silent skip here
 * would produce the exact failure this feature exists to prevent: every pod
 * healthy, and an empty dashboard.
 */
export function parseSeedServers(): SeedServer[] {
  const raw = process.env.SEED_SERVERS;
  if (!raw || raw.trim() === '' || raw.trim() === '[]') return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `SEED_SERVERS is not valid JSON: ${(err as Error).message}. ` +
        `It should be an array of {slug, name, url, credentialHeader?, credentialFromEnv?}.`,
    );
  }
  if (!Array.isArray(parsed)) throw new Error('SEED_SERVERS must be a JSON array');

  return parsed.map((entry, i) => {
    const e = entry as Record<string, unknown>;
    for (const field of ['slug', 'name', 'url'] as const) {
      if (typeof e[field] !== 'string' || !e[field]) {
        throw new Error(`SEED_SERVERS[${i}] is missing a string "${field}"`);
      }
    }
    return {
      slug: e.slug as string,
      name: e.name as string,
      url: e.url as string,
      credentialHeader: typeof e.credentialHeader === 'string' ? e.credentialHeader : undefined,
      credentialFromEnv: typeof e.credentialFromEnv === 'string' ? e.credentialFromEnv : undefined,
    };
  });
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
  /**
   * How often every enabled upstream's tool list is re-read.
   *
   * Separate from, and slower than, the health probe: health is one cheap round
   * trip, this is a full tools/list plus a transaction per upstream. It must
   * exist at all because the tool-definition hash can only detect a change if
   * something re-reads the definitions.
   */
  catalogIntervalMs: number;

  /**
   * Upstream servers to register on first boot, so the dashboard is not empty
   * after a fresh install. Matched on slug and INSERT-only: see seedUpstreams().
   */
  seedServers: SeedServer[];

  /**
   * Multi-store provisioning (the bonus section).
   *
   * Off unless the chart enables it, because it is the one feature that needs a
   * ServiceAccount able to create namespaces. A deployment that does not want
   * that capability should not have it, and with `enabled: false` the API
   * returns 501 rather than pretending.
   */
  stores: {
    enabled: boolean;
    /** Namespace prefix, so a store's namespace is predictable from its slug. */
    namespacePrefix: string;
    /** `{slug}` is substituted. Becomes the Ingress host and WP_HOME. */
    hostTemplate: string;
    /** `{slug}` and `{namespace}` are substituted. */
    mcpUrlTemplate: string;
    /** Path to charts/store inside this image. */
    chartPath: string;
    helmBinary: string;
    /** Extra values files passed to every provisioned store. */
    extraValuesFiles: string[];
    /**
     * One provisioning attempt's deadline, also the reconciler's staleness
     * bound. A WordPress bootstrap is genuinely slow, so this is minutes.
     */
    timeoutMs: number;
    /** Ceiling per non-admin user, so one member cannot fill the cluster. */
    maxPerUser: number;
  };

  /**
   * How long to keep serving after SIGTERM before closing the listener.
   *
   * Covers the window where Kubernetes has signalled the pod but kube-proxy has
   * not finished removing it from the Service, during which requests still
   * arrive. Must be shorter than terminationGracePeriodSeconds minus the drain
   * itself, or the kubelet SIGKILLs the process mid-request.
   */
  shutdownDrainMs: number;

  /**
   * Running an MCP server from a container image an admin supplies.
   *
   * Off by default and gated on the SAME ServiceAccount as store provisioning,
   * because it needs the same ability to create workloads. It is listed
   * separately so a deployment can provision stores without also agreeing to run
   * arbitrary images, which is a much larger thing to agree to.
   */
  hosted: {
    enabled: boolean;
    /** Path to charts/hosted-mcp inside this image. */
    chartPath: string;
    /** Namespace the hosted servers run in: the gateway's own. */
    namespace: string;
    /** Default container port and MCP path, overridable per server. */
    port: number;
    path: string;
    /** One install's deadline. An image pull on a cold node is the slow part. */
    timeoutMs: number;
    /** Ceiling, so one admin cannot fill the cluster with images. */
    maxServers: number;
  };

  /**
   * Above how many visible tools `tools/list` switches to progressive
   * disclosure: three meta-tools instead of the whole catalogue.
   *
   * A threshold rather than a mode, because the trade genuinely reverses. Below
   * it, listing every tool costs less than the extra round trip a search adds.
   * Above it, tool definitions dominate the context window before the model has
   * decided anything. 0 disables the feature entirely; 1 forces it on, which is
   * how the tests exercise it.
   */
  toolSearchThreshold: number;

  /**
   * OAuth 2.1, per the MCP authorization specification.
   *
   * Off by default: API keys already satisfy the mandatory per-user credential
   * requirement, and this adds a browser login flow on top. With it off the
   * discovery documents are not served and the endpoints answer 404, so a client
   * falls back to a key rather than starting a flow that cannot finish.
   */
  oauth: {
    enabled: boolean;
    /**
     * The externally reachable base URL of this gateway, with no trailing slash.
     *
     * Load-bearing and not guessable from inside the pod. It is the `issuer`, it
     * forms the canonical resource URI every token is bound to, and it is the
     * origin a client is redirected back from. A wrong value produces an
     * audience mismatch on every request, which is the correct failure but an
     * opaque one, so the gateway refuses to enable OAuth without it.
     */
    publicUrl: string;
  };

  /** Per-key rate limit. */
  rateLimitPerMinute: number;

  /**
   * Chat agent model.
   *
   * Two providers, chosen by `provider`:
   *   'anthropic'        the official Anthropic SDK against the Messages API
   *   'openai-compatible' plain chat-completions over fetch, which covers
   *                       Gemini, Groq, OpenRouter, Ollama and the rest
   *
   * Claude is NOT routed through the OpenAI-compatible shim even though one
   * exists. The Messages API differs in ways this agent depends on: tool calls
   * are content blocks rather than a separate field, `stop_reason` carries
   * `pause_turn` and `refusal` cases a chat-completions client cannot express,
   * and thinking and effort have no equivalent. See src/agent/anthropic.ts.
   */
  llm: {
    provider: 'anthropic' | 'openai-compatible';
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

/**
 * Pick the chat provider.
 *
 * Explicit LLM_PROVIDER wins. Otherwise it is inferred from the model name,
 * because getting this wrong is a silent failure rather than a loud one: a
 * Claude model sent to a chat-completions endpoint fails with an opaque 404,
 * and the reverse sends a Gemini model name to Anthropic. Inferring from the
 * name means setting LLM_MODEL alone does the right thing.
 */
function resolveProvider(): 'anthropic' | 'openai-compatible' {
  const explicit = process.env.LLM_PROVIDER;
  if (explicit === 'anthropic' || explicit === 'openai-compatible') return explicit;
  if (explicit) {
    throw new Error(
      `LLM_PROVIDER must be "anthropic" or "openai-compatible", got ${JSON.stringify(explicit)}`,
    );
  }
  const model = process.env.LLM_MODEL ?? 'claude-opus-5-5';
  return /^claude-/.test(model) ? 'anthropic' : 'openai-compatible';
}

export function loadConfig(): Config {
  // Checked here rather than at first use: OAuth with a wrong or missing issuer
  // fails on every request with an audience mismatch, which is the correct
  // behaviour and an opaque one. Better to refuse to start.
  if (process.env.OAUTH_ENABLED === 'true' && !process.env.OAUTH_PUBLIC_URL) {
    throw new Error(
      'OAUTH_PUBLIC_URL is required when OAUTH_ENABLED is true. It is the issuer, the ' +
        'audience every token is bound to, and the origin clients are redirected back from, ' +
        'and it cannot be inferred from inside the cluster. Set it to the externally ' +
        'reachable base URL, for example https://app.example.com',
    );
  }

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
    catalogIntervalMs: optionalInt('CATALOG_INTERVAL_MS', 300_000),

    seedServers: parseSeedServers(),

    stores: {
      enabled: process.env.STORES_ENABLED === 'true',
      namespacePrefix: process.env.STORES_NAMESPACE_PREFIX ?? 'store-',
      hostTemplate: process.env.STORES_HOST_TEMPLATE ?? 'shop-{slug}.localtest.me',
      mcpUrlTemplate:
        process.env.STORES_MCP_URL_TEMPLATE ??
        'http://{slug}-store-woo-mcp.{namespace}.svc.cluster.local:3000/mcp',
      chartPath: process.env.STORES_CHART_PATH ?? '/charts/store',
      helmBinary: process.env.HELM_BINARY ?? 'helm',
      extraValuesFiles: (process.env.STORES_VALUES_FILES ?? '')
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean),
      // 15 minutes. A WordPress bootstrap installs WooCommerce, creates pages
      // and seeds products; on a cold image pull it is minutes, not seconds.
      timeoutMs: optionalInt('STORES_TIMEOUT_MS', 900_000),
      maxPerUser: optionalInt('STORES_MAX_PER_USER', 3),
    },

    hosted: {
      enabled: process.env.HOSTED_SERVERS_ENABLED === 'true',
      chartPath: process.env.HOSTED_CHART_PATH ?? '/charts/hosted-mcp',
      namespace: process.env.HOSTED_NAMESPACE ?? process.env.POD_NAMESPACE ?? 'urumi',
      port: optionalInt('HOSTED_DEFAULT_PORT', 3000),
      path: process.env.HOSTED_DEFAULT_PATH ?? '/mcp',
      timeoutMs: optionalInt('HOSTED_TIMEOUT_MS', 300_000),
      maxServers: optionalInt('HOSTED_MAX_SERVERS', 5),
    },

    oauth: {
      enabled: process.env.OAUTH_ENABLED === 'true',
      publicUrl: stripTrailingSlashes(process.env.OAUTH_PUBLIC_URL ?? ''),
    },

    shutdownDrainMs: optionalInt('SHUTDOWN_DRAIN_MS', 5000),

    // 60 by default: four upstreams here produce ~31, so it is OFF for this
    // deployment and on for the ten-server case the stand-out item describes.
    // optionalInt rejects 0, so this reads the variable directly to keep 0
    // meaning "never".
    toolSearchThreshold: process.env.TOOL_SEARCH_THRESHOLD
      ? Number.parseInt(process.env.TOOL_SEARCH_THRESHOLD, 10)
      : 60,

    rateLimitPerMinute: optionalInt('RATE_LIMIT_PER_MINUTE', 120),

    llm: {
      provider: resolveProvider(),
      baseUrl: process.env.LLM_BASE_URL ?? 'https://generativelanguage.googleapis.com/v1beta/openai',
      apiKey: process.env.LLM_API_KEY || undefined,
      model: process.env.LLM_MODEL ?? 'claude-opus-5-5',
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
