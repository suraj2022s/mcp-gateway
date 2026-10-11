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
 * The policy seeded on first boot: members get read-only access.
 *
 * Expressed as tool-name suffixes rather than a fixed list so it still does the
 * right thing as upstreams come and go. Applied once at bootstrap; an admin can
 * change or remove it afterwards from the dashboard.
 */
export const MEMBER_WRITE_TOOL_PATTERNS = [
  'create_product',
  'update_order_status',
  'delete_product',
  'update_product',
];

/** The upstream tool name, with any `slug__` prefix removed. */
function unqualified(exposedName: string): string {
  return exposedName.includes('__') ? exposedName.split('__').slice(1).join('__') : exposedName;
}

export function isWriteTool(exposedName: string): boolean {
  return MEMBER_WRITE_TOOL_PATTERNS.includes(unqualified(exposedName));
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
