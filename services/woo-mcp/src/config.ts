/**
 * Configuration, read once at boot and validated loudly.
 *
 * Nothing here has a secret default. A missing credential must stop the process
 * rather than produce a server that answers tools/list and then fails every
 * call with a confusing 401.
 */

function required(name: string): string {
  const v = process.env[name];
  if (v === undefined || v === '') {
    throw new Error(
      `${name} is not set. The woo-mcp server refuses to start without it — ` +
        `see charts/store/templates/woo-mcp.yaml for where it comes from.`,
    );
  }
  return v;
}

function optionalInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`${name} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return n;
}

export interface Config {
  port: number;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  /** In-cluster Service URL we actually connect to, e.g. http://store-a-store-wordpress */
  wpBaseUrl: string;
  /**
   * The host[:port] WordPress considers canonical. Sent as the Host header on
   * every request so WordPress answers instead of issuing a redirect to its
   * canonical URL — a redirect would drop the Authorization header.
   */
  wpCanonicalHost: string;
  wpUser: string;
  wpAppPassword: string;
  wpTimeoutMs: number;
  /** Release name of the store, used in tool descriptions and log lines. */
  storeLabel: string;
  /** Hard ceiling on pages fetched per list call, so one tool cannot hang. */
  maxPages: number;
}

export function loadConfig(): Config {
  const level = (process.env.LOG_LEVEL ?? 'info') as Config['logLevel'];
  if (!['debug', 'info', 'warn', 'error'].includes(level)) {
    throw new Error(`LOG_LEVEL must be debug|info|warn|error, got ${JSON.stringify(level)}`);
  }

  const wpBaseUrl = required('WP_BASE_URL').replace(/\/+$/, '');
  if (!/^https?:\/\//.test(wpBaseUrl)) {
    throw new Error(`WP_BASE_URL must start with http:// or https://, got ${wpBaseUrl}`);
  }

  return {
    port: optionalInt('PORT', 3000),
    logLevel: level,
    wpBaseUrl,
    wpCanonicalHost: required('WP_CANONICAL_HOST'),
    wpUser: required('WP_USER'),
    wpAppPassword: required('WP_APP_PASSWORD'),
    wpTimeoutMs: optionalInt('WP_TIMEOUT_MS', 15_000),
    storeLabel: process.env.STORE_LABEL ?? 'store',
    maxPages: optionalInt('WP_MAX_PAGES', 10),
  };
}
