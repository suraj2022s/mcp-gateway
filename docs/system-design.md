# System design and tradeoffs

## 1. What this is

A WooCommerce store on Kubernetes, an MCP server written here that exposes that
store's products and orders as tools, a gateway that aggregates every registered
MCP server behind one authenticated endpoint, and a React dashboard whose chat
agent uses those tools through that same endpoint. A team member pastes one URL
and one API key into Claude Code or Cursor and gets every tool from every
enabled server with their own role applied, while the upstream servers' own
credentials stay on the server side and are never readable through the API. Two
Helm charts install the whole thing: the store chart once per store, the
platform chart once per team, and local and production differ only in values.
`scripts/verify-e2e.sh` asserts 29 items against a live k3d cluster and all of
them pass; 183 unit tests cover the parts that fail quietly rather than loudly.
This document is the reasoning behind that: what was chosen, what was rejected,
and what each choice costs.

Companion documents: [production and VPS](production.md) for the deployment
story, [STATUS.md](../STATUS.md) for what is verified against what is not.

---

## 2. Components, and what is public

```
  ════════════════════════════ PUBLIC ═════════════════════════════════
   a browser · Claude Code · Cursor · MCP Inspector · curl
                │                                     │
  shop.<domain> │ /                     app.<domain>  │ /  /api  /mcp
                ▼                                     ▼
  ┌───────────────────────────────────────────────────────────────────┐
  │ Traefik — the only component with a publicly reachable address.   │
  │ Bundled with k3d locally and with k3s on the VPS, which is why    │
  │ one set of plain Ingress manifests serves both environments.      │
  └────────┬─────────────────────┬─────────────────────────┬──────────┘
           │ shop host  /        │ app host  /             │ /api  /mcp
  ═════════╪═════════════════════╪═════════════════════════╪═══════════
           │  PUBLIC above this line. INTERNAL-ONLY below it:
           │  every Service is ClusterIP, nothing has an Ingress
           │  or a NodePort, and both namespaces are default-deny.
           │                     │                         │
           ▼                     ▼                         ▼
  ┌──────────────────┐  ┌───────────────────┐  ┌──────────────────────┐
  │ WordPress        │  │ dashboard         │  │ gateway              │
  │ + WooCommerce    │  │ nginx + static    │  │ Node 22 / TypeScript │
  │   11.2.1         │  │ React build       │  │ POST /mcp    /api/*  │
  │ ns store-a       │  │                   │  │ ns urumi             │
  └───┬──────────────┘  └───────────────────┘  └───────────┬──────────┘
      │ 3306                                               │
      ▼                                                    │
  ┌─────────────┐                                          │
  │ MariaDB PVC │                                          │
  └─────────────┘                                          │
                                                           │
       ┌────────────────┬────────────────┬─────────────────┤
       │ MCP            │ MCP            │ MCP             │ 5432
       ▼                ▼                ▼                 ▼
 ┌─────────────┐ ┌───────────────┐ ┌─────────────┐ ┌─────────────────┐
 │ woo-mcp     │ │ fx-mcp        │ │ everything-a│ │ Postgres  PVC   │
 │ ns store-a  │ │ needs a static│ │ everything-b│ │ users, keys,    │
 │ 5 tools     │ │ bearer token  │ │ 2025-era    │ │ tool catalog,   │
 │             │ │               │ │             │ │ policy, audit   │
 └─────────────┘ └───────────────┘ └─────────────┘ └─────────────────┘

  woo-mcp reaches WordPress over WooCommerce REST v3, using HTTP Basic with
  a WordPress Application Password. The gateway also opens an MCP connection
  to its OWN /mcp over 127.0.0.1 — that is the chat agent, carrying the
  logged-in user's session cookie — plus public HTTPS :443 to the model
  provider, with the private ranges excluded by its NetworkPolicy.
```

Two things the diagram cannot show.

`kubectl port-forward` and `kubectl exec` bypass NetworkPolicy entirely, because
they travel from the API server to the kubelet rather than across the pod
network. `verify-e2e.sh` reaches the gateway that way. So the internal-only
claim is about the pod network and the ingress, not about anyone holding cluster
credentials. `scripts/netpol-proof.sh` demonstrates the restriction in three
steps and then states plainly what it does not stop.

The reference `everything` servers fetch their package with `npx` at container
start, so their pod needs egress on first boot. They are granted port 443 only,
hold no Secret, and their environment-dumping and URL-fetching tools are denied
by policy.

---

## 3. Component responsibilities

**Traefik.** The only public surface. Two hosts: the store host serves
WordPress; the platform host serves the dashboard at `/`, the dashboard's REST
API at `/api`, and the aggregated MCP endpoint at `/mcp`. One host for all three
is what lets a team member paste a single URL into a client. It is a plain
`Ingress` with no Traefik CRDs, so the same manifest works on k3d and on k3s.

**WordPress and WooCommerce.** The store. One image carrying WordPress, WP-CLI
and a pinned WooCommerce 11.2.1 archive, so bootstrap needs no egress and the
same bytes run everywhere. An idempotent bootstrap Job installs WooCommerce,
turns off Coming Soon mode, enables Cash on Delivery with a flat rate, sets the
store timezone to Asia/Kolkata, creates a dedicated `mcp-bot` shop manager, and
proves that account's REST credential works before it exits.

**MariaDB.** WordPress's database, with a PVC kept across `helm uninstall` by
`helm.sh/resource-policy: keep`. A Deployment with `strategy: Recreate`, not a
StatefulSet (§9).

**woo-mcp.** The WooCommerce MCP server, written here. Five tools over
Streamable HTTP: list and create products, list and get orders, update an order
status. It talks to the store over WooCommerce REST v3 using HTTP Basic with a
WordPress Application Password. It computes "today" in the store's timezone,
masks customer email and phone for non-admin callers, rejects a no-op status
change, and writes an attributing order note into WooCommerce when an agent
changes a status. Liveness is process-only so a slow store cannot restart-loop
the pod; readiness authenticates against WooCommerce so a pod that cannot serve
leaves its Service.

**fx-mcp.** A small currency server, also written here, and the second upstream.
It exists for two structural reasons rather than as filler. It requires a static
bearer token, which exercises the gateway's encrypted-credential path end to
end; and "today's revenue in EUR" is a natural prompt needing two different
upstreams, which the brief asks for. It falls back to a built-in rate table when
the live API is unreachable and says so in the result instead of presenting a
stale rate as live.

**everything-a and everything-b.** The official MCP reference server, registered
twice under two slugs. They are the proof that identical upstream tool names
coexist: both publish `echo`, and the gateway exposes `everything-a__echo` and
`everything-b__echo`. They also speak only the 2025 protocol, which is how the
dual-era path gets exercised on every run.

**gateway.** Three faces on one port. `POST /mcp` is the downstream MCP endpoint
for external clients and for the chat agent. `/api/*` is the dashboard's REST
API: sign-in, server registration, keys, members, policies, audit. `/healthz`
and `/readyz` are the probes. Inside it: one MCP client per enabled upstream, a
health loop, a catalog refresher, the policy engine, the audit writer, a per-key
rate limiter and the chat loop.

**Postgres.** The gateway's only state: users, API key hashes, registered
upstreams, the aggregated tool catalog, per-role tool policies, sessions and the
audit log. The schema is applied idempotently at boot from one SQL file.

**dashboard.** A React build served as static files by nginx. Seven views:
servers with live status and the tools each exposes, chat, API keys, audit log,
team and per-role permissions. It polls servers every ten seconds while mounted,
so killing an upstream pod shows on screen without anyone touching the keyboard.
Admin controls are hidden from members, and the code says plainly that this is
cosmetic: the gateway returns 403 regardless, which is where enforcement lives.

**chat agent.** A backend loop that connects to the gateway's own `/mcp` as an
MCP client, carrying the requesting user's session cookie. It therefore gets the
same authentication, the same policy filtering and the same audit rows as Claude
Code would, which is the point: there is no second permission path to keep in
sync. The model key never leaves the cluster because the loop runs server-side.

---

## 4. Tool aggregation and routing

### The exposed name

```
<slug>__<tool>          woo__list_orders
                        everything-a__echo
```

`slug` is admin-assigned at registration, unique, immutable, and must match
`^[a-z][a-z0-9-]{1,19}$`. The combined name must match `^[a-zA-Z0-9_-]{1,50}$`.

**Why `__`, and why slugs forbid underscores.** A dot would be the obvious
separator and MCP permits it, but Anthropic's tool names must match
`^[a-zA-Z0-9_-]{1,128}$` and OpenAI's `^[a-zA-Z0-9_-]{1,64}$`, and both reject
dots. A dotted name would break this project's own chat agent. A single hyphen is
ambiguous, because slugs and upstream tool names both contain hyphens, so
`my-store-list-orders` cannot be split reliably. `__` is unambiguous here only
because the slug grammar forbids underscores, which makes the **first** `__` in
any exposed name the separator by construction. That constraint is what makes
the scheme sound, so it is enforced at registration with a readable error rather
than merely documented. Six slugs are reserved (`gateway`, `gw`, `mcp`, `admin`,
`system`, `urumi`) so an upstream cannot shadow the gateway's own namespace.

**Why always prefix.** Prefixing only when a name collides is tempting and
wrong. It means names **change** when a second server is added: `list_orders`
becomes `woo__list_orders` the moment a second server publishes `list_orders`,
and every client that had learned the old name breaks. Always prefixing costs a
few characters of budget and keeps every name stable for the life of the slug.

**Why never `serverInfo.name`.** The spec says plainly that the name in
`serverInfo` is not guaranteed unique and SHOULD NOT be relied on for
disambiguation. It is also upstream-controlled: a server could change it at
will, or pick one that collides with another upstream on purpose. The slug is
ours, so an upstream cannot influence its own namespace.

**Why 50 characters.** Not because of the MCP spec, which allows 128, and not
because of OpenAI's 64. Because clients add their own prefixes on top. Claude
Code re-exposes an MCP tool as `mcp__<server>__<tool>`, and Cursor checks server
name plus tool name against a 60-character budget and silently truncates past
it. A name the client mangles looks like a broken gateway, so the binding limit
is the client's, not ours. `services/gateway/test/naming.test.ts` asserts every
generated name against that envelope, including the longest legal slug paired
with a tool name that must be truncated.

**The hash fallback.** Characters outside the safe class become `_`. If the
result would overflow 50 characters, **or** if sanitisation changed the name at
all, the name is truncated and 8 hex characters of
`sha256(JSON.stringify([slug, originalName]))` are appended. The second trigger
matters: `get.sum` and `get-sum` both sanitise toward `get_sum`, so two
different tools on the same server could otherwise collapse onto one exposed
name. Hashing the **structured tuple** rather than a concatenated string is
deliberate: `["woo", "a-b"]` and `["woo-a", "b"]` concatenate identically but
serialise differently, so a concatenation can collide where the tuple cannot.
The digest is deterministic, so the name survives restarts and is identical on
every replica.

### Routing

Dispatch is an **exact-match lookup**, never a parse. On a `tools/call` the
gateway reads the catalog, filters it by the caller's role, and looks for the row
whose `exposed_name` equals the requested name. `parseForDisplay()` exists and
splits on the first separator, but it is used only for human-facing display, and
the function's own comment says so.

The reason is access control, not tidiness. If routing parsed `slug__tool` and
dispatched to whatever server owned that slug, the parse would be a place a
caller could aim a call at a server they are not allowed to use — the parse
would decide the destination before the policy check had any say. With a lookup,
a name that is not in the caller's filtered catalog simply does not resolve.

Two consequences fall out of that:

- The lookup runs against the caller's **own** visible set, so an unknown tool
  and a forbidden tool are indistinguishable in the response. The gateway then
  does a second, wider read purely to label the audit row `POLICY_DENIED`
  rather than `UNKNOWN_TOOL`. The distinction is recorded; it is not disclosed.
- Arguments are parsed once and re-issued through the SDK client under the
  original tool name. The client's raw body is never forwarded. That avoids a
  parser differential, where a gateway authorises one view of the arguments and
  the backend executes another — ToolHive shipped exactly that as
  GHSA-hxx3-f8cg-r974, where duplicate keys of differing case passed policy and
  then ran a denied tool.

The lookup today is a linear scan over the catalog rows read from Postgres for
that request. At 33 tools that is not worth a hash map, and the property that
matters is that it is a lookup of a known key rather than a parse. If the
catalog grew by an order of magnitude the scan would become a map built on
catalog refresh; nothing about the design changes.

### Policy, applied twice

The same decision is applied to `tools/list` and to `tools/call`. A tool hidden
from a caller is also rejected for that caller. Filtering discovery alone is not
access control: Obot's GHSA-vw82-7fv8-r6gp was precisely that, where an
authenticated user who knew an id could use a server the UI had hidden from
them. `verify-e2e.sh` asserts the call-time half directly — a member is refused a
write tool on the call, not merely absent from their list.

Rules live in `tool_policies` and may target a whole server or a single exposed
tool. Absence of a rule means allowed, so a fresh install exposes the full
catalog and an admin subtracts from it. Precedence is most-specific-first and
deny wins: tool deny, tool allow, server deny, server allow, default allow. On
first boot, and only if no rules exist yet, the gateway seeds a `deny` rule
against the `member` role for every tool in the catalog whose name matches one of
four known write operations. That matches Urumi's own published advice for
WooCommerce agents: start read-only. An admin can delete those rules.

### Definition pinning

Each catalog row stores `definition_sha256`, a hash over the tool's name, title,
description and schemas with object keys sorted, so a harmless reordering is not
reported as a change. If an upstream later rewrites a description, the hash
changes, `changed_pending` is set, and the tool is withheld from every caller
until an admin approves the new definition in the dashboard. That is the defence
against a server earning trust and then rewriting its descriptions to steer the
model. Upstream title and description text is also stripped of ANSI escapes and
C0 control characters before it is stored, because a description returned by
`tools/list` reaches the model before any tool is ever called, so per-call
approval never sees it.

---

## 5. Failure handling

### The catalog is the answer to "an upstream is down"

`tools/list` is **always** served from the `tool_catalog` table in Postgres. It
never fans out to upstreams. That is what makes "one slow or dead server must
not break tool listing for the others" true by construction rather than by hope.
A background loop refreshes the catalog, and both that refresh and the health
sweep use `Promise.allSettled` across all servers, so one upstream that hangs
for its full timeout cannot stall or reject the others.

The cost, stated plainly: the list can be up to one refresh interval stale
(`CATALOG_INTERVAL_MS`, 5 minutes by default), so a tool an upstream added a
moment ago is not visible instantly, and a tool that is in the catalog can still
fail at call time. The second half is handled by
returning a readable error rather than by pretending the list is authoritative.

### Timeouts

Every outbound call has a deadline. These are the defaults in
`services/gateway/src/config.ts`; each is an environment variable.

| Operation | Timeout | Why this value |
|---|---|---|
| connect / `server/discover` | 3 s | A connect is one in-cluster round trip. If it has not happened in 3 s the server is not answering, and a slow connect blocks the health sweep. |
| `tools/list` | 5 s | Only the refresher waits on this, never a caller. |
| `tools/call` | 30 s, overridable per server (`call_timeout_ms`) | A WooCommerce write can legitimately take seconds. Per-server, because one slow store should not force a long default on everyone. |
| health probe | 10 s | Longer than a healthy probe needs, short enough that a sweep of four servers cannot overrun the interval. |
| health interval | 30 s | Fast enough that the dashboard, which polls every 10 s, shows a dead pod within one demo breath; slow enough not to be traffic in itself. |

Each upstream `fetch` combines its own `AbortSignal.timeout` with the caller's
signal through `AbortSignal.any`, so the deadline holds even if the SDK's own
timeout does not fire. The `/mcp` endpoint caps request bodies at 4 MB and the
REST API at 1 MB. Per-key rate limiting defaults to 120 requests a minute.

### Three-strike health, with the probe chosen by protocol era

A probe failure does not change a server's public status. `consecutive_failures`
is incremented and the status is left where it was until it reaches
`UNHEALTHY_THRESHOLD` (3), at which point the server becomes `unreachable` with
a human-readable reason. Three strikes exist so a single blip does not flap the
dashboard or storm clients with `list_changed` notifications. The cost is
detection latency: a server that dies is reported unreachable after about 90
seconds, not immediately. Calls to it fail sooner than that, and the error says
why.

The probe method depends on the negotiated era:

- **modern (2026-07-28):** `server/discover`. `ping` was **removed** in that
  revision, so probing a modern upstream with `ping` would mark a healthy server
  dead. `server/discover` is mandatory there, which makes it the right probe.
- **legacy (2025-era):** `ping`, which is what that revision has.

The era is detected once at connect — a connected client exposes a discover
result only when the upstream speaks the modern revision — and cached in
`upstream_servers.protocol_era` with a timestamp, so restarts and extra replicas
skip the negotiation round trip. The timestamp is there because a stale `legacy`
verdict succeeds silently and would hide an upstream that had since been
upgraded.

Status reasons are derived from what was actually thrown rather than from
message text: `ECONNREFUSED` becomes "connection refused", `ENOTFOUND` becomes
"DNS name not found", a timeout becomes "no response before the timeout". Errors
are classified by `code`, `status` and `cause?.code` and never by `instanceof`,
because in a process that imports both the MCP client and server packages an
error built by one fails `instanceof` against the class imported from the other.
One class is specific to this situation: an auto-negotiating client reports
`ERA_NEGOTIATION_FAILED` for a dead upstream and the real cause hides one level
down in `cause`, so that case is unwrapped explicitly.

On recovery the server returns to `connected`, its catalog is refreshed, and
clients are notified. A call that fails with a closed connection, a reset, a 400
or a 404 drops the cached client so the next call reconnects; real servers are
inconsistent here, and the reference server answers 400 "No valid session ID
provided" after a restart where the spec calls for 404, so both are treated as
reconnect.

### Readiness deliberately ignores upstream health

`/healthz` reports on the process and nothing else. `/readyz` pings Postgres and
nothing else.

This is the most important operational decision in the gateway. If `/readyz`
went unhealthy when an upstream died, Kubernetes would pull the gateway pod out
of its Service, and one dead upstream would take down tool calls to **every**
other server — the exact opposite of the required behaviour. A real proxy,
`TBXark/mcp-proxy`, does return 503 when a downstream is degraded; we do not.
Postgres is treated differently because it is a hard dependency: without it
there is no catalog, no keys and no audit, so a pod that cannot reach it should
leave the Service.

The cost: `/readyz` tells an operator nothing about whether tool calls will
actually work. Upstream state lives in `/api/servers`, the dashboard and the
structured logs instead. That is a less useful one-line health check in exchange
for a correct blast radius.

### What a caller actually sees when an upstream is dead

An `isError` tool result with readable text, not a protocol error:

```
The "fx" server could not complete convert_currency: connection refused.
Other servers are unaffected.
```

The spec splits tool failures from protocol errors, and the split matters here. A
protocol error usually aborts the model's whole turn. An `isError` result is
handed to the model as content, so it can read the message and adapt — try
another tool, tell the user which server is down, or answer with what it already
has. The same shape is used for a disabled server ("call tools/list to
refresh"), for a policy denial ("Not permitted: …") and for an unknown name.
Every one of those writes an audit row with an outcome of `success`, `error`,
`timeout` or `denied` plus an error class, so the dashboard can show a real error
rate rather than a count of successes.

Upstream results otherwise pass through untouched: content blocks, structured
content and the upstream's own `isError` all go straight back. Rewriting them
would hide information the caller asked for.

### Verified, not asserted

Two `verify-e2e.sh` checks cover this section directly: deleting one upstream pod
leaves a tool call to a different server succeeding, and disabling a server both
removes its tools from the aggregated list and refuses calls to them.

---

## 6. Data model

Seven tables in Postgres, created idempotently at boot from
`services/gateway/src/db/schema.sql`. No ORM; the SQL is the clearest statement
of what the gateway does to its data, which matters for a walkthrough.

| Table | What it holds, and why |
|---|---|
| `users` | Email, role (`admin` or `member`), and a scrypt password hash. Passwords are low-entropy, so a deliberately expensive hash is right here; the stored string carries its own parameters, so they can be raised later without invalidating existing hashes. |
| `api_keys` | One row per key: a clear `prefix` for an indexed lookup, plus `key_hash`. The secret itself is never stored, so a key is shown exactly once. `revoked_at` is a timestamp rather than a delete, so a revoked key stays attributable in the audit log. |
| `sessions` | Dashboard sessions. An opaque token, stored hashed, delivered as an HttpOnly cookie. |
| `upstream_servers` | The registered servers: `slug`, URL, enabled flag, the AES-256-GCM credential ciphertext and its header name, the cached `protocol_era` with its timestamp, live status with a reason and `consecutive_failures`, and a per-server call timeout. |
| `tool_catalog` | The aggregated catalog, keyed by (`server_id`, `original_name`) with a unique index on `exposed_name`. Holds the raw JSON Schema as `jsonb`, `definition_sha256`, `approved` and `changed_pending`. This table is what `tools/list` is served from. |
| `tool_policies` | Per-role allow/deny rules targeting either a whole server or one exposed tool. Absence of a rule means allowed. |
| `audit_log` | Every tool call, whoever made it: user, key, `actor` (`mcp` or `chat`), server slug, tool, start time, duration, outcome, error class and `arg_digest`. Indexed by time and by user. |

**`audit_log` stores an argument digest, not the arguments.** `arg_digest` is the
first 16 hex characters of `sha256(JSON.stringify(arguments))`. Tool arguments
routinely contain customer names, emails, addresses and order contents. An audit
log that recorded them verbatim would quietly become a second, longer-lived copy
of customer personal data, sitting in a table an admin can page through in a
browser — a liability dressed up as a control. The digest keeps what an
investigation actually needs: whether two calls were made with identical
arguments, and whether a call's arguments changed between attempts. It cannot
answer "which customer was this", which is the point. A 16-hex digest is a
correlation aid, not cryptographic evidence. `verify-e2e.sh` asserts that no raw
argument text appears in the table.

`actor` separates an external MCP client from the dashboard chat agent. Both
resolve to the same user, which is what makes the agent's calls attributable
without a second code path.

---

## 7. Protocol posture

### Both revisions, one endpoint

MCP revision **2026-07-28** is current, and it is a different protocol from its
predecessor: no `initialize` handshake and no `Mcp-Session-Id`, `server/discover`
mandatory, `ping` removed, `list_changed` delivered over a `POST
subscriptions/listen` stream rather than the old GET stream, and `tools/list`
results required to carry `ttlMs` and `cacheScope`. The previous revision,
**2025-11-25**, is still what MCP Inspector uses by default and may be all some
clients speak.

Going 2026-only locks out Inspector; following a 2025 tutorial yields a gateway
that current Claude Code negotiates down. So the gateway and both of our own MCP
servers serve **both** eras from one endpoint, on the official TypeScript SDK v2
(`@modelcontextprotocol/server` and `/client` 2.3.1) with `createMcpHandler`'s
default `legacy: 'stateless'` posture. On the upstream side clients are
constructed with `versionNegotiation: { mode: 'auto' }`, which is required: in
SDK v2 a client you build yourself speaks only the 2025 handshake unless you ask
for negotiation, so without that flag the gateway would silently never use the
current revision with any upstream.

Verified live on the cluster: `woo` and `fx` negotiated modern, the two reference
servers legacy, from the same code.

The gateway's downstream endpoint is built on the **low-level `Server`**, not
`McpServer`. `McpServer` wants a zod schema per tool, and this is a proxy: our
tools' schemas are whatever the upstreams published, as raw JSON Schema.
Round-tripping those through zod would lose keywords we do not model. The only
normalisation applied is adding `type: "object"` where an upstream omitted it,
because clients that validate reject a tool whose schema has no type.

`tools/list` returns `cacheScope: 'private'` and `ttlMs: 0`. Private because the
list varies by the caller's role, and marking it public would let a shared cache
serve one member's tool list to another. Zero because any positive TTL would
keep a disabled server's tools alive in a client that honours it.

### Statelessness: what it buys

`createMcpHandler` builds a fresh `Server` per HTTP request and keeps nothing
between requests. Any replica can serve any request. No session store, no sticky
routing, no affinity configuration in the Ingress, and `gateway.replicas: 2` in
the production values is a value change rather than an architecture change. A
fresh instance per request also avoids the cross-caller response leak that
CVE-2026-25536 describes, which came from sharing one server object between
callers.

### What it costs

**Legacy clients get no `list_changed` push.** On the stateless legacy path there
is no stream to push a notification down. A client that learned the tool list
before an admin disabled a server keeps that list and keeps offering those tools
to its model. That is why rejecting a disabled tool **at call time** is
load-bearing rather than belt-and-braces: it is the only mechanism those clients
have. The rejection message says what happened and tells the client to re-list.
`verify-e2e.sh` asserts both halves — the tool disappears from the list, and a
call to it is refused.

**The event bus is in-process.** `handler.notify.toolsChanged()` reaches the
`subscriptions/listen` streams held by *this* process. With more than one
replica, only the replica holding a given listen stream notifies it: a catalog
change detected by replica A does not reach a modern client streaming from
replica B until that client re-lists. Postgres `LISTEN/NOTIFY` is the intended
fix, since the database is already a hard dependency and so adds no component,
and it is **not implemented**. At one replica, which is the local and demo
configuration, the gap does not appear; at the two replicas the production values
set, it does.

---

## 8. What changes for production

The ingress hosts, TLS on, replica counts, resource sizes, the log level, the
image registry and pull policy, the Host-header allowlist, and cookie security.
Nothing structural: no template is conditional on the environment beyond those
values, which is what makes "the same charts deploy to a VPS" checkable rather
than asserted. k3s bundles the same Traefik that k3d does, which is why one set
of plain `Ingress` manifests serves both. Both charts render cleanly against the
production values; nothing in that path has been run on an actual VPS yet.

Every differing key, the k3s install, cert-manager and its three traps, images,
upgrade and rollback, backups and sizing are in
[docs/production.md](production.md).

---

## 8b. Store provisioning

Optional, off unless `stores.enabled=true`. The architecture is three decisions.

### Helm, run from the gateway pod

The brief allows "Helm or the Kubernetes API". Helm wins for one reason that
outweighs the rest: it is **the same chart that installs the first store**.
Provisioning runs `charts/store`, shipped inside the gateway image, so a new
store gets the same probes, resource limits, NetworkPolicies, persistent volumes
and idempotent WordPress bootstrap, with no second definition of what a store is
to drift from the first.

Building the manifests against the Kubernetes API instead would have meant
maintaining those templates twice, in two languages, and the second copy would be
wrong within a week.

The cost is a helm binary in the image, pinned to the same version used locally
and checksum-verified at build time, and a ServiceAccount that can create
namespaces. Helm 3 has no in-cluster component, so it acts purely with this pod's
permissions: the ClusterRole is the entire security boundary, and it is scoped to
the resource types the chart renders rather than granted broadly. Section 5b of
the threat model states the blast radius.

The CLI rather than a library, because Helm's supported embedding route is its Go
SDK and there is no equivalent for Node. The usual objection to shelling out,
N+1 subprocesses to read release metadata, does not apply: state is read from
Postgres, never from Helm.

### The database is the intent, the cluster is the truth

A `stores` row records what the platform believes; the cluster records what
exists. They disagree whenever a process dies mid-operation, and `reconcile()` on
boot is what resolves it rather than trusting the row.

That is also why the provisioning deadline is a **timestamp**, not a timer. A
timer dies with the process that set it. `started_at` survives, so a restart can
compare it to the clock and decide whether the attempt is resumable or stale.

Every operation is idempotent because it may run twice: `helm upgrade --install`
converges whether or not a previous attempt got partway, and teardown treats
"already gone" as success at every step.

### Serialised per store, parallel across stores

Helm takes no lock on a release. Two operations on the same release can interleave
and produce a mixed result, and the fix its maintainers point to is a per-release
lock in the calling application. So there is a keyed lock: one operation per store
slug at a time, different stores concurrently, which is what lets several stores
provision at once as the brief asks.

### Three consequences worth stating

**Per-store secrets are derived, not random.** All twelve values the chart needs
are an HMAC of the platform credential key and the store slug. Random values
break a retry: the second attempt would hand MariaDB a new root password while
its data directory still held the one it was initialised with, and the database
would then reject the application it had just told to use the new one.

**The slug is immutable.** It is the namespace, the Helm release, the Ingress
hostname and the MCP tool prefix at once. Renaming a store would rename every
tool an agent has already learned, so the API refuses a slug that collides with
an existing server and never offers a rename.

**A finalizer is never forced.** Teardown waits for the namespace to terminate
and reports failure if it does not, leaving the store's row visible. Stripping a
finalizer to make a namespace disappear orphans whatever that finalizer was
cleaning up, with nothing left pointing at it.

---

## 9. Tradeoffs

### Why not adopt an existing gateway

Fifteen open-source MCP gateways were evaluated. The three serious candidates
and the specific reason each fails this brief:

| Candidate | Why it is not the base |
|---|---|
| **IBM ContextForge** v1.0.11 | Ships an HTMX admin UI, and a React dashboard is a named deliverable. Audit logging is off by default. It defaults to an older protocol revision (2025-06-18), so the dual-era behaviour would have to be added anyway. Its chart requests about 2.25 GiB before WordPress and MariaDB are deployed, which does not fit the 8 GB local budget alongside the store. |
| **MCPJungle** 0.4.6 | Stores user, client and upstream tokens in **plaintext**. There is no per-call audit log, which is a named requirement, and no Helm chart, which is most of the Kubernetes layer. |
| **agentgateway** v1.6.0 | A good data plane and nothing else: no user, role or API-key database, no audit store, no admin dashboard and no chat agent. Every layer the brief asks for would still have to be written, on top of a Rust proxy to operate. |

### The table

| Decision | Alternative rejected | What it costs us |
|---|---|---|
| Write the gateway (~2.5k lines of TypeScript on the official SDK) | Adopt one of the three above and fork it | Every line is ours to defend and ours to get wrong, with no community hardening behind it. Things a mature product ships are simply absent: OAuth/OIDC, multi-tenancy, a metrics endpoint. The gateway source is a named deliverable and Round 2 is a live internals walkthrough, which is what tips it. |
| WordPress Application Password over HTTP Basic | WooCommerce consumer key/secret with OAuth 1.0a | The store is not stock WordPress: a one-line mu-plugin applies the `wp_is_application_passwords_available` filter so the method works over plain in-cluster HTTP. The credential is bearer-equivalent on the wire, so its safety rests on NetworkPolicy and on TLS terminating at the ingress rather than on a signature. The alternative cannot work at all: `perform_basic_authentication` is gated behind `is_ssl()`, and `check_oauth_signature` builds its base string from `get_home_url()` rather than the request host, so an in-cluster caller signs a different URL from the one the server signs and gets 401 however correct the signer is. |
| WooCommerce REST v3 | WP-CLI through `kubectl exec`, or SQL straight to MariaDB | Every read is an HTTP round trip, there are no bulk operations, and WooCommerce's own `per_page` cap of 100 means pagination in our code. In exchange, reads are HPOS-agnostic by construction and writes fire the same hooks the admin UI does. SQL is not a cheaper option but a broken one: orders live in `wp_wc_orders` under HPOS, so `wp_posts` and `wp post list` find zero orders, and writing `price` meta changes what the editor displays but not what checkout charges. `kubectl exec` would also need `pods/exec` RBAC and text parsing. |
| MariaDB and Postgres as Deployments with `strategy: Recreate` | StatefulSets | No ordinal identity and no automatic per-replica volume, so scaling either database means rewriting the template rather than raising a number. `Recreate` means a short full outage on every upgrade, because the old pod must release the ReadWriteOnce PVC before the new one can start. The alternative is worse here: `volumeClaimTemplates` and `selector` are immutable, so templating them from values makes `helm upgrade` fail permanently — recoverable only with `kubectl delete sts --cascade=orphan` — and at one replica a StatefulSet buys nothing we need. |
| One image with WordPress, WP-CLI and a pinned WooCommerce archive | `wordpress:cli` as a sidecar or init container | We maintain a Dockerfile and a pinned archive, so a WooCommerce upgrade is an image rebuild rather than a plugin update. The alternative does not work as advertised: `wordpress:cli` has WP-CLI but no WordPress core, and it runs as uid 82 against the Apache image's uid 33, so a shared volume has the wrong ownership. Baking the archive in also means bootstrap needs no egress. |
| API keys hashed with HMAC-SHA256 plus a server-side pepper | bcrypt, scrypt or argon2 | No per-key salt and no work factor to raise later; rotating the pepper invalidates every issued key at once. The reasoning is that a key is 32 bytes of CSPRNG output, so there is nothing to brute force and slowness buys no security — while it would be paid on **every** tool call, the hot path of the whole system. What a keyed hash does buy is the thing that matters: a database dump alone yields no working keys, because the pepper lives in a Kubernetes Secret. Passwords, which are low-entropy, get scrypt. |
| SSRF guard as an **allowlist** | The usual private-IP blocklist | An admin cannot register an upstream on a private address outside the configured cluster DNS suffixes without a values change, and because the guard fails closed on DNS failure, a resolver blip looks like an upstream outage. A blocklist is not an option: our own upstreams **are** private cluster addresses, so blanket RFC1918 denial would forbid the product's main use case. The guard runs on every outbound connection rather than only at registration, because a name that was safe when it was saved can be repointed later, and Obot's SSRF advisory fired during background reconciliation for exactly that reason. |
| In-process fixed-window rate limiting | A shared Redis or Postgres bucket | Per replica, not cluster-wide: with N replicas the effective limit is N times the configured one, and a burst straddling a window boundary can briefly reach twice the limit. Stated in STATUS.md rather than papered over. Adding Redis to the core for one counter was judged more operational weight than the inaccuracy costs. |
| k3d, pinned to k3s v1.37.1 | kind, or minikube | Needs a Linux shell, so on Windows it means WSL2 plus a keepalive process, and `k3d image import` has no production equivalent, so the registry path is only exercised by the production values. In exchange the local cluster runs the same k3s version, the same bundled Traefik and the same `local-path` storage class as the VPS target. minikube is disqualified rather than merely second: its default CNI does not enforce NetworkPolicy at all, so every policy in these charts would be accepted and ignored — which is worse than having none, because it looks enforced. |
| Generated secrets in a gitignored values file | The common Helm `lookup` plus `randAlphaNum` pattern | `make bootstrap` is a manual step before the first install, and the file has to be carried to the VPS by hand; lose it and stored upstream credentials can no longer be decrypted. The alternative fails silently, which is worse: `lookup` returns empty under `helm template` and `--dry-run`, so that pattern regenerates every password on those paths — rotating the database password and the WordPress salts, and logging you out mid-demo. |
| `tools/list` served from the Postgres catalog | Fan out to upstreams on each list | The list can be one refresh interval stale, and a tool in the catalog can still fail at call time. That is the price of a dead upstream being unable to delay or break listing for the others. |
| Always prefix tool names | Prefix only on collision | Every name carries `slug` plus two characters it may not need, eating into a 50-character budget, and a single-server install looks more verbose than it has to. Buys name stability: adding a second server never renames an existing tool. |
| Low-level SDK `Server` for the downstream endpoint | `McpServer` with zod schemas | The gateway does not validate tool arguments at all; a malformed argument is the upstream's to reject. In exchange each upstream's raw JSON Schema reaches the client unchanged instead of being round-tripped through a schema library that does not model every keyword. |
| Serve both protocol revisions from one endpoint | 2026-only, or stay on 2025 | Two code paths to reason about and test, and legacy clients get no `list_changed` push, which makes the call-time rejection load-bearing. Buys Claude Code and MCP Inspector both working against one URL with no per-client configuration. |
| Chat agent as an MCP client over loopback | Call the upstream manager directly in-process | An extra HTTP hop and an extra MCP connect per chat turn. Buys the absence of a second permission path: the agent cannot see or call anything the user's own API key could not, and its calls land in `audit_log` with `actor='chat'` because that is the same code that serves Claude Code. |
| Gateway readiness ignores upstream health | Report 503 while a downstream is degraded | `/readyz` says nothing about whether tool calls will work, so an operator has to read `/api/servers` or the dashboard. Buys the required behaviour: one dead upstream cannot pull the gateway out of its Service and break every other server. |

---

## 10. What I would do next

In the order I would actually do it.

1. **Run the production path on a real VPS.** `docs/production.md` is written and
   both charts render against the production values, but nothing in it has been
   executed on a VPS. Until `make verify` passes with
   `TRAEFIK=https://app.<domain>`, "the same charts deploy to production" is
   reasoned rather than observed. This is the largest gap between what is
   claimed and what is proven.
2. **Make the event bus cross-replica.** Replace the in-process
   `handler.notify.toolsChanged()` fan-out with Postgres `LISTEN/NOTIFY`, so a
   catalog change on any replica reaches `subscriptions/listen` streams held by
   all of them. The production values already set two gateway replicas, so this
   is a correctness gap in the configuration we ship, not a future nicety.
3. **Move the rate limiter behind the same channel.** The limiter is per replica
   today, so the effective limit is N times the configured one. A Postgres-backed
   counter keyed on the API key would fix it without adding Redis; a token
   bucket in Redis is the better answer if the call volume ever justifies the
   component.
4. **Back off failed probes.** The health loop probes every upstream every 30
   seconds regardless of how long it has been down, so a server that is gone
   stays a steady stream of connection attempts and log lines. Exponential
   backoff with jitter up to a minute was in the plan and is not in the code.
5. **Build the agent eval harness.** `scripts/evals/` exists and is empty. The
   prompts that matter are already known: orders on either side of IST midnight,
   a revenue question that must chain two upstreams, a write attempt as a member,
   and a prompt-injection order note. Expected tool calls per prompt, run on
   every change, would turn "the agent answered correctly once" into something
   regression-tested.
6. **Store chat tool exchanges server-side.** The agent's history is turns only;
   intermediate tool exchanges stay on the server, so a follow-up cannot
   reference an earlier tool result by name. Sending partial tool exchanges back
   to the browser would be malformed, so the fix is server-side session storage
   rather than a client change.
7. **Metrics.** There is no `/metrics` endpoint. The structured logs already
   carry per-upstream latency and error class, so the work is exposing them; the
   OpenTelemetry MCP semantic conventions are the target so the names are not
   invented here.
8. **The two accepted store-layer exceptions.** Outbound email fails in the
   WordPress pod because there is no sendmail in the container — Mailpit would
   make the mails visible and is a small change. And Apache starts as root to
   bind port 80 before dropping to uid 33; moving it to 8080 would let the pod
   run fully non-root.
9. **Scheduled backups.** `pg_dump` and `mariadb-dump` are documented as manual
   commands. A real deployment needs them as CronJobs with off-host storage,
   because a rollback restores manifests and not data.
10. **Per-store rather than per-server permissions.** Multi-store provisioning is
    now implemented (section 11), but a policy rule still names a tool, so
    "members may read orders in store A but not store B" cannot be expressed. The
    policy table already has a `server_id` column for exactly this, and a store
    maps one-to-one to a server, so the data model is ready and the rule
    evaluation is not.
