/**
 * Progressive disclosure: three meta-tools instead of hundreds of real ones.
 *
 * THE PROBLEM, IN NUMBERS
 *
 * Tool definitions are sent to the model on every turn, before it has decided
 * anything. Published measurements put 58 tools at roughly 55,000 tokens, and
 * Anthropic has reported configurations reaching 134,000 tokens of definitions
 * alone. Ten upstreams at thirty tools each lands squarely in that territory, and
 * the cost is paid per turn whether or not the model uses any of them.
 *
 * THE SHAPE, WHICH IS NOT INVENTED HERE
 *
 * The MCP client best-practices guide describes exactly this: fetch tool
 * definitions, defer injecting them into context, offer a `search_tools`
 * meta-tool, and load full definitions only as needed. Gateways that implement
 * it use pairs like get_tool/invoke_tool or discover_tools/call_tool. The
 * variation is in the names, not the idea.
 *
 * WHY THE GATEWAY DOES IT AND NOT THE CLIENT
 *
 * A client can only defer what the server makes deferrable. Claude Code, Cursor
 * and MCP Inspector all take `tools/list` at face value, so if this endpoint
 * returns 300 tools, 300 tools reach the model. The aggregation point is the only
 * place with both the full catalogue and the ability to answer a search, which
 * makes it the right place for the search surface.
 *
 * WHAT IT COSTS, STATED HONESTLY
 *
 * An extra round trip before the first real call, and a model that must be
 * willing to search. That is a bad trade at 31 tools and a good one at 300,
 * which is why this is a threshold rather than a mode: below it, every tool is
 * listed directly and these meta-tools do not appear at all.
 *
 * THE SECURITY PROPERTY THAT MUST NOT SLIP
 *
 * `gateway__call_tool` is a second path to calling a tool, and a second path is
 * exactly how an authorisation check gets forgotten. It therefore does not call
 * upstreams itself: it resolves the name and hands back to the SAME execution
 * function `tools/call` uses, so the policy check, the deny list, the timeout and
 * the audit row are the same code. And search only ever returns what
 * `visibleTools` already returned for that role, so a tool a member may not call
 * is not discoverable either.
 */

import { z } from 'zod';
import type { CatalogRow } from '../db/index.js';

/** The slug these live under. Reserved in naming.ts so no upstream can claim it. */
export const META_SLUG = 'gateway';

export const SEARCH_TOOLS = `${META_SLUG}__search_tools`;
export const DESCRIBE_TOOL = `${META_SLUG}__describe_tool`;
export const CALL_TOOL = `${META_SLUG}__call_tool`;

export const META_TOOL_NAMES = new Set([SEARCH_TOOLS, DESCRIBE_TOOL, CALL_TOOL]);

export const searchArgs = z.object({
  query: z
    .string()
    .min(1)
    .max(200)
    .describe('Words to look for in tool names, titles and descriptions'),
  server: z.string().max(40).optional().describe('Restrict to one server slug'),
  limit: z.number().int().min(1).max(50).default(10),
});

export const describeArgs = z.object({
  name: z.string().min(1).max(100).describe('The exact tool name from search_tools'),
});

export const callArgs = z.object({
  name: z.string().min(1).max(100).describe('The exact tool name from search_tools'),
  arguments: z.record(z.string(), z.unknown()).default({}),
});

/**
 * The three definitions handed to the model in place of the catalogue.
 *
 * The descriptions are written FOR a model, not for a human reading the code.
 * They say what to do in what order, because a model that does not understand
 * this layer will either give up or guess a tool name, and both look like the
 * gateway being broken.
 */
export function metaToolDefinitions(toolCount: number, serverCount: number) {
  return [
    {
      name: SEARCH_TOOLS,
      title: 'Search for tools',
      description:
        `Find tools by what they do. This gateway exposes ${toolCount} tools across ` +
        `${serverCount} servers, which is too many to list at once, so search for what you ` +
        `need instead. Returns tool names with one-line summaries. Call this FIRST, then ` +
        `${DESCRIBE_TOOL} to get the exact arguments, then ${CALL_TOOL} to run it. ` +
        `Search by capability rather than by guessing a name: "orders today", "create a ` +
        `product", "convert currency".`,
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Words describing what you want to do',
          },
          server: {
            type: 'string',
            description: 'Optional: restrict to one server slug, as shown in a result',
          },
          limit: { type: 'number', description: 'Maximum results, default 10' },
        },
        required: ['query'],
      },
    },
    {
      name: DESCRIBE_TOOL,
      title: 'Describe a tool',
      description:
        `Get the full input schema for one tool, by the exact name ${SEARCH_TOOLS} gave you. ` +
        `Do this before calling a tool you have not called before, because the arguments are ` +
        `not guessable.`,
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: `Exact tool name from ${SEARCH_TOOLS}` },
        },
        required: ['name'],
      },
    },
    {
      name: CALL_TOOL,
      title: 'Call a tool',
      description:
        `Run a tool found with ${SEARCH_TOOLS}. Pass its exact name and an arguments object ` +
        `matching the schema from ${DESCRIBE_TOOL}. Permissions, timeouts and audit logging ` +
        `are identical to calling the tool directly: this is a way to find tools, not a way ` +
        `around the rules.`,
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: `Exact tool name from ${SEARCH_TOOLS}` },
          arguments: {
            type: 'object',
            description: 'Arguments for the tool, matching its schema',
            additionalProperties: true,
          },
        },
        required: ['name'],
      },
    },
  ];
}

export interface SearchHit {
  name: string;
  server: string;
  title?: string;
  summary: string;
  score: number;
}

/**
 * Rank the catalogue against a query.
 *
 * Deliberately not a vector search. An embedding model would mean a second
 * inference dependency, a cache to keep warm and a cold-start problem, to rank
 * a few hundred short strings. Weighted term matching over name, title and
 * description is enough at this size and has the large advantage of being
 * explainable: a result can be traced to the word that matched it.
 *
 * The weights encode which field is evidence of what. A term in the NAME is the
 * strongest signal, because tool names are terse and deliberate. A term in the
 * title is next. A term in the description is weakest, since descriptions are
 * prose and mention many things in passing. An exact name match short-circuits
 * everything, so a model that already knows the name is never sent exploring.
 */
/**
 * Crudest possible stemming: drop a trailing plural.
 *
 * This exists because of a test. Searching "products" scored
 * `woo__create_product` at ZERO, because the plural does not substring-match the
 * singular, so a model asking the obvious question about products never saw the
 * tool that creates one. Singular and plural are the single most common way a
 * natural-language query misses a terse tool name: orders/order, rates/rate,
 * products/product.
 *
 * Deliberately not a real stemmer. Porter or Snowball would be a dependency and
 * a behaviour nobody can predict from reading the code, to handle inflections
 * that do not appear in tool names. This handles the one case that does, and a
 * term is matched if EITHER form is present, so nothing that matched before
 * stops matching.
 */
function stem(term: string): string {
  if (term.length > 4 && term.endsWith('ies')) return `${term.slice(0, -3)}y`;
  if (term.length > 4 && term.endsWith('es')) return term.slice(0, -2);
  if (term.length > 3 && term.endsWith('s')) return term.slice(0, -1);
  return term;
}

/**
 * How strongly a haystack matches a term: 1 for the term as written, 0.6 for its
 * stem only, 0 for neither.
 *
 * Exact beats stemmed deliberately. With a flat score, "products" matched
 * `list_products` and `create_product` identically, the tie fell to the
 * alphabetical tiebreak, and `create_product` came first — so the obvious query
 * about products led with the tool that creates one rather than the one that
 * lists them. An exact match is the stronger evidence and should rank that way;
 * the stem is there so the other tool is found at all.
 */
function termWeight(haystack: string, term: string): number {
  if (haystack.includes(term)) return 1;
  const st = stem(term);
  if (st !== term && haystack.includes(st)) return 0.6;
  return 0;
}

export function searchTools(
  rows: CatalogRow[],
  query: string,
  opts: { server?: string; limit: number },
): SearchHit[] {
  const terms = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1);

  const candidates = opts.server
    ? rows.filter((r) => r.exposed_name.startsWith(`${opts.server}__`))
    : rows;

  const hits: SearchHit[] = [];
  for (const r of candidates) {
    const name = r.exposed_name.toLowerCase();
    const title = (r.title ?? '').toLowerCase();
    const desc = (r.description ?? '').toLowerCase();

    // An exact name match wins outright, so knowing the name costs one call.
    let score = name === query.toLowerCase() ? 1000 : 0;

    for (const t of terms) {
      score += 10 * termWeight(name, t);
      score += 5 * termWeight(title, t);
      score += 2 * termWeight(desc, t);
    }

    if (score === 0) continue;

    const slug = r.exposed_name.split('__')[0];
    const summary = (r.description ?? r.title ?? '').replace(/\s+/g, ' ').slice(0, 160);
    hits.push({
      name: r.exposed_name,
      server: slug,
      ...(r.title ? { title: r.title } : {}),
      summary: summary || '(no description)',
      score,
    });
  }

  return hits
    // Ties broken by name, so the same query always returns the same order. A
    // model that sees results reshuffle between turns loses its place.
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, opts.limit);
}

/** Text a model reads, rather than JSON it has to parse. */
export function renderSearchResults(hits: SearchHit[], query: string, total: number): string {
  if (hits.length === 0) {
    return (
      `No tools matched "${query}" among the ${total} available to you. Try fewer or more ` +
      `general words, for example a single noun like "orders" or "products".`
    );
  }
  const lines = hits.map((h) => `- ${h.name}  (server: ${h.server})\n    ${h.summary}`);
  return (
    `${hits.length} of ${total} tools matched "${query}":\n\n${lines.join('\n')}\n\n` +
    `Next: call ${DESCRIBE_TOOL} with one of these names to get its arguments, then ` +
    `${CALL_TOOL} to run it.`
  );
}
