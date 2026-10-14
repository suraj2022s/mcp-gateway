/**
 * The downstream MCP endpoint: the single URL every client and the dashboard
 * chat agent connect to.
 *
 * WHY THE LOW-LEVEL Server AND NOT McpServer
 *
 * McpServer wants a zod schema per tool. We are a proxy: our tools' schemas are
 * whatever the upstreams published, as raw JSON Schema. Round-tripping those
 * through zod would lose or mangle keywords we do not model. The low-level
 * Server lets us pass each upstream's inputSchema through untouched, which is
 * both more honest and less code. The SDK's own guidance names this as the layer
 * for "a gateway that forwards whatever method arrives".
 *
 * STATELESS BY CONSTRUCTION
 *
 * createMcpHandler builds a fresh Server per HTTP request and keeps nothing
 * between requests, so any replica can serve any request with no sticky
 * sessions. A fresh instance per request also avoids the cross-caller response
 * leak that CVE-2026-25536 describes, which came from sharing one server object
 * between callers.
 *
 * BOTH PROTOCOL ERAS
 *
 * The default legacy posture is 'stateless', so this one endpoint answers
 * 2026-07-28 clients and 2025-era clients alike. We deliberately do NOT use
 * legacy:'reject': that is the posture Microsoft's gateway took, and it locks
 * out MCP Inspector's default mode and any client still on the older revision.
 */

import {
  Server,
  createMcpHandler,
  type McpHttpHandler,
  type AuthInfo,
  type CallToolResult,
  type ListToolsResult,
  type Tool,
} from '@modelcontextprotocol/server';
import { createHash } from 'node:crypto';
import type { Config, Role } from '../config.js';
import type { Db } from '../db/index.js';
import { log } from '../log.js';
import { PolicyEngine } from '../auth/policy.js';
import { isWriteTool } from '../auth/policy.js';
import { SCOPE_WRITE, scopeSatisfies } from '../auth/oauth.js';
import type { ToolHints } from '../auth/policy.js';
import { UpstreamManager, describeUpstreamError } from './upstream.js';
import {
  META_SLUG,
  META_TOOL_NAMES,
  SEARCH_TOOLS,
  DESCRIBE_TOOL,
  CALL_TOOL,
  metaToolDefinitions,
  searchTools,
  renderSearchResults,
  searchArgs,
  describeArgs,
  callArgs,
} from './meta.js';

/**
 * Identity the HTTP layer attaches to a verified request.
 *
 * The index signature is required because this travels as AuthInfo.extra,
 * which the SDK types as Record<string, unknown>.
 */
export interface GatewayPrincipal {
  userId: string;
  userEmail: string;
  role: Role;
  apiKeyId: string | null;
  actor: 'mcp' | 'chat';
  /**
   * How this caller authenticated.
   *
   * Declared rather than left to the index signature because the WRITE SCOPE
   * CHECK depends on it. An API key or a dashboard session carries the user's
   * full role; an OAuth token carries only the scopes the user approved on the
   * consent screen, which may be narrower. Treating the two identically is
   * exactly the bug this field exists to prevent.
   */
  authMethod?: 'api-key' | 'session' | 'oauth';
  /** The granted scope string, when authMethod is 'oauth'. */
  oauthScope?: string;
  oauthClientId?: string;
  [key: string]: unknown;
}

function principalOf(authInfo: AuthInfo | undefined): GatewayPrincipal | undefined {
  const extra = authInfo?.extra as GatewayPrincipal | undefined;
  if (!extra?.userId) return undefined;
  return extra;
}

/** Digest of the arguments, so the audit log records shape without storing PII. */
function argDigest(args: unknown): string {
  try {
    return createHash('sha256').update(JSON.stringify(args ?? null)).digest('hex').slice(0, 16);
  } catch {
    return 'unserialisable';
  }
}

export interface GatewayMcp {
  handler: McpHttpHandler;
  /** Tell every connected modern client that the tool set changed. */
  notifyToolsChanged: () => void;
}

export function createGatewayMcp(
  cfg: Config,
  db: Db,
  upstreams: UpstreamManager,
  policy: PolicyEngine,
): GatewayMcp {
  /**
   * Resolve the caller's visible tool set, and the routing table for it.
   *
   * Routing is an exact-name lookup built here, never a parse of the exposed
   * name. That is the point: a caller cannot craft a name that "parses" into a
   * server they have no access to, because parsing is not how dispatch works.
   */
  /**
   * The tools this caller may see.
   *
   * Takes the whole principal rather than just the role, because the visible set
   * depends on two independent things: the role, via the policy engine, and the
   * granted OAuth scope, which can be narrower than the role. Passing only the
   * role was the original signature and it made the scope filter impossible to
   * express here.
   */
  async function visibleTools(who: GatewayPrincipal) {
    const rows = await db.listCatalog();
    const usable = rows.filter(
      (r) =>
        r.enabled &&
        r.approved &&
        // A definition that changed since approval is withheld until an admin
        // looks at the diff. This is the rug-pull defence.
        !r.changed_pending,
    );
    const allowed = policy.filter(who.role, usable, (r) => ({
      exposedName: r.exposed_name,
      serverId: r.server_id,
    }));

    /*
     * A read-only OAuth token is not offered write tools.
     *
     * The stand-out requirement for tool permissions is that a restricted tool
     * is "hidden from the tool list AND rejected if called directly". The
     * rejection is enforced in executeToolCall; this is the hiding. Without it a
     * client would be handed tools its token cannot use, and the model would
     * discover that only by being refused mid-task.
     */
    if (who.authMethod === 'oauth' && !scopeSatisfies(who.oauthScope ?? '', SCOPE_WRITE)) {
      // The catalogue row carries the upstream's own annotations, so the
      // classifier gets its best signal rather than falling back to the name.
      return allowed.filter((t) => !isWriteTool(t.exposed_name, t.annotations as ToolHints | null));
    }
    return allowed;
  }

  /**
   * Upstream schemas are raw JSON Schema that we pass through untouched, so we
   * assert rather than model their shape. The only normalisation is to ensure
   * an object schema has `type: "object"`: some servers omit it, and clients
   * that validate reject the tool outright if it is missing.
   */
  function passthroughSchema(schema: unknown): Tool['inputSchema'] {
    const base =
      schema && typeof schema === 'object' && !Array.isArray(schema)
        ? (schema as Record<string, unknown>)
        : {};
    if (base.type === undefined) {
      return { ...base, type: 'object' } as Tool['inputSchema'];
    }
    return base as Tool['inputSchema'];
  }

  const handler = createMcpHandler(async (ctx) => {
    const principal = principalOf(ctx.authInfo);
    const server = new Server(
      { name: 'urumi-gateway', version: '0.1.0', title: 'Urumi MCP Gateway' },
      { capabilities: { tools: { listChanged: true } } },
    );

    server.setRequestHandler('tools/list', async (): Promise<ListToolsResult> => {
      // An unauthenticated request never reaches here: the HTTP layer rejects
      // it with 401 before the handler runs. This is belt and braces.
      if (!principal) {
        return { tools: [], cacheScope: 'private', ttlMs: 0 };
      }

      const tools = await visibleTools(principal);

      /*
       * Progressive disclosure, above the threshold.
       *
       * Tool definitions are sent to the model on every turn, before it has
       * decided anything, so a large catalogue is a per-turn tax. Published
       * measurements put 58 tools at roughly 55,000 tokens. Above
       * cfg.toolSearchThreshold this returns three meta-tools instead, and the
       * model searches for what it needs: see src/mcp/meta.ts.
       *
       * Below the threshold the whole catalogue is listed, because the extra
       * round trip a search costs is worse than listing 31 tools directly.
       */
      if (cfg.toolSearchThreshold > 0 && tools.length > cfg.toolSearchThreshold) {
        const servers = new Set(tools.map((t) => t.exposed_name.split('__')[0]));
        log.debug('serving meta-tools instead of the catalogue', {
          visible: tools.length,
          threshold: cfg.toolSearchThreshold,
        });
        return {
          // Through passthroughSchema, the same helper the real tools use: a
          // schema written as a TypeScript literal narrows to types the SDK's
          // Tool does not accept, and this is exactly the conversion it exists
          // for.
          tools: metaToolDefinitions(tools.length, servers.size).map(
            (t): Tool => ({
              name: t.name,
              title: t.title,
              description: t.description,
              inputSchema: passthroughSchema(t.inputSchema),
            }),
          ),
          cacheScope: 'private',
          ttlMs: 0,
        };
      }

      return {
        // Deterministic order, as the spec asks for.
        tools: tools
          .map(
            (t): Tool => ({
              name: t.exposed_name,
              ...(t.title ? { title: t.title } : {}),
              ...(t.description ? { description: t.description } : {}),
              inputSchema: passthroughSchema(t.input_schema),
              ...(t.output_schema
                ? { outputSchema: passthroughSchema(t.output_schema) }
                : {}),
              ...(t.annotations ? { annotations: t.annotations as Tool['annotations'] } : {}),
            }),
          )
          .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
        // 'private' because this list varies by the caller's role. Marking it
        // public would let a shared cache serve one member's tool list to
        // another.
        cacheScope: 'private',
        // Zero, because any positive TTL would keep a disabled server's tools
        // alive in a client that honours it.
        ttlMs: 0,
      };
    });

    /*
     * The ONE place a tool call is executed.
     *
     * Extracted so that gateway__call_tool (see src/mcp/meta.ts) goes through
     * exactly this code rather than its own copy. A second execution path is
     * precisely how a permission check comes to be forgotten in one of them, so
     * there is only one: the policy lookup, the deny list, the disabled-server
     * check, the timeout and the audit row are shared by construction.
     */
    async function executeToolCall(
      exposedName: string,
      args: Record<string, unknown>,
    ): Promise<CallToolResult> {
      const started = new Date();
      const t0 = Date.now();

      const finish = async (
        outcome: 'success' | 'error' | 'timeout' | 'denied',
        opts: { serverId?: string | null; slug?: string | null; tool?: string; errorClass?: string },
      ) => {
        await db.writeAudit({
          userId: principal?.userId ?? null,
          userEmail: principal?.userEmail ?? null,
          apiKeyId: principal?.apiKeyId ?? null,
          actor: principal?.actor ?? 'mcp',
          serverId: opts.serverId ?? null,
          serverSlug: opts.slug ?? null,
          tool: opts.tool ?? exposedName,
          exposedName,
          startedAt: started,
          durationMs: Date.now() - t0,
          outcome,
          errorClass: opts.errorClass ?? null,
          argDigest: argDigest(args),
        });
      };

      if (!principal) {
        await finish('denied', { errorClass: 'UNAUTHENTICATED' });
        return { content: [{ type: 'text', text: 'not authenticated' }], isError: true };
      }

      // Look the name up in the caller's OWN visible set, so an unknown tool
      // and a forbidden tool are indistinguishable to the caller. That avoids
      // turning the error into an oracle for what exists.
      const visible = await visibleTools(principal);
      const entry = visible.find((t) => t.exposed_name === exposedName);

      if (!entry) {
        // Distinguish, for the audit log only, between "does not exist" and
        // "exists but is not yours".
        const all = await db.listCatalog();
        const exists = all.find((t) => t.exposed_name === exposedName);
        const denied = Boolean(exists);

        /*
         * Why it was refused, told apart for the caller's benefit.
         *
         * A write tool withheld from a read-scoped OAuth token is a DIFFERENT
         * problem from one the caller's role forbids, and the fixes differ: the
         * first is solved by re-authorizing for a wider scope, the second needs
         * an admin. Reported separately because the generic answer here used to
         * render as "Not permitted: not permitted.", which told a caller
         * nothing at all.
         *
         * The scope case is detected here rather than before the lookup on
         * purpose: a tool outside the caller's scope is already HIDDEN from
         * tools/list, which is what the stand-out requirement asks for, so the
         * call arrives looking like an unknown tool and only this branch can
         * tell the two apart.
         */
        const scopeWithheld =
          Boolean(exists) &&
          principal.authMethod === 'oauth' &&
          isWriteTool(exposedName, exists?.annotations as ToolHints | null) &&
          !scopeSatisfies(principal.oauthScope ?? '', SCOPE_WRITE);

        await finish(denied ? 'denied' : 'error', {
          serverId: exists?.server_id ?? null,
          slug: exists?.slug ?? null,
          tool: exists?.original_name ?? exposedName,
          errorClass: scopeWithheld
            ? 'INSUFFICIENT_SCOPE'
            : denied
              ? 'POLICY_DENIED'
              : 'UNKNOWN_TOOL',
        });

        if (scopeWithheld) {
          return {
            content: [
              {
                type: 'text',
                text:
                  `Not permitted: "${exposedName}" changes data, and this authorization granted ` +
                  `only ${principal.oauthScope || 'no scopes'}. Re-authorize requesting ` +
                  `${SCOPE_WRITE} to use it.`,
              },
            ],
            isError: true,
          };
        }

        if (denied && exists) {
          const reason = policy.evaluate(principal.role, {
            exposedName,
            serverId: exists.server_id,
          }).reason;
          return {
            content: [
              {
                type: 'text',
                text: reason
                  ? `Not permitted: ${reason}.`
                  : `Not permitted: your role (${principal.role}) may not use "${exposedName}".`,
              },
            ],
            isError: true,
          };
        }
        return {
          content: [
            {
              type: 'text',
              text:
                `Unknown tool "${exposedName}". Call tools/list to see the current set; ` +
                `it may have changed if a server was disabled or removed.`,
            },
          ],
          isError: true,
        };
      }

      /*
       * The write scope, which is the half of OAuth that is easy to forget.
       *
       * An OAuth token carries only what the user approved on the consent
       * screen, and that screen says plainly that `mcp:write` means "call tools
       * that CHANGE data". If a token granted only `mcp:read` could still call a
       * write tool, the consent screen would be making a promise the code does
       * not keep, which is worse than having no scopes at all: the user believes
       * they granted less than they did.
       *
       * Checked HERE, in the one shared executor, so it covers tools/call and
       * gateway__call_tool alike. It applies ONLY to OAuth callers: an API key
       * and a dashboard session carry the user's whole role by construction and
       * have no narrower grant to respect.
       *
       * This is a SECOND gate, not a replacement for the role policy below. A
       * member with a write-scoped token is still refused by policy; the scope
       * can only narrow what the role already allows, never widen it.
       */
      if (principal.authMethod === 'oauth') {
        const needsWrite = isWriteTool(exposedName, entry.annotations as ToolHints | null);
        if (needsWrite && !scopeSatisfies(principal.oauthScope ?? '', SCOPE_WRITE)) {
          await finish('denied', {
            serverId: entry.server_id,
            slug: entry.slug,
            tool: entry.original_name,
            errorClass: 'INSUFFICIENT_SCOPE',
          });
          return {
            content: [
              {
                type: 'text',
                text:
                  `Not permitted: "${exposedName}" changes data and this authorization only ` +
                  `granted ${principal.oauthScope || 'no scopes'}. Re-authorize requesting ` +
                  `${SCOPE_WRITE} to use it.`,
              },
            ],
            isError: true,
          };
        }
      }

      const row = await db.findUpstream(entry.server_id);
      if (!row || !row.enabled) {
        await finish('denied', {
          serverId: entry.server_id,
          slug: entry.slug,
          tool: entry.original_name,
          errorClass: 'SERVER_DISABLED',
        });
        return {
          content: [
            {
              type: 'text',
              text:
                `The server providing "${exposedName}" is disabled, so the tool is no longer ` +
                `available. Call tools/list to refresh.`,
            },
          ],
          isError: true,
        };
      }

      try {
        const result = await upstreams.callTool(row, entry.original_name, args);
        await finish('success', {
          serverId: row.id,
          slug: row.slug,
          tool: entry.original_name,
        });
        // The upstream's result is returned as-is: content blocks, structured
        // content and isError all pass straight through. Rewriting it here
        // would hide information the caller asked for.
        return result as CallToolResult;
      } catch (err) {
        const { reason, errorClass } = describeUpstreamError(err);
        await finish(errorClass === 'TIMEOUT' ? 'timeout' : 'error', {
          serverId: row.id,
          slug: row.slug,
          tool: entry.original_name,
          errorClass,
        });
        log.warn('upstream call failed', { slug: row.slug, tool: entry.original_name, reason });

        // An upstream failure is a TOOL error, not a protocol error. The spec
        // is clear on this split, and it matters: an isError result lets the
        // model read the message and adapt, where a protocol error usually
        // aborts the whole turn.
        return {
          content: [
            {
              type: 'text',
              text:
                `The "${row.slug}" server could not complete ${entry.original_name}: ${reason}. ` +
                `Other servers are unaffected.`,
            },
          ],
          isError: true,
        };
      }
    }

    /*
     * The meta-tools, when progressive disclosure is on.
     *
     * search and describe read only what visibleTools already returned for this
     * role, so a tool a caller may not use is not discoverable either. call_tool
     * delegates to the shared executor, so it is a way to FIND a tool and not a
     * way around the rules.
     */
    async function handleMetaTool(
      name: string,
      rawArgs: Record<string, unknown>,
      execute: (n: string, a: Record<string, unknown>) => Promise<CallToolResult>,
    ): Promise<CallToolResult> {
      if (!principal) {
        return { content: [{ type: 'text', text: 'not authenticated' }], isError: true };
      }
      const visible = await visibleTools(principal);

      if (name === SEARCH_TOOLS) {
        const parsed = searchArgs.safeParse(rawArgs);
        if (!parsed.success) {
          return {
            content: [{ type: 'text', text: `Invalid arguments: ${parsed.error.message}` }],
            isError: true,
          };
        }
        const hits = searchTools(visible, parsed.data.query, {
          server: parsed.data.server,
          limit: parsed.data.limit,
        });
        return {
          content: [{ type: 'text', text: renderSearchResults(hits, parsed.data.query, visible.length) }],
        };
      }

      if (name === DESCRIBE_TOOL) {
        const parsed = describeArgs.safeParse(rawArgs);
        if (!parsed.success) {
          return {
            content: [{ type: 'text', text: `Invalid arguments: ${parsed.error.message}` }],
            isError: true,
          };
        }
        const row = visible.find((t) => t.exposed_name === parsed.data.name);
        if (!row) {
          // Same answer for "does not exist" and "not yours", so this cannot be
          // used to enumerate tools the caller may not have.
          return {
            content: [
              {
                type: 'text',
                text:
                  `No tool named "${parsed.data.name}" is available to you. Use ${SEARCH_TOOLS} ` +
                  `to find the exact name.`,
              },
            ],
            isError: true,
          };
        }
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  name: row.exposed_name,
                  server: row.exposed_name.split('__')[0],
                  ...(row.title ? { title: row.title } : {}),
                  ...(row.description ? { description: row.description } : {}),
                  inputSchema: row.input_schema,
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      // CALL_TOOL
      const parsed = callArgs.safeParse(rawArgs);
      if (!parsed.success) {
        return {
          content: [{ type: 'text', text: `Invalid arguments: ${parsed.error.message}` }],
          isError: true,
        };
      }
      if (META_TOOL_NAMES.has(parsed.data.name)) {
        // Refused rather than recursed. gateway__call_tool calling itself is an
        // unbounded loop, and calling search through it is pointless.
        return {
          content: [
            {
              type: 'text',
              text: `${CALL_TOOL} cannot call the gateway's own meta-tools. Call them directly.`,
            },
          ],
          isError: true,
        };
      }
      return execute(parsed.data.name, parsed.data.arguments);
    }

    /*
     * tools/call: meta-tools first, then the shared executor.
     *
     * The meta-tools are checked here rather than inside the executor because
     * they are not in the catalogue: a catalogue lookup for them would correctly
     * fail as UNKNOWN_TOOL.
     */
    server.setRequestHandler('tools/call', async (request): Promise<CallToolResult> => {
      const params = (request as { params?: { name?: string; arguments?: Record<string, unknown> } })
        .params;
      const exposedName = params?.name ?? '';
      const args = params?.arguments ?? {};

      if (META_TOOL_NAMES.has(exposedName)) {
        return handleMetaTool(exposedName, args, executeToolCall);
      }
      return executeToolCall(exposedName, args);

    });

    return server;
  });

  return {
    handler,
    notifyToolsChanged: () => {
      // Reaches 2026-07-28 clients holding a subscriptions/listen stream.
      // Clients on the stateless legacy path get no push, which is why a call
      // to a disabled tool is still rejected with a clear message above.
      handler.notify.toolsChanged();
      log.debug('notified clients: tools/list_changed');
    },
  };
}
