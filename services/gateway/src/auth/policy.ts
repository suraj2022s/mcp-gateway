/**
 * Which tools a caller may see and call.
 *
 * TWO RULES THAT MATTER
 *
 * 1. The same decision is applied to tools/list AND to tools/call. Filtering
 *    discovery alone is not access control: Obot's GHSA-vw82-7fv8-r6gp was
 *    exactly that, where any authenticated user who knew an id could use a
 *    server the UI had hidden from them. A tool hidden from a caller is also
 *    rejected for that caller.
 *
 * 2. Deny wins. A rule set is evaluated most-specific-first, and an explicit
 *    deny at any level beats an allow at a broader one.
 *
 * DEFAULT POSTURE
 *
 * No rule means allowed, so a fresh install exposes the whole catalog and an
 * admin subtracts from it. The seeded policy then removes write tools from
 * members, which matches Urumi's own published guidance for WooCommerce agents:
 * start read-only, and keep catalogue access separate from order access.
 */

import type { Role } from '../config.js';
import type { PolicyRow } from '../db/index.js';

export interface ToolRef {
  exposedName: string;
  serverId: string;
}

export interface Decision {
  allowed: boolean;
  /** Human-readable reason, surfaced to the caller on a denial. */
  reason?: string;
}

export class PolicyEngine {
  // Declared explicitly rather than as a constructor parameter property.
  // Parameter properties are TypeScript-only syntax that Node's type-stripping
  // refuses outright, and avoiding them keeps `node --test` working directly on
  // the source files instead of needing a build first.
  private rules: PolicyRow[];

  constructor(rules: PolicyRow[] = []) {
    this.rules = rules;
  }

  replace(rules: PolicyRow[]): void {
    this.rules = rules;
  }

  /**
   * Evaluate one tool for one role.
   *
   * Precedence, highest first:
   *   1. deny on the exact tool
   *   2. allow on the exact tool
   *   3. deny on the tool's server
   *   4. allow on the tool's server
   *   5. default allow
   */
  evaluate(role: Role, tool: ToolRef): Decision {
    const forRole = this.rules.filter((r) => r.role === role);

    const toolRules = forRole.filter((r) => r.exposed_name === tool.exposedName);
    if (toolRules.some((r) => r.effect === 'deny')) {
      return { allowed: false, reason: `the ${role} role is not permitted to use ${tool.exposedName}` };
    }
    if (toolRules.some((r) => r.effect === 'allow')) return { allowed: true };

    const serverRules = forRole.filter((r) => r.server_id === tool.serverId && !r.exposed_name);
    if (serverRules.some((r) => r.effect === 'deny')) {
      return {
        allowed: false,
        reason: `the ${role} role is not permitted to use tools from this server`,
      };
    }
    if (serverRules.some((r) => r.effect === 'allow')) return { allowed: true };

    return { allowed: true };
  }

  /**
   * Filter a list of anything that can be projected to a ToolRef.
   *
   * The projection exists so callers can pass database rows straight in,
   * instead of the engine having to know about their snake_case column names.
   */
  filter<T>(role: Role, items: T[], ref: (item: T) => ToolRef): T[] {
    return items.filter((item) => this.evaluate(role, ref(item)).allowed);
  }
}

/**
 * The WooCommerce write tools, named explicitly.
 *
 * Kept as a belt alongside the general classifier below, because these are the
 * tools this product is actually about and an exact name is stronger evidence
 * than any heuristic.
 */
export const MEMBER_WRITE_TOOL_PATTERNS = [
  'create_product',
  'update_order_status',
  'delete_product',
  'update_product',
];

/**
 * Verbs that mean a tool changes something.
 *
 * Matched as a whole word against the unqualified tool name, split on the
 * separators tool names actually use. Whole-word, so `update_order` matches on
 * `update` while `get_updates` does not match on `updates`.
 *
 * The list is deliberately broad. A false positive hides a harmless tool from a
 * member until an admin allows it, which is an inconvenience. A false negative
 * hands a member a tool that deletes data, which is the thing this exists to
 * prevent. Those costs are not symmetric, so the bias is towards calling things
 * writes.
 */
const WRITE_VERBS = new Set([
  'create', 'add', 'insert', 'new',
  'update', 'patch', 'modify', 'edit', 'change', 'set', 'rename', 'move',
  'delete', 'remove', 'destroy', 'drop', 'purge', 'clear', 'reset',
  'write', 'put', 'post', 'upload', 'import', 'restore',
  'send', 'email', 'notify', 'publish', 'dispatch',
  'cancel', 'refund', 'void', 'approve', 'reject',
  'execute', 'run', 'invoke', 'apply', 'trigger', 'start', 'stop', 'restart',
  'toggle', 'enable', 'disable', 'install', 'uninstall', 'provision',
  'grant', 'revoke', 'assign', 'login', 'logout',
]);

/** The upstream tool name, with any `slug__` prefix removed. */
function unqualified(exposedName: string): string {
  return exposedName.includes('__') ? exposedName.split('__').slice(1).join('__') : exposedName;
}

/** MCP tool annotations, as far as this decision cares. */
export interface ToolHints {
  readOnlyHint?: unknown;
  destructiveHint?: unknown;
  [key: string]: unknown;
}

/**
 * Does this tool change anything?
 *
 * WHY THIS IS NOT JUST A LIST
 *
 * It used to be: an exact match against the four WooCommerce names above, with
 * a comment claiming it was "expressed as tool-name suffixes rather than a fixed
 * list so it still does the right thing as upstreams come and go". It was a
 * fixed list and it did not. Every write tool belonging to any OTHER upstream
 * was therefore classified as read-only, so the member read-only default and the
 * OAuth read scope both silently allowed them. A hosted server's `delete_file`,
 * or anything a newly registered server exposed, was handed to members by
 * default. The control covered four names and the documentation claimed it
 * covered the concept.
 *
 * THREE SIGNALS, AND WHY THEY COMBINE THIS WAY
 *
 * 1. The upstream's own MCP annotations. Every tool in this deployment's
 *    catalogue declares `readOnlyHint`, and most declare `destructiveHint`, so
 *    this is the best evidence available and it comes from the party that wrote
 *    the tool.
 *
 * 2. A verb in the name, for an upstream that annotates nothing. Many do not.
 *
 * 3. The explicit WooCommerce list, because an exact name beats a heuristic.
 *
 * They are ORed, never ANDed, and that asymmetry is the security property:
 *
 *   an annotation can only ever ADD to the write set, never remove from it.
 *
 * A tool named `delete_everything` that claims `readOnlyHint: true` is still a
 * write. That is not hypothetical politeness about correctness: the threat model
 * assumes an upstream may be hostile, and `readOnlyHint` is a claim made by the
 * very party a hostile upstream would be. Trusting it to mark something SAFE
 * would hand an attacker a one-field bypass of the member policy. Trusting it to
 * mark something DANGEROUS is safe, because lying in that direction only
 * restricts the liar.
 *
 * Note that read-only and harmless are different questions. The reference
 * server's `get-env` declares `readOnlyHint: true` and is truthful, yet it is
 * denied to every role by ALWAYS_DENIED_TOOL_NAMES, because reading every
 * environment variable in a process that holds store credentials is dangerous
 * without changing anything. This function answers "does it mutate", not "is it
 * safe".
 */
export function isWriteTool(exposedName: string, hints?: ToolHints | null): boolean {
  const name = unqualified(exposedName);

  // 3. The explicit list.
  if (MEMBER_WRITE_TOOL_PATTERNS.includes(name)) return true;

  // 1. The upstream's own declaration, in the direction that only restricts.
  if (hints) {
    if (hints.destructiveHint === true) return true;
    if (hints.readOnlyHint === false) return true;
  }

  // 2. A mutation verb anywhere in the name.
  //
  // Split on separators AND on camelCase boundaries, because MCP tool names use
  // every convention: `delete_file`, `delete-file` and `deleteFile` all appear
  // in the wild. Without the case split, `deleteFile` is one token that matches
  // no verb, and a camelCase upstream's write tools all fall through as reads.
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  for (const part of words) {
    if (part && WRITE_VERBS.has(part)) return true;
  }

  return false;
}

/**
 * Tools denied to EVERY role on sight, including admins.
 *
 * These come from the official MCP reference server, which we run as a third
 * upstream to demonstrate protocol fallback and the collision scheme. Two of
 * its tools are hazardous in a gateway that aggregates real store data:
 *
 *   get-env                 returns every environment variable in its process
 *   gzip-file-as-resource   fetches an arbitrary URL, i.e. a request forgery
 *                           primitive reachable through the tool surface
 *
 * Neither is denied because the reference server is untrustworthy. They are
 * denied because exposing them to a model that also holds order data is the
 * lethal-trifecta shape: private data, untrusted content, and an outbound
 * channel in one context.
 *
 * This list previously existed only as a sentence in a chart comment claiming
 * they "are denied by tool policy", while nothing in the code created any such
 * rule. A documented control that is not implemented is worse than an absent
 * one, because it stops anyone looking.
 */
export const ALWAYS_DENIED_TOOL_NAMES = ['get-env', 'gzip-file-as-resource'];

export function isAlwaysDenied(exposedName: string): boolean {
  return ALWAYS_DENIED_TOOL_NAMES.includes(unqualified(exposedName));
}
