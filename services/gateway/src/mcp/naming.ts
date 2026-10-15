/**
 * Tool-name namespacing: how two upstreams exposing the same tool name are kept
 * apart, and why this exact scheme.
 *
 * SCHEME
 *
 *     <slug>__<tool>
 *
 * where `slug` is admin-assigned, unique, immutable, and matches
 * `^[a-z][a-z0-9-]{1,19}$`.
 *
 * WHY '__' AND NOT '.' OR '-'
 *
 *  - A dot is legal in MCP tool names, and Docker's MCP gateway uses
 *    `server.tool`. We cannot: Anthropic's tool names must match
 *    ^[a-zA-Z0-9_-]{1,128}$ and OpenAI's ^[a-zA-Z0-9_-]{1,64}$, both of which
 *    reject dots. A dotted name would break the dashboard's own chat agent.
 *  - A single hyphen is ambiguous, because slugs and upstream tool names both
 *    contain hyphens, so `my-store-list-orders` cannot be split reliably.
 *    LiteLLM's own source notes this about its '-' separator.
 *  - '__' is unambiguous here only because slugs forbid underscores, so the
 *    FIRST '__' is always the separator. That constraint is what makes the
 *    scheme sound, and it is why the slug grammar is enforced at registration
 *    rather than merely documented. agentgateway and Cloudflare's portals reach
 *    the same conclusion from the other direction: they forbid their separator
 *    inside server ids.
 *
 * WHY ALWAYS PREFIX
 *
 * Prefixing only on collision (agentgateway's `conditional` mode) means names
 * CHANGE when a second server is added, breaking every client that had learned
 * the old name. Always prefixing costs a few characters and keeps names stable.
 *
 * WHY NOT serverInfo.name
 *
 * The spec says plainly that the name from serverInfo is not guaranteed unique
 * and SHOULD NOT be relied upon for disambiguation. An upstream could also
 * change it at will, or pick one that collides with another upstream on
 * purpose. The slug is ours, so an upstream cannot influence its own namespace.
 *
 * LENGTH
 *
 * Capped at 50 characters, below the 64 that OpenAI enforces, because clients
 * add their own prefixes on top: Claude Code exposes tools as
 * `mcp__<server>__<tool>`, and Cursor checks server name plus tool name against
 * a 60-character budget and silently truncates past it. A name that the client
 * mangles looks like a broken gateway.
 *
 * ROUTING
 *
 * Nothing routes by parsing an exposed name. Dispatch is an exact-match lookup
 * in a table built from the catalog, because a parse is a place where a caller
 * could aim a call at a server they are not allowed to reach. Parsing is used
 * ONLY for human-facing display.
 */

import { createHash } from 'node:crypto';

/** Slug grammar. No underscore, so the first '__' is unambiguous. */
export const SLUG_RE = /^[a-z][a-z0-9-]{1,19}$/;

/** The envelope every exposed name must fit, being the intersection of the MCP spec, Anthropic and OpenAI. */
export const EXPOSED_RE = /^[a-zA-Z0-9_-]{1,50}$/;

export const SEPARATOR = '__';
export const MAX_EXPOSED_LENGTH = 50;

/** Slugs we keep for the gateway's own meta-tools. */
export const RESERVED_SLUGS = new Set(['gateway', 'gw', 'mcp', 'admin', 'system', 'urumi']);

export interface SlugProblem {
  ok: false;
  reason: string;
}
export type SlugCheck = { ok: true } | SlugProblem;

export function validateSlug(slug: string): SlugCheck {
  if (!SLUG_RE.test(slug)) {
    return {
      ok: false,
      reason:
        'slug must be 2 to 20 characters, start with a lowercase letter, and contain only ' +
        'lowercase letters, digits and hyphens. Underscores are not allowed, because the ' +
        'first "__" in a tool name is the separator.',
    };
  }
  if (RESERVED_SLUGS.has(slug)) {
    return { ok: false, reason: `"${slug}" is reserved for the gateway itself` };
  }
  return { ok: true };
}

/**
 * Build the exposed name for an upstream tool.
 *
 * Characters outside the safe class become '_'. If the result would overflow,
 * or sanitisation changed the name (so two different upstream names could have
 * collapsed onto one), a short deterministic hash of the structured
 * [slug, originalName] tuple is appended. Hashing the tuple rather than the
 * concatenated string means two different tuples cannot hash alike by accident.
 */
export function exposedToolName(slug: string, originalName: string): string {
  const check = validateSlug(slug);
  if (!check.ok) throw new Error(`invalid server slug "${slug}": ${check.reason}`);

  const sanitised = originalName.replace(/[^a-zA-Z0-9_-]/g, '_');
  const plain = `${slug}${SEPARATOR}${sanitised}`;

  if (plain.length <= MAX_EXPOSED_LENGTH && sanitised === originalName) {
    return plain;
  }

  const digest = createHash('sha256')
    .update(JSON.stringify([slug, originalName]))
    .digest('hex')
    .slice(0, 8);

  const budget = MAX_EXPOSED_LENGTH - slug.length - SEPARATOR.length - digest.length - 1;
  const head = sanitised.slice(0, Math.max(1, budget));
  return `${slug}${SEPARATOR}${head}_${digest}`;
}

/**
 * Split an exposed name for DISPLAY only.
 *
 * Never use this to decide where a call goes. Routing must use the catalog
 * lookup table, so that an attacker-chosen name cannot be made to parse into a
 * server the caller has no access to.
 */
export function parseForDisplay(exposed: string): { slug: string; tool: string } | null {
  const i = exposed.indexOf(SEPARATOR);
  if (i <= 0) return null;
  return {
    slug: exposed.slice(0, i),
    tool: exposed.slice(i + SEPARATOR.length),
  };
}

/** sha256 of a tool definition, used to detect an upstream rewriting its tools after approval. */
export function toolDefinitionHash(def: {
  name: string;
  title?: string | undefined;
  description?: string | undefined;
  inputSchema: unknown;
  outputSchema?: unknown;
  annotations?: unknown;
}): string {
  // Stable key order so an irrelevant reordering is not reported as a change.
  const canonical = JSON.stringify({
    name: def.name,
    title: def.title ?? null,
    description: def.description ?? null,
    inputSchema: sortKeys(def.inputSchema),
    outputSchema: sortKeys(def.outputSchema ?? null),
    annotations: sortKeys(def.annotations ?? null),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function sortKeys(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(sortKeys);
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(value).sort()) {
    out[k] = sortKeys((value as Record<string, unknown>)[k]);
  }
  return out;
}

/**
 * Strip control characters from text that came from an upstream and will end up
 * in a model's context or the dashboard.
 *
 * Tool descriptions are attacker-controlled if an upstream is compromised, and
 * ANSI escapes have been used to hide instructions from a human reviewing them
 * while the model still reads them. Trail of Bits' work on "line jumping" is the
 * reference: a description returned by tools/list reaches the model before any
 * tool is ever called, so per-call approval never sees it.
 */
export function sanitiseUpstreamText(text: string | undefined, maxLength = 2000): string | undefined {
  if (text === undefined) return undefined;

  /*
   * BOUND THE INPUT BEFORE STRIPPING IT, not after.
   *
   * This capped its OUTPUT at maxLength while running both regexes over the
   * whole of an upstream's text, and nothing caps how much text an upstream
   * sends: a tool description arrives in a tools/list response with no size
   * limit of its own. So a hostile upstream could hand over megabytes and have
   * every byte scanned twice before the first 2000 characters were kept.
   *
   * A ReDoS linter is what drew attention here, and the backtracking profile
   * turned out to be the less interesting half. The two classes in the escape
   * pattern are disjoint, so there is no exponential blow-up -- but a global
   * regex over an unbounded string is a stall whatever its complexity class,
   * and `[` followed by a long run of digits with no terminator makes
   * the work super-linear per start position.
   *
   * The headroom is deliberate. Stripping only ever shortens, so 8x the output
   * budget leaves room for text that is mostly escape sequences to still yield
   * a full 2000 characters of readable result. Beyond that the input was not a
   * tool description.
   */
  const work = maxLength * 8;
  const bounded = text.length > work ? text.slice(0, work) : text;

  const stripped = bounded
    // ANSI/CSI escape sequences
    // The control characters in this pattern are the POINT of the function, not an accident:
    // it strips terminal escapes and C0 controls out of text an UPSTREAM chose, before
    // that text reaches an agent's context or a terminal. no-control-regex exists to
    // catch a control character typed by mistake, so it is exactly inverted here.
      // A ReDoS linter flags this pattern, and it stays, because the exposure is
      // gone rather than argued away: the input is capped above before either
      // regex runs. The two quantified classes are disjoint as well -- [0-9;?]
      // against [ -/], which is 0x30-0x3F against 0x20-0x2F -- so there is no
      // exponential blow-up to begin with, only per-position work that the cap
      // bounds. Hand-parsing ANSI escapes would be more code and more ways to be
      // wrong than the regex it replaced.
      // eslint-disable-next-line no-control-regex, redos-detector/no-unsafe-regex
    .replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, '')
    // other C0 controls except tab and newline
    // The control characters in this pattern are the POINT of the function, not an accident:
    // it strips terminal escapes and C0 controls out of text an UPSTREAM chose, before
    // that text reaches an agent's context or a terminal. no-control-regex exists to
    // catch a control character typed by mistake, so it is exactly inverted here.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  return stripped.length > maxLength ? `${stripped.slice(0, maxLength)}…[truncated]` : stripped;
}
