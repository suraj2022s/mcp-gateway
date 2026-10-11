/**
 * Minimal typed WooCommerce REST v3 client.
 *
 * WHY REST AND NOT SOMETHING ELSE
 *
 *  - Not WP-CLI over `kubectl exec`: needs pods/exec RBAC, parses fragile text,
 *    is slow per call, and bypasses WooCommerce's own validation.
 *  - Not direct SQL: orders live in HPOS tables (wp_wc_orders), so queries
 *    against wp_posts find nothing, and writing price meta does not change what
 *    checkout charges. SQL also skips hooks, emails and webhooks, so an
 *    agent-created product would not behave like a human-created one.
 *  - Not an existing WooCommerce MCP server or plugin: forbidden by the brief.
 *
 * REST is typed, authenticated, HPOS-agnostic by construction, and fires the
 * same hooks the admin UI does.
 *
 * WHY APPLICATION PASSWORDS AND NOT WOOCOMMERCE KEYS
 *
 * WooCommerce's own authentication code reads:
 *
 *     if ( is_ssl() ) { $user_id = $this->perform_basic_authentication(); }
 *     if ( $user_id ) { return $user_id; }
 *     return $this->perform_oauth_authentication();
 *
 * so over plain in-cluster HTTP, Basic auth and `?consumer_key=` are both
 * unreachable and only OAuth 1.0a runs. And OAuth 1.0a cannot work either,
 * because the signature base string is built from WordPress's stored home URL:
 *
 *     $base_request_uri = rawurlencode( get_home_url( null, $request_path, ... ) );
 *
 * We would sign the cluster Service URL while WordPress signs its canonical
 * public URL, so a correctly implemented signer still gets 401.
 *
 * WordPress Application Passwords authenticate in core BEFORE WooCommerce's
 * filter runs, so `authenticate()` returns early at its first line and accepts
 * the request. They are host-independent, so there is no base string to get
 * wrong. See docs/decisions/0002 and PLAN.md §7.2.
 */

import type { Config } from '../config.js';
import { log } from '../log.js';

export class WooError extends Error {
  // Explicit fields rather than constructor parameter properties: Node's
  // type-stripping refuses parameter properties, and avoiding them lets
  // `node --test` run straight off the TypeScript source with no build step.
  readonly status: number;
  readonly wooCode: string | undefined;
  readonly detail: string | undefined;

  constructor(message: string, status: number, wooCode?: string, detail?: string) {
    super(message);
    this.name = 'WooError';
    this.status = status;
    this.wooCode = wooCode;
    this.detail = detail;
  }
}

export interface ListResult<T> {
  items: T[];
  total: number;
  totalPages: number;
  /** True when a hard page cap stopped us before the end of the result set. */
  truncated: boolean;
}

interface StoreInfo {
  timezone: string;
  gmtOffsetHours: number;
  name: string;
}

export class WooClient {
  private storeInfo: StoreInfo | undefined;
  private readonly authHeader: string;

  private readonly cfg: Config;

  constructor(cfg: Config) {
    this.cfg = cfg;
    // Basic auth carrying a WordPress Application Password.
    this.authHeader =
      'Basic ' + Buffer.from(`${cfg.wpUser}:${cfg.wpAppPassword}`).toString('base64');
  }

  private headers(): Record<string, string> {
    return {
      // WordPress compares host AND port when deciding whether to redirect to
      // its canonical URL. A redirect would drop the Authorization header, so we
      // present the canonical host even though we dialled the Service name.
      Host: this.cfg.wpCanonicalHost,
      Authorization: this.authHeader,
      Accept: 'application/json',
    };
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    opts: { query?: Record<string, string | number | undefined>; body?: unknown } = {},
  ): Promise<{ data: T; headers: Headers }> {
    const url = new URL(this.cfg.wpBaseUrl + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
    }

    const headers = this.headers();
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';

    const started = Date.now();
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        // A silent 301 would drop the Authorization header and the failure would
        // look like bad credentials. Surface it as an error instead.
        redirect: 'manual',
        signal: AbortSignal.timeout(this.cfg.wpTimeoutMs),
      });
    } catch (err) {
      const cause = (err as { cause?: { code?: string } })?.cause?.code;
      const name = (err as Error)?.name;
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new WooError(
          `the store did not respond within ${this.cfg.wpTimeoutMs}ms`,
          504,
          'woo_mcp_timeout',
        );
      }
      throw new WooError(
        `could not reach the store at ${this.cfg.wpBaseUrl} (${cause ?? name ?? 'unknown error'})`,
        502,
        'woo_mcp_unreachable',
      );
    }

    const ms = Date.now() - started;

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location') ?? '(no Location header)';
      throw new WooError(
        `the store redirected to ${location}. WP_CANONICAL_HOST (${this.cfg.wpCanonicalHost}) ` +
          `probably does not match WordPress's siteurl/home option, so the Authorization ` +
          `header would have been dropped.`,
        502,
        'woo_mcp_unexpected_redirect',
      );
    }

    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = text === '' ? null : JSON.parse(text);
    } catch {
      // A WordPress 404 HTML page rather than a REST error almost always means
      // permalinks are not pretty, so /wp-json/* is not routed.
      throw new WooError(
        `the store returned non-JSON (HTTP ${res.status}). If this is an HTML page, ` +
          `permalinks are probably still "Plain", so /wp-json/wc/v3 is not routed. ` +
          `Run: wp rewrite structure '/%postname%/' --hard`,
        res.status,
        'woo_mcp_non_json',
        text.slice(0, 400),
      );
    }

    if (!res.ok) {
      const body = parsed as { code?: string; message?: string } | null;
      // Worth knowing: WooCommerce's authentication_fallback filter makes a bad
      // Application Password return a 401 whose message talks about CONSUMER
      // KEYS, pointing you at entirely the wrong problem. Hence the hint.
      const hint =
        res.status === 401
          ? ' (a 401 mentioning consumer keys is still an Application Password problem: ' +
            'check the mu-plugin enabling wp_is_application_passwords_available, and that ' +
            'the bootstrap Job registered the password)'
          : '';
      log.warn('woo request failed', {
        method,
        path,
        status: res.status,
        code: body?.code,
        ms,
        body: text.slice(0, 400),
      });
      throw new WooError(
        `${body?.message ?? `HTTP ${res.status}`}${hint}`,
        res.status,
        body?.code,
        text.slice(0, 400),
      );
    }

    log.debug('woo request ok', { method, path, status: res.status, ms });
    return { data: parsed as T, headers: res.headers };
  }

  /**
   * Store timezone, read from the PUBLIC REST index, which needs no credentials
   * and is cheap. Cached for the process lifetime: a store's timezone does not
   * change during a demo, and re-reading it on every list call would double the
   * round trips.
   */
  async getStoreInfo(): Promise<StoreInfo> {
    if (this.storeInfo) return this.storeInfo;
    const { data } = await this.request<{
      name?: string;
      timezone_string?: string;
      gmt_offset?: number | string;
    }>('GET', '/wp-json/');

    const tzRaw = data.timezone_string ?? '';
    const offset = Number(data.gmt_offset ?? 0);
    // A fresh WordPress has an empty timezone_string and behaves as UTC. We
    // fall back to UTC explicitly rather than guessing from the offset, and the
    // bootstrap Job sets a real zone so this path should not be hit.
    const timezone = tzRaw !== '' ? tzRaw : 'UTC';
    if (tzRaw === '') {
      log.warn('store has no timezone_string set; treating as UTC', { gmtOffset: offset });
    }

    this.storeInfo = {
      timezone,
      gmtOffsetHours: Number.isFinite(offset) ? offset : 0,
      name: data.name ?? 'store',
    };
    return this.storeInfo;
  }

  /** A single page. Used where the caller handles paging itself. */
  async getPage<T>(
    path: string,
    query: Record<string, string | number | undefined>,
  ): Promise<{ items: T[]; total: number; totalPages: number }> {
    const { data, headers } = await this.request<T[]>('GET', path, { query });
    return {
      items: Array.isArray(data) ? data : [],
      total: Number(headers.get('x-wp-total') ?? 0),
      totalPages: Number(headers.get('x-wp-totalpages') ?? 1),
    };
  }

  /**
   * Fetch every page up to a hard cap.
   *
   * REST `per_page` defaults to 10 and caps at 100, so a naive single request
   * silently undercounts "today's orders" the moment a store is busy. We page
   * to a bounded limit and report truncation rather than lying by omission.
   */
  async listAll<T>(
    path: string,
    query: Record<string, string | number | undefined>,
    perPage = 100,
  ): Promise<ListResult<T>> {
    const items: T[] = [];
    let page = 1;
    let total = 0;
    let totalPages = 1;

    for (; page <= this.cfg.maxPages; page++) {
      const res = await this.getPage<T>(path, { ...query, per_page: perPage, page });
      total = res.total;
      totalPages = res.totalPages;
      items.push(...res.items);
      if (page >= res.totalPages || res.items.length === 0) break;
    }

    return {
      items,
      total,
      totalPages,
      truncated: totalPages > this.cfg.maxPages,
    };
  }

  async post<T>(path: string, body: unknown): Promise<T> {
    const { data } = await this.request<T>('POST', path, { body });
    return data;
  }

  async get<T>(path: string, query: Record<string, string | number | undefined> = {}): Promise<T> {
    const { data } = await this.request<T>('GET', path, { query });
    return data;
  }

  /**
   * Cheap liveness check for /readyz. Hits the authenticated WooCommerce
   * namespace so a readiness pass means credentials work too, not merely that
   * WordPress is up.
   */
  async ping(): Promise<void> {
    await this.request('GET', '/wp-json/wc/v3/system_status', {
      query: { _fields: 'environment' },
    });
  }
}
