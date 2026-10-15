# MCP internals

How a tool call actually travels, what the two protocol revisions change, how
names are kept apart, where every deadline comes from, and what breaks when an
upstream dies.

[system-design.md](system-design.md) covers the architecture and the tradeoffs:
why `__` and not `.`, why the catalog answers `tools/list`, why readiness ignores
upstream health. This document does not repeat those arguments. It is the
mechanics — the call path hop by hop with file and function names, so the code
can be read alongside it — plus the parts that only show up when you run the
thing.

Where a claim is verified, the test or assertion is named. Where something is
absent or unproven, it says so. Section 9 lists the places where this document
corrects another document or a code comment.

---

## 1. One tool call, end to end

The call traced here is an **external MCP client asking for
`woo__list_orders` with `{"period": "today"}`**, using an API key. It is the
single path the brief asks to be explained, and every numbered step names a real
file and function.

### The request on the wire

```http
POST /mcp HTTP/1.1
Host: app.localtest.me:8080
Content-Type: application/json
Accept: application/json, text/event-stream
Authorization: Bearer urumi_<43 chars>
MCP-Protocol-Version: 2026-07-28
Mcp-Method: tools/call
Mcp-Name: woo__list_orders

{"jsonrpc":"2.0","id":1,"method":"tools/call",
 "params":{"name":"woo__list_orders","arguments":{"period":"today"},
   "_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28",
            "io.modelcontextprotocol/clientInfo":{"name":"verify-e2e","version":"1"},
            "io.modelcontextprotocol/clientCapabilities":{}}}}
```

That envelope is taken from `scripts/verify-e2e.sh` (the `META` variable at line
66 and the `mcp()` helper at line 67), which is where the shape is actually
exercised rather than imagined.

### Inbound: ingress to identity

1. **Traefik Ingress**, `charts/platform/templates/ingress.yaml`. One host, three
   destinations, split by path: `/mcp` (Prefix) and `/api` (Prefix) to the
   gateway Service on 8080, `/` to the dashboard Service on 80. A plain
   `Ingress`, no Traefik CRDs, which is what lets the same manifest run on k3d
   locally and k3s in production. This is why a team member pastes **one** URL
   plus their key into Claude Code and gets everything.

2. **Express route**, `services/gateway/src/index.ts`. The chain is written out
   in order and the order is load-bearing:

   ```ts
   app.post('/mcp',
     requireAllowedHostAndOrigin(cfg.allowedHosts),
     express.json({ limit: '4mb' }),
     async (req, res) => { … });
   ```

3. **Host and Origin check**, `requireAllowedHostAndOrigin` in `src/http/auth.ts`. Lowercases
   `Host`, also compares the bare host with the port stripped, and answers `421`
   on a mismatch. An **empty** `ALLOWED_HOSTS` means accept anything, which is
   the local default (`charts/platform/values.yaml`, `gateway.allowedHosts: []`)
   and is only defensible behind an ingress that already pins the host.
   `deploy/values-platform-prod.yaml` pins it. The check exists because the MCP
   spec asks servers to validate `Host`/`Origin` against DNS rebinding from a
   page in the user's browser.

4. **Body parse**, `express.json({ limit: '4mb' })`. The parsed body matters
   later: it is handed to the MCP adapter explicitly rather than re-read from the
   stream.

5. **`authenticateMcpRequest(db, cfg, req, res)`**, `src/http/auth.ts`. Returns a
   principal, or writes the 401 itself and returns `undefined`. Two credential
   types reach the same `GatewayPrincipal`:

   - `bearerFromHeader(req.headers.authorization)` — `/^Bearer\s+(.+)$/i` only.
     There is deliberately no query-parameter fallback, because a key in a URL
     lands in access logs and browser history.
   - a `urumi_session` cookie, read by a six-line `readCookie` rather than a
     dependency.

6. **`principalFromApiKey(db, cfg, presented)`**, same file. Four steps, in this
   order for a reason:

   ```ts
   if (!presented.startsWith(KEY_PREFIX)) return undefined;
   const candidates = await db.findKeysByPrefix(keyLookupPrefix(presented));
   const presentedHash = hashApiKey(presented, cfg.apiKeyPepper);
   for (const row of candidates) {
     if (!hashesEqual(row.key_hash, presentedHash)) continue;
     if (row.revoked_at) { … return undefined; }
   ```

   - **Prefix lookup.** `keyLookupPrefix` takes the first 14 characters
     (`src/auth/keys.ts`, `LOOKUP_PREFIX_LENGTH`), stored in clear as the `prefix`
     column, so verification is one indexed query however many keys exist.
   - **Constant-time compare.** `hashApiKey` is `HMAC-SHA256(pepper, plaintext)`
     hex — not bcrypt, because a key is 32 CSPRNG bytes so slowness buys nothing
     and would be paid on every tool call. `hashesEqual` validates both sides
     against `/^[0-9a-f]{64}$/` **before** decoding, then `timingSafeEqual`.
     The validation is not pedantry: `Buffer.from('zz','hex')` returns an empty
     buffer instead of throwing, so two malformed equal-length strings would have
     compared equal. Asserted by `security.test.ts`, *"hashesEqual rejects
     malformed input instead of comparing empty buffers"*.
   - **Revocation after the hash matches**, so a revoked key and a wrong key are
     indistinguishable in timing. `verify-e2e.sh` check 13 asserts a revoked key
     gets `401` on its very next call.
   - `db.touchApiKey(row.id)` is fired with `void` — last-used tracking must not
     add latency to the hot path.

   The principal is `{ userId, userEmail, role, apiKeyId, actor: 'mcp' }`.
   `principalFromSession` produces the same shape with `apiKeyId: null` and
   `actor: 'chat'`; that single field is the whole of how the audit log tells an
   external client from the dashboard agent.

7. **On failure**: `401` plus
   `WWW-Authenticate: Bearer error="invalid_token", …`. `resource_metadata` is
   deliberately omitted — advertising it would send OAuth-capable clients off to
   discover an authorization server this project does not run, turning a clear
   "bad key" into a confusing discovery failure.

8. **`req.principal = principal`** — used by the REST API only.

9. **`req.auth = {…}`** — and this is the line that matters:

   ```ts
   req.auth = {
     token: 'api-key',
     clientId: principal.apiKeyId ?? principal.userId,
     scopes: [principal.role],
     expiresAt: Math.floor(Date.now() / 1000) + 300,
     extra: principal,
   };
   ```

   `toNodeHandler` forwards `req.auth` into the MCP handler as its pass-through
   `authInfo`, and that is the **only** channel by which identity reaches a tool
   handler. The SDK's own types say so in two places:
   `@modelcontextprotocol/node`'s `NodeIncomingMessageLike` declares
   `auth?: AuthInfo` as *"Validated authentication info attached by upstream
   middleware (pass-through)"*, and `McpHandlerRequestOptions.authInfo` is
   *"Strictly pass-through: the handler never populates this from request headers
   and performs no token verification of its own."*

   **This was a real bug, found by running the system rather than reasoning about
   it.** Only `req.principal` was being set. The failure was quiet rather than
   loud: the endpoint authenticated correctly, a bad key still got `401`, and yet
   every tool call came back `"not authenticated"` with an empty tool list,
   because `principalOf(ctx.authInfo)` in `src/mcp/server.ts` saw nothing. It is
   recorded in the commit *"Gateway running on Kubernetes: 21 end-to-end checks
   pass on a live cluster"* as one of two bugs that only surfaced on the cluster.
   `expiresAt` is set because SDK auth helpers treat a token without one as
   invalid.

10. **Rate limit**, after authentication so the bucket is keyed on a verified
    identity rather than a spoofable header:

    ```ts
    const allowance = limiter.take(principal.apiKeyId ?? principal.userId);
    if (!allowance) { res.status(429).set('Retry-After', '60')… }
    ```

    `RateLimiter` in `src/http/ratelimit.ts` is a fixed 60 s window, 120 requests
    by default, **in-process**. With N replicas the effective limit is N times the
    configured one; that is stated in the file's own header comment rather than
    pretended away. Note that `/mcp` calls `limiter.take` inline while `/api/chat`
    uses the `rateLimit(limiter)` middleware — same limiter object, so the two
    faces share a bucket per credential.

11. **`toNodeHandler(mcpHandler, { onerror })(req, res, req.body)`**. The third
    argument is the pre-parsed body; the SDK types it as *"an optional pre-parsed
    body (`req.body` from `express.json()`)"*. The adapter classifies the request
    into an era — modern here, because of the `_meta` envelope — and routes
    legacy traffic to the stateless legacy path (section 2).

### Inside the gateway's MCP endpoint

12. **The factory runs**, `createGatewayMcp` in `src/mcp/server.ts`:

    ```ts
    const handler = createMcpHandler(async (ctx) => {
      const principal = principalOf(ctx.authInfo);
      const server = new Server(
        { name: 'urumi-gateway', version: '0.1.0', title: 'Urumi MCP Gateway' },
        { capabilities: { tools: { listChanged: true } } },
      );
    ```

    A **fresh low-level `Server` per HTTP request**, nothing kept between
    requests. `ctx.authInfo` is exactly the `req.auth` from step 9;
    `principalOf` reads `authInfo.extra`. Low-level `Server` rather than
    `McpServer` because this is a proxy: upstream schemas are raw JSON Schema and
    must pass through untouched instead of being round-tripped through zod.

13. **The `tools/call` handler.** A clock starts before anything else, because
    the duration goes in the audit row whatever the outcome:

    ```ts
    const started = new Date();
    const t0 = Date.now();
    const exposedName = params?.name ?? '';   // "woo__list_orders"
    const args = params?.arguments ?? {};     // { period: "today" }
    ```

14. **`if (!principal)`** → an audit row with `errorClass: 'UNAUTHENTICATED'` and
    an `isError` result. Unreachable in practice because the HTTP layer rejects
    first; it is belt and braces, and it is also exactly what the `req.auth` bug
    made every call hit.

15. **`visibleTools(principal.role)`** — the caller's own tool set, and the
    routing table in one:

    ```sql
    SELECT c.*, s.slug, s.enabled
      FROM tool_catalog c JOIN upstream_servers s ON s.id = c.server_id
     ORDER BY c.exposed_name
    ```

    (`Db.listCatalog`, `src/db/index.ts`.) Rows are then filtered three ways:
    `r.enabled && r.approved && !r.changed_pending` — the last of those withholds
    a tool whose definition changed after approval — and the survivors go through
    `policy.filter(role, usable, …)`, the same `PolicyEngine` that filters
    `tools/list`. One policy engine, two call sites, no second code path.

16. **The exact-match lookup.** This is the whole routing mechanism:

    ```ts
    const entry = visible.find((t) => t.exposed_name === exposedName);
    ```

    Never a parse. A linear scan over the request's catalog rows; at 33 tools a
    hash map would be ceremony. The property that matters is that it is a lookup
    of a known key in the caller's **filtered** set, so a name that is not theirs
    simply does not resolve.

17. **If it does not resolve**, the handler does a second, *wider*
    `db.listCatalog()` purely to label the audit row `POLICY_DENIED` versus
    `UNKNOWN_TOOL`. The distinction is recorded and not disclosed: the caller gets
    either `Not permitted: <reason>.` or `Unknown tool "…"`, and cannot use the
    difference as an oracle for what exists.

18. **Policy re-check at call time.** Step 15 already applied policy, and when a
    denial is detected `policy.evaluate(...)` runs again only to produce the
    human-readable reason. The point is that the decision is applied on the call
    and not only on discovery. Hiding a tool is not access control.
    `verify-e2e.sh` check 12 asserts it: *"a member is refused a write tool, on
    the CALL and not merely hidden from the list"*.

19. **`db.findUpstream(entry.server_id)`**, then `if (!row || !row.enabled)` →
    `errorClass: 'SERVER_DISABLED'` and an `isError` result telling the client to
    re-list. This is the branch that makes a disabled server safe for legacy
    clients, which get no push notification (section 6).

20. **`upstreams.callTool(row, entry.original_name, args)`** — note
    `original_name` (`list_orders`), not the exposed name. The gateway re-issues
    the call through its own SDK client rather than forwarding the client's raw
    body, which is what prevents a parser differential where the gateway
    authorises one view of the arguments and the backend executes another.

### Outbound: the gateway as an MCP client

21. **Timeout selection**, `UpstreamManager.callTool` in `src/mcp/upstream.ts`:

    ```ts
    const timeout = server.call_timeout_ms || this.cfg.defaultCallTimeoutMs;
    ```

    `call_timeout_ms` is `NOT NULL DEFAULT 30000` in `src/db/schema.sql` and the
    API bounds it to 1000–120000 (`src/http/api.ts`), so in practice the
    per-server column always wins — see the note in section 4.

22. **`connect(server)`** — returns the cached connection if there is one,
    otherwise builds:

    ```ts
    const client = new Client(
      { name: 'urumi-gateway', version: '0.1.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      fetch: this.buildFetch(server, this.cfg.connectTimeoutMs),
    });
    await client.connect(transport);
    const discover = client.getDiscoverResult?.();
    const era = discover ? 'modern' : 'legacy';
    ```

    `getDiscoverResult()` returns `undefined` on a connected client whose peer
    only speaks the 2025 protocol, so its presence *is* the era verdict. A change
    is written back with `db.recordProtocolEra(id, era)`, which stores
    `protocol_era` and `protocol_era_at`, so restarts and extra replicas skip the
    probe round trip. The timestamp exists because a stale `legacy` verdict
    succeeds silently and would hide an upstream that had since been upgraded.

    The cached connection is the "cached era": the probe is paid once per process
    per upstream, not once per call.

23. **`buildFetch(server, timeoutMs)`** — the returned `fetch` runs on **every**
    HTTP request the transport makes, and does four things:

    ```ts
    await assertSafeUpstreamUrl(target, { allowSuffixes, allowPublicHttps });
    headers.delete('authorization');
    headers.delete('proxy-authorization');
    if (credential) headers.set(headerName, …);
    return fetch(input, { ...init, headers, redirect: 'error',
                          signal: AbortSignal.any(signals) });
    ```

    - **Strip the inbound `Authorization`.** The authorization spec is explicit:
      *"The MCP server MUST NOT pass through the token it received from the MCP
      client."* `proxy-authorization` goes too. Asserted by
      `test/upstream-headers.test.ts`, *"the client Authorization header is never
      forwarded to an upstream"*, which drives a real HTTP server and inspects
      what arrived.
    - **Inject the upstream's own credential.** `decryptSecret(server.credential_ciphertext,
      cfg.credentialKey)` is AES-256-GCM, evaluated once in the closure. The
      header name defaults to `Authorization`, and a bare token is prefixed with
      `Bearer ` only if it does not already look like `bearer`/`basic`. **In this
      trace the woo upstream has no credential**: `services/woo-mcp/src/index.ts`
      has no token check of its own and is protected by its NetworkPolicy and the
      absence of any Ingress. The credential path is exercised by `fx`, which
      refuses to start without `FX_API_TOKEN` — that is the structural reason the
      fx server exists.
    - **`redirect: 'error'`.** Following a cross-origin redirect while re-sending
      custom headers is GHSA-6prh-2h8m-c8cw, which leaked an upstream's bearer
      token to whoever controlled the redirect target.
    - **`AbortSignal.any([AbortSignal.timeout(timeoutMs), init?.signal])`** — the
      gateway's own deadline, combined with the caller's, so it holds even if the
      SDK's request timeout does not fire.

24. **SSRF re-check**, `assertSafeUpstreamUrl` in `src/mcp/ssrf.ts`, on every
    connection and not only at registration, because a name that was safe when
    the admin saved it can be repointed later. For
    `store-a-store-woo-mcp.store-a.svc.cluster.local` the decision is:
    not in `DENIED_HOSTNAMES`, matches an allowed suffix (`.svc.cluster.local`),
    so it returns `{ kind: 'in-cluster', resolvedAddress: undefined }` — **no DNS
    resolution at all**. That is a documented limit in the file's own header: an
    in-cluster name is allowed by suffix, so `kubernetes.default.svc` would also
    satisfy this guard, and what stops it is the gateway's egress NetworkPolicy
    rather than this function. The public-HTTPS branch does resolve and judges the
    address; `security.test.ts` covers eleven cases including
    `169.254.169.254` over both schemes and an unresolvable name failing closed.

25. **HTTP POST to the upstream**:
    `http://store-a-store-woo-mcp.store-a.svc.cluster.local:3000/mcp`. A
    ClusterIP Service, no Ingress, no NodePort. `scripts/netpol-proof.sh`
    demonstrates the reachability claim in three steps rather than asserting it
    once, and ends by stating what it does *not* stop: `kubectl port-forward` and
    `exec` go through the API server, not the pod network, so NetworkPolicy does
    not apply to them.

### Inside woo-mcp

26. **`node:http` server**, `services/woo-mcp/src/index.ts`. `/healthz` is
    process-only; `/readyz` calls `woo.ping()` against the authenticated
    WooCommerce namespace. The split is deliberate: a liveness probe that touched
    WordPress would let a slow store restart-loop this pod, turning a degraded
    dependency into an outage of its own. `/mcp` goes to `mcpNodeHandler`.

27. **`createMcpHandler((ctx) => { … })`**, same file. A fresh `McpServer` per
    request with all five tools re-registered; `registerTools` is cheap and
    per-request keeps the process free of cross-caller state. `WooClient` is
    shared on purpose — it holds configuration and a cached store timezone, no
    per-caller state.

28. **The `list_orders` handler**, `src/tools/index.ts:289`. The SDK validates
    `args` against the zod `inputSchema` before the handler runs, so
    `period: "today"` is already narrowed to the enum. The body is wrapped in
    `guarded('list_orders', …)`, which logs `tool ok` with `ms` or `tool failed`
    with `status` and `code`, and converts a throw into `{ ok: false, message }`
    rather than letting it become a protocol error.

29. **`woo.getStoreInfo()`** — `GET /wp-json/` , the *public* REST index, no
    credentials needed. Reads `timezone_string`, caches for the process lifetime,
    and falls back to `'UTC'` with a warning if WordPress has none set. The
    bootstrap Job sets `Asia/Kolkata`, so the fallback should not be hit.

30. **`resolvePeriod('today', 'Asia/Kolkata')`**, `src/woo/time.ts`. Three Intl
    tricks and no date library:

    - `zonedDateParts` formats with `en-CA` (`YYYY-MM-DD`) to read the wall-clock
      calendar date in the zone.
    - `zoneOffsetMs` formats the instant in the target zone, then re-reads those
      wall-clock fields as if they were UTC; the difference is the offset. Works
      for half-hour and 45-minute zones.
    - `zonedWallClockToUtc` resolves in **two passes**, because the offset itself
      depends on the instant: the first guess picks an offset, and if applying it
      lands on the other side of a DST transition the second pass corrects it.
      Asia/Kolkata has no DST, but a platform claiming to handle timezones should
      not be wrong in Europe.

    For IST the window is `18:30Z` the previous day to `18:30Z` today. The
    recorded live run (commit *"WooCommerce MCP server: five tools over Streamable
    HTTP, verified live"*) shows `2026-10-10T18:30Z .. 2026-10-11T18:30Z`, i.e.
    the Asia/Kolkata day and not the UTC one. 15 tests in
    `services/woo-mcp/test/time.test.ts` cover this, including *"an order placed
    at 00:30 IST belongs to that IST day, not the previous UTC day"*, a
    Europe/London DST transition, and Nepal's 45-minute offset.

31. **`woo.listAll('/wp-json/wc/v3/orders', …)`**:

    ```ts
    after: toWooDateParam(fromUtc),
    before: toWooDateParam(toUtc),
    dates_are_gmt: 'true',
    status: statuses,
    orderby: 'date', order: 'desc',
    ```

    Three details each fix a specific failure. `dates_are_gmt=true` makes
    `after`/`before` mean UTC; without it WooCommerce reads them as site-local and
    the window silently shifts by the store's offset. `toWooDateParam` strips the
    trailing `.mmmZ`, because an unencoded `+05:30` in a query string decodes to a
    space. `statuses` is the explicit `REAL_ORDER_STATUSES` list and never `any`,
    because the block checkout creates `checkout-draft` orders the moment a
    shopper reaches checkout and `any` would count abandoned carts as revenue.
    `listAll` pages to `cfg.maxPages` (10) at up to 100 per page and reports
    `truncated` rather than lying by omission — REST `per_page` defaults to 10 and
    caps at 100, so one naive request undercounts a busy day.

32. **`WooClient.request`**, `src/woo/client.ts`:

    ```ts
    Host: this.cfg.wpCanonicalHost,
    Authorization: 'Basic ' + base64(`${cfg.wpUser}:${cfg.wpAppPassword}`),
    Accept: 'application/json',
    redirect: 'manual',
    signal: AbortSignal.timeout(this.cfg.wpTimeoutMs),
    ```

    The explicit `Host` is not decoration. WordPress compares host **and** port
    when deciding whether to redirect to its canonical URL, and a redirect would
    drop the `Authorization` header — so woo-mcp dials the Service name
    (`WP_BASE_URL`) while presenting the canonical host (`WP_CANONICAL_HOST`,
    rendered by the `store.hostHeader` helper). `redirect: 'manual'` plus a 3xx
    branch turns that mistake into a named error
    (`woo_mcp_unexpected_redirect`) instead of a mysterious 401.

    Application Passwords rather than WooCommerce consumer keys, because over
    plain in-cluster HTTP WooCommerce's `authenticate()` only reaches OAuth 1.0a,
    and OAuth 1.0a builds its signature base string from `get_home_url()` — the
    caller would sign the Service URL while WordPress signs its public URL, so a
    correct signer still gets 401. The 401 branch carries that hint in the error
    text, because WooCommerce's fallback filter returns a message about *consumer
    keys* which points at entirely the wrong problem.

33. **WordPress** (`deploy/store-a-store-wordpress`) answers directly, no
    canonical redirect, because the `Host` matches its stored `home`/`siteurl`.
    Core authenticates the Application Password before WooCommerce's filter runs.

34. **WooCommerce REST v3** resolves the date window through its own query layer,
    which reads the **HPOS** tables (`wp_wc_orders`) in **MariaDB**. That is the
    reason this server talks REST and not SQL: orders are not in `wp_posts` under
    HPOS, so direct queries find nothing, and writes would skip hooks, emails and
    webhooks. Paging comes back in `X-WP-Total` and `X-WP-TotalPages`, which
    `getPage` reads.

### Back out

35. **`result(payload)`**, `src/tools/index.ts`:

    ```ts
    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
    };
    ```

    Both representations, every time. The spec says a server SHOULD provide the
    text alongside structured output and some clients read only the text.
    `structuredContent` is always an **object**, never a bare array: a bare array
    is legal in the 2026 revision but 2025-era clients behind the gateway reject
    it.

36. The payload carries `orders[]`, `count`, `total_matching`, `revenue`,
    `currency`, `store_timezone`, `truncated`, and
    `window: { description, from_utc, to_utc }`. Each order has both
    `placed_at_local` and `placed_at_utc`. The window is echoed back **so the
    model quotes it instead of recomputing a date range** — the system prompt in
    `src/agent/chat.ts` asks for exactly that, and the recorded live run shows the
    model answering *"11 Oct 2026 in the store's timezone (Asia/Kolkata), which is
    2026-10-10 18:30 UTC to 2026-10-11 18:30 UTC"*.

37. **woo-mcp's handler** frames the modern response: a single JSON body unless a
    mid-call message upgrades it to SSE (`responseMode: 'auto'` is the SDK
    default).

38. **The gateway's awaited `conn.client.callTool(...)` resolves.** On a throw,
    `describeUpstreamError(err)` classifies it and a `CONNECTION_CLOSED`,
    `ECONNRESET`, `HTTP_400`, `HTTP_404` or `ERA_NEGOTIATION_FAILED` drops the
    cached connection so the next call reconnects (section 5).

39. **The audit row**, `finish('success', …)` → `Db.writeAudit`:

    ```sql
    INSERT INTO audit_log
      (user_id, user_email, api_key_id, actor, server_id, server_slug, tool,
       exposed_name, started_at, duration_ms, outcome, error_class, arg_digest)
    ```

    `tool` is `list_orders`, `exposed_name` is `woo__list_orders`, `actor` is
    `mcp`, `outcome` is one of `success | error | timeout | denied`, and
    `arg_digest` is `sha256(JSON.stringify(args)).slice(0, 16)` — shape without
    PII. `verify-e2e.sh` check 21 asserts the raw argument text is absent from the
    log. The insert is wrapped in `try/catch`: an audit failure must not break the
    call it describes, but it is logged at `error` level as
    `AUDIT WRITE FAILED` rather than swallowed. **Every** outcome writes a row,
    including denials — check 20 asserts that.

40. **Pass-through**: `return result as CallToolResult`. Content blocks,
    `structuredContent` and the upstream's own `isError` all go straight back
    unchanged. Rewriting them would hide information the caller asked for.

41. **What the client receives** — the JSON-RPC result, with
    `result.content[0].text` holding the pretty-printed JSON and
    `result.structuredContent` holding the same object. `verify-e2e.sh` check 10
    reads `structuredContent.store_timezone` and the window to assert the day was
    computed in Asia/Kolkata.

**Count of network hops for one call:** client → Traefik → gateway → woo-mcp →
WordPress → MariaDB, plus the gateway's two Postgres reads (catalog, upstream
row) and one write (audit). The upstream MCP connection is reused across calls;
the Postgres reads are not cached.

---

## 2. The two protocol revisions

### What 2026-07-28 changed

| 2025-11-25 | 2026-07-28 |
|---|---|
| `initialize` handshake opens a session | **No handshake.** Each request carries the protocol version, client info and client capabilities in `params._meta` |
| `Mcp-Session-Id` header, server-assigned | **No session id.** Stateless by construction |
| `initialize` reports capabilities once | Capabilities arrive per request in `_meta` |
| `ping` for liveness | **`ping` removed.** `server/discover` is mandatory and takes its place |
| `list_changed` over the long-lived GET SSE stream | `list_changed` over a **`POST subscriptions/listen`** stream |
| `tools/list` returns `{ tools }` | `tools/list` **must** carry `ttlMs` and `cacheScope` |
| method in the body only | POSTs also carry `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers |

The `Mcp-Method` / `Mcp-Name` headers are what let an intermediary route or
authorise on the method and tool name without parsing the body. The gateway does
not currently use them for anything — it reads `params.name` — but they are sent
by `scripts/verify-e2e.sh` on every call because a spec-conformant client sends
them.

### One endpoint, both eras

Both the gateway and both of this project's own MCP servers use
`createMcpHandler` from `@modelcontextprotocol/server` 2.3.1 with its **default**
`legacy: 'stateless'` posture. The SDK documents that default as:

> `'stateless'` (the default, also when the option is omitted) — old-school
> stateless serving: each legacy request is answered by a fresh instance from the
> same factory over a streamable HTTP transport constructed with only
> `sessionIdGenerator: undefined` … GET and DELETE (2025 session operations) are
> answered with `405` / `Method not allowed.`

So one factory, one URL, two eras. The factory receives
`ctx.era: 'legacy' | 'modern'` if it wants to branch; neither of ours does, which
is the point — tools are defined once.

The alternative is `legacy: 'reject'`, which is what Microsoft's gateway chose.
That locks out MCP Inspector's default mode and any client still on the older
revision, so it is not used here. `src/index.ts` adds its own
`app.all('/mcp', …)` answering `405` with an `Allow: POST` header for anything
the SDK does not already handle.

### The trap: a hand-built SDK v2 client speaks only 2025

This is the part worth remembering. In `@modelcontextprotocol/client` 2.3.1,
`VersionNegotiationOptions.mode` is documented as **`@default 'legacy'`**:

> - `'legacy'` — no negotiation: the plain 2025 connect sequence, byte-identical …
> - `'auto'` — probe with `server/discover` at connect; conservative fallback to
>   the plain legacy `initialize` handshake unless the outcome is definitive
>   modern evidence.

A `new Client(...)` you construct yourself therefore speaks **only** the 2025
protocol. Nothing errors. Nothing warns. The gateway would simply never use the
current revision with any upstream, forever, and you would discover it only by
noticing that `protocol_era` said `legacy` everywhere. Hence, in
`src/mcp/upstream.ts`:

```ts
const client = new Client(
  { name: 'urumi-gateway', version: '0.1.0' },
  { versionNegotiation: { mode: 'auto' } },
);
```

and the same flag on the chat agent's loopback client in `src/index.ts`.

**Verified live**, `verify-e2e.sh` check 5: *"gateway negotiated BOTH protocol
eras across upstreams"* — it reads `protocolEra` from `/api/servers` and fails
unless it sees both `modern` and `legacy`. In the recorded run `woo` and `fx`
negotiated modern and the two reference-server instances came up legacy, from the
same code. That is why the reference server is in the deployment at all: it
speaks only 2025, so the fallback is exercised rather than asserted.

Note the one asymmetry: era negotiation applies to the gateway's **upstream**
clients. Downstream, the gateway does not negotiate — it serves whatever the
client sent, per request.

---

## 3. Tool name collisions, worked through

The scheme is `<slug>__<tool>` and the rationale for it is in
system-design.md §4. What follows is the mechanism.

### The real case: two servers, one tool name

`charts/platform/values.yaml` runs the MCP reference server **twice**, as
instances `a` and `b`, registered under slugs `everything-a` and `everything-b`.
Both expose a tool called `echo`. `exposedToolName` produces:

```
exposedToolName('everything-a', 'echo')  ->  everything-a__echo   (18 chars)
exposedToolName('everything-b', 'echo')  ->  everything-b__echo   (18 chars)
```

Two catalog rows, same `original_name`, different `exposed_name`, different
`server_id`. A call to `everything-b__echo` finds exactly one row in step 16 of
the trace and `findUpstream(row.server_id)` resolves to instance `b`. No
ambiguity anywhere, because nothing ever splits the string.

`verify-e2e.sh` check 6 asserts both names are present in the catalog:
*"identical upstream tool names coexist without collision"*.

### When the hash fallback fires

Two triggers, both in `exposedToolName` (`src/mcp/naming.ts`):

```ts
const sanitised = originalName.replace(/[^a-zA-Z0-9_-]/g, '_');
const plain = `${slug}${SEPARATOR}${sanitised}`;
if (plain.length <= MAX_EXPOSED_LENGTH && sanitised === originalName) return plain;
```

so the plain name is returned only if it fits **and** nothing was sanitised.
Otherwise:

```ts
const digest = createHash('sha256')
  .update(JSON.stringify([slug, originalName]))
  .digest('hex').slice(0, 8);
const budget = MAX_EXPOSED_LENGTH - slug.length - SEPARATOR.length - digest.length - 1;
const head = sanitised.slice(0, Math.max(1, budget));
return `${slug}${SEPARATOR}${head}_${digest}`;
```

Real outputs, produced by running the compiled module:

| slug | upstream name | exposed name | len | why |
|---|---|---|---|---|
| `woo` | `list_orders` | `woo__list_orders` | 16 | fits, nothing sanitised |
| `woo` | `get.summary` | `woo__get_summary_48543f5c` | 25 | `.` is illegal |
| `woo` | `get/summary` | `woo__get_summary_d2b3ab66` | 25 | sanitises alike, distinct digest |
| `woo` | `a.b` | `woo__a_b_6331e9d6` | 17 | short but sanitised |
| `woo` | `a/b` | `woo__a_b_0592c84c` | 17 | distinct |
| `woo` | `generate_monthly_revenue_report_by_product_category` | `woo__generate_monthly_revenue_report_by_p_8e3e3024` | 50 | truncated to budget |
| `store-eu` | same name | `store-eu__generate_monthly_revenue_report_3661d92f` | 50 | longer slug, smaller budget |

The second trigger is the one people miss. `get.summary` and `get/summary` both
sanitise toward `get_summary`, so without the hash two *different* tools on the
*same* server would collapse onto one exposed name and one would silently shadow
the other. `naming.test.ts` asserts it directly: *"two upstream names that
sanitise alike still get distinct exposed names"*, and *"an overlong name is
truncated with a deterministic hash, not silently cut"* asserts determinism
across calls, which is what makes the name identical on every replica and after
every restart.

### Why the hash input is a structured tuple

`JSON.stringify([slug, originalName])` rather than a concatenation. The reason is
injectivity: a two-element JSON array is an injective encoding of the pair,
because the quoting and the comma cannot be produced by the field contents. A
concatenation is **not** injective whenever the join character can also appear
inside either field. Hyphens are legal in both slugs and upstream tool names, so
a hyphen join collides:

```
"woo"   + "-" + "a-b"  ->  "woo-a-b"   sha256[0:8] = 1cf2e476
"woo-a" + "-" + "b"    ->  "woo-a-b"   sha256[0:8] = 1cf2e476   <- same digest

JSON.stringify(["woo","a-b"])    -> ["woo","a-b"]   sha256[0:8] = 7f83b69d
JSON.stringify(["woo-a","b"])    -> ["woo-a","b"]   sha256[0:8] = 15cd48d0
```

Both of those slugs are legal under `SLUG_RE = /^[a-z][a-z0-9-]{1,19}$/`, so this
is reachable and not a hypothetical. Two distinct tools would have received the
same digest; combined with truncation that is a genuine shadowing bug.

A note on accuracy: system-design.md §4 illustrates this with the pair
`["woo","a_b"]` and `["woo-a","b"]`. That pair does **not** collide under any
join the code could plausibly have used — `"wooa_b"` vs `"woo-ab"`, `"woo-a_b"`
vs `"woo-a-b"`, `"woo__a_b"` vs `"woo-a__b"` — precisely because slugs forbid
underscores. The principle in that document is right and its example is wrong;
the hyphen pair above is the one that demonstrates it.

### Routing is a lookup, parsing is for humans

`parseForDisplay(exposed)` exists and splits on the **first** `__`
(`naming.test.ts`: *"display parsing splits on the FIRST separator"*). It is used
only for human-facing display, and its own doc comment says so:

> Never use this to decide where a call goes. Routing must use the catalog lookup
> table, so that an attacker-chosen name cannot be made to parse into a server
> the caller has no access to.

If dispatch parsed the name, the parse would choose the destination *before* the
policy check had any say. With the lookup of step 16, a name outside the caller's
filtered catalog does not resolve at all. That is the whole reason the parse is
quarantined, and it is also why the slug grammar is enforced at registration with
a readable error rather than merely documented: six slugs are reserved
(`gateway`, `gw`, `mcp`, `admin`, `system`, `urumi`) so an upstream cannot shadow
the gateway's own namespace.

---

## 4. Every timeout in the system

Values are the code defaults; the chart column is what the deployed pods
actually get.

| What | Value | Comes from | Why that value |
|---|---|---|---|
| Upstream connect + era probe | 3000 ms | `config.ts connectTimeoutMs` ← `UPSTREAM_CONNECT_TIMEOUT_MS` ← `charts/platform/values.yaml gateway.connectTimeoutMs` | One in-cluster round trip. A slow connect blocks the health sweep, which is serialised per server. |
| Every HTTP request on an upstream connection | the loosest of the deadlines below, 30000 ms by default | `upstream.ts connect()` computes `transportDeadlineMs` and passes it into `buildFetch` | The transport is built once and reused, so this signal applies to `tools/list`, `tools/call` and the health probe alike. It therefore has to be the loosest of them, leaving each operation's own timer to bind. It used to be `connectTimeoutMs`, which silently capped every call at 3 s — see the note below. |
| `tools/list` (SDK request timeout) | 5000 ms | `listTimeoutMs` ← `UPSTREAM_LIST_TIMEOUT_MS` ← `gateway.listTimeoutMs` | Only the catalog refresher waits on this, never a caller, so it can afford to be generous without hurting anyone. |
| `tools/call` (SDK request timeout) | 30000 ms, per-server override `upstream_servers.call_timeout_ms` | `defaultCallTimeoutMs` ← `UPSTREAM_CALL_TIMEOUT_MS` ← `gateway.callTimeoutMs`; override via `PATCH /api/servers/:id` `callTimeoutMs` (bounded 1000–120000) | A WooCommerce write can legitimately take seconds. Per-server, because one slow store should not force a long default on everyone. |
| Health probe (`server/discover` or `ping`) | 10000 ms | `healthTimeoutMs` ← `HEALTH_TIMEOUT_MS` ← `gateway.healthTimeoutMs` | Longer than a healthy probe needs; short enough that a sweep of four servers cannot overrun the 30 s interval. |
| Health interval | 30000 ms, first tick after 2000 ms | `healthIntervalMs` ← `HEALTH_INTERVAL_MS`; the 2000 ms is `setTimeout(tick, 2000)` in `UpstreamManager.start()` | Fast enough that the dashboard (which polls every 10 s) shows a dead pod within one demo breath; slow enough not to be traffic in itself. The 2 s first tick stops the dashboard being blank after a deploy. |
| Unhealthy threshold | 3 consecutive failures | `unhealthyThreshold` ← `UNHEALTHY_THRESHOLD` | ~90 s to flip a server to `unreachable`. Section 5. |
| woo-mcp → WordPress | 15000 ms | `services/woo-mcp/src/config.ts wpTimeoutMs` ← `WP_TIMEOUT_MS` ← `charts/store/values.yaml mcp.timeoutMs` | A WooCommerce REST read on a cold cache is slow; 15 s is comfortably past p99 and still bounded. Exceeding it produces `WooError(504, 'woo_mcp_timeout')` with the ms in the message. |
| woo-mcp page cap | 10 pages × ≤100 items | `maxPages` ← `WP_MAX_PAGES` | Bounds one tool call. Worst case is 10 × 15 s, which is why the gateway's own deadline is what really protects the caller. |
| Chat agent → Anthropic | 120000 ms, `maxRetries: 2` | `src/agent/anthropic.ts`, `new Anthropic({ timeout: 120_000, maxRetries: 2 })` | Set explicitly rather than left to the SDK default because this runs inside a request a human is waiting on. Long because a multi-round turn with thinking is slow. |
| Chat agent → OpenAI-compatible provider | 60000 ms | `src/agent/chat.ts complete()`, `AbortSignal.timeout(60_000)` | The non-Anthropic path, used for Gemini/Groq/Ollama. |
| Chat agent's own `listTools` / `callTool` | 5000 / 30000 ms | `src/index.ts` passes `cfg.listTimeoutMs` and `cfg.defaultCallTimeoutMs` | The agent is an ordinary MCP client (section 7), so it uses the same numbers. |
| Postgres connect | 5000 ms | `src/db/index.ts`, `new Pool({ connectionTimeoutMillis: 5000 })` | Fail fast rather than queue forever behind a dead database, so `/readyz` reports `503` and the pod leaves the Service. |
| Postgres idle | 30000 ms | same, `idleTimeoutMillis` | Pool max is 10. |
| Rate-limit window | 60000 ms / 120 requests | `src/http/ratelimit.ts`; `rateLimitPerMinute` ← `RATE_LIMIT_PER_MINUTE` | Fixed window, chosen because the failure mode (a burst straddling a boundary can briefly reach twice the limit) is explainable in one sentence. |
| Shutdown grace | gateway 10000 ms, woo-mcp 8000 ms | `setTimeout(() => process.exit(0), …).unref()` in each `index.ts` | Below Kubernetes' `terminationGracePeriodSeconds` so the process exits on its own terms. |
| Request body caps | `/mcp` 4 MB, `/api` 1 MB | `express.json({ limit })` in `src/index.ts` | A tool's arguments can carry a product description; an admin form cannot. |

### Why the gateway imposes its own deadline

Because the client's deadline cannot be trusted to exist. `charts/platform/values.yaml`
says it in the comment above the three values:

> Claude Code's own per-tool timeout defaults to roughly 28 hours, so a hung
> upstream would otherwise hang the agent indefinitely.

An MCP client's per-tool timeout is the client's business and some of them
default to something enormous. If the gateway simply awaited the upstream, a
WordPress pod stuck in an uninterruptible wait would hold a gateway request —
and whatever agent loop is behind it — open for as long as the client allowed.
The gateway therefore sets both an SDK-level request timeout and a
transport-level `AbortSignal`, combined with the caller's signal via
`AbortSignal.any`, so the deadline holds even if the SDK's own timer does not
fire.

### Two bugs these numbers used to hide

Both were found by auditing the code against this document, and both are fixed.
They are kept here because the shape of each is more instructive than the diff.

**The 3 s transport abort used to beat the 30 s call timeout.** `connect()` builds
the transport once, and that fetch is reused for the life of the cached
connection, so whatever signal it carries applies to every later request on that
connection. It was built with `buildFetch(server, this.cfg.connectTimeoutMs)`,
which meant every `tools/call` silently carried `AbortSignal.timeout(3000)`. The
30 s from `callTool({ timeout })` is the SDK's own request timer, the looser of
the two and therefore never the binding one. An upstream tool that legitimately
took 4 s would have been aborted at 3 s and surfaced as `errorClass: 'TIMEOUT'`,
reason *"request aborted by timeout"*.

Nothing in the repo tested that boundary and the demo never approached it — the
recorded live `woo__list_orders` took 246 ms — which is exactly why a ceiling ten
times tighter than the documented one could sit in the code unnoticed. `connect()`
now computes

```ts
const transportDeadlineMs = Math.max(
  server.call_timeout_ms || this.cfg.defaultCallTimeoutMs,
  this.cfg.listTimeoutMs, this.cfg.healthTimeoutMs, this.cfg.connectTimeoutMs,
);
```

so the shared signal is the loosest deadline and each operation's own timer binds.
The connect step keeps its tight 3 s separately, through a `withDeadline` wrapper
around `client.connect()`, because a connect genuinely should fail fast.

That computation is now an exported pure function, `transportDeadlineFor`, for
one reason: the honest test of a timeout ("make the upstream slow, assert it was
not cut off early") needs a stub that completes a real MCP handshake first, since
`connect()` is bounded separately and fails fast by design. That is more
machinery than the invariant deserves, and it would fail on a loaded CI box
rather than on a regression. So `test/upstream-deadline.test.ts` asserts the
property the bug violated instead, across five configurations: no per-operation
deadline may be tighter than the shared transport one. Writing it caught a second
mistake, in the test's own spec rather than the code — the first draft asserted
the deadline was never tighter than the configured default *or* the per-server
override, which fails on a 1 s override, because an override replaces the default
rather than being bounded by it.

**`UPSTREAM_CALL_TIMEOUT_MS` used to be inert.** `callTool` reads
`server.call_timeout_ms || this.cfg.defaultCallTimeoutMs`, but `call_timeout_ms`
is `INTEGER NOT NULL DEFAULT 30000` in `schema.sql` and the API bounds it to
1000–120000, so the column is never `0` or `NULL` and the `||` branch could not
fire for a registered server. Setting `gateway.callTimeoutMs` moved the chat
agent's own timeout and nothing else. The API's zod schema now defaults
`callTimeoutMs` to `cfg.defaultCallTimeoutMs`, so the chart value is what a newly
registered server inherits, and an explicit per-server override still wins.

**Cancellation does not propagate into woo-mcp.** When the gateway aborts, the
TCP connection closes, but `services/woo-mcp/src/tools/index.ts` reads no
`AbortSignal` and no request context — there is no `signal` or `ctx` usage in
that file. A tool whose WordPress call is in flight keeps going to completion on
a request nobody is waiting for. With `maxPages: 10` and a 15 s WordPress
timeout, that is bounded at 150 s of wasted work. Not fixed, not tested.

---

## 5. A dead upstream

### The loop

`UpstreamManager.start()` sets one timer:

```ts
setTimeout(tick, 2000).unref();
this.healthTimer = setInterval(tick, this.cfg.healthIntervalMs);
```

`tick` calls `probeAll()`, which is
`Promise.allSettled(servers.map((s) => this.probe(s)))` — `allSettled`, so one
upstream hanging for its full 3 s cannot stall or reject the others. Both timers
are `unref`'d so they never hold the process open during shutdown.

`probe(server)` does one of three things:

- **disabled** → records `status: 'disabled'` once and fires the catalog-change
  handler, then returns. No connection attempted.
- **success** → `conn.client.discover({ timeout: healthTimeoutMs })` for a modern
  upstream, `conn.client.ping({ timeout: healthTimeoutMs })` for a legacy one.
  The split is not stylistic: `ping` was **removed** in 2026-07-28, so probing a
  modern upstream with it would mark a healthy server dead, and `server/discover`
  is mandatory there, which makes it the right probe. If the server was not
  previously `connected`, this is a recovery: status goes to `connected`, clients
  are notified, and `refreshCatalog` runs so its tools come back.
- **failure** → see below.

### Three strikes, and the cost

```ts
const failures = server.consecutive_failures + 1;
await this.dropConnection(server.id);
if (failures >= this.cfg.unhealthyThreshold) { … 'unreachable' … }
else { await this.db.recordHealth(server.id, server.status, reason, failures); }
```

Below the threshold the failure is **remembered but the public status is not
changed**. Only at three does the server become `unreachable`, and the
`list_changed` notification fires only on the *transition*
(`if (wasConnected)`), not on every subsequent failing probe.

Three strikes exist because a single blip must not flap the dashboard — which
polls every 10 s and would visibly flicker — or storm every connected client with
`list_changed`. The cost is detection latency: a server that dies is reported
unreachable after roughly 90 s, not immediately. Calls to it fail much sooner
than that, with a reason, which is the part that actually matters to a caller.

### Classification by code, never `instanceof`

`describeUpstreamError(err)` in `src/mcp/upstream.ts` reads `error.cause?.code`
first, then `error.name`, then `error.status`, then `error.code`. It never uses
`instanceof` for SDK errors. The reason is concrete and verifiable:

```
$ cd services/gateway && node -e "Promise.all([
    import('@modelcontextprotocol/client'),
    import('@modelcontextprotocol/server')
  ]).then(([c,s]) => console.log('same class?', c.SdkError === s.SdkError))"
same class? false
```

`SdkError` is bundled separately into each package — `declare class SdkError
extends Error` appears in both `client/dist/index-B-4n9P0J.d.mts:234` and
`server/dist/createMcpHandler-D4NN8WsG.d.mts:235`. The gateway imports both
packages, so an error constructed by the client SDK fails `instanceof` against
the class imported from the server SDK, and a check written either way is a
coin flip that happens to pass in a unit test with only one package loaded. The
`ErrorCode` enum is duplicated the same way (`EraNegotiationFailed =
"ERA_NEGOTIATION_FAILED"` in both), which is exactly why matching on the *string*
code works where the class does not.

The one `instanceof` that is used is `err instanceof SsrfBlocked` — our own class,
one copy, no ambiguity.

### The readable reasons

| Thrown | Detected as | Reason shown | Error class |
|---|---|---|---|
| Node connect refused | `cause.code === 'ECONNREFUSED'` | `connection refused` | `ECONNREFUSED` |
| Bad DNS name | `cause.code === 'ENOTFOUND'` | `DNS name not found` | `ENOTFOUND` |
| No route | `cause.code === 'EHOSTUNREACH'` | `host unreachable` | `EHOSTUNREACH` |
| Peer reset | `cause.code === 'ECONNRESET'` | `connection reset` | `ECONNRESET` |
| Undici connect timeout | `cause.code === 'UND_ERR_CONNECT_TIMEOUT'` or `name === 'TimeoutError'` | `no response before the timeout` | `TIMEOUT` |
| Our `AbortSignal` fired | `name === 'AbortError'` | `request aborted by timeout` | `TIMEOUT` |
| SSRF guard | `instanceof SsrfBlocked` | the guard's own message | `SSRF_BLOCKED` |
| Upstream rejected the credential | `status === 401` | `upstream rejected our credential (401)` | `HTTP_401` |
| Upstream 5xx | `status >= 500` | `upstream returned HTTP <n>` | `HTTP_<n>` |
| SDK request timer | `code === 'REQUEST_TIMEOUT'` | `the upstream timed out` | `TIMEOUT` |
| Session gone | `code === 'CONNECTION_CLOSED'` | `the connection closed` | `CONNECTION_CLOSED` |
| **Negotiation failed** | `code === 'ERA_NEGOTIATION_FAILED'` | `could not establish an MCP session (<cause.code>)` | `ERA_NEGOTIATION_FAILED` |

`ERA_NEGOTIATION_FAILED` is **what a dead upstream actually looks like** through
an auto-negotiating client, and it is the case that would otherwise produce a
useless error. The client probes with `server/discover` at connect; when the pod
is gone the probe fails at the network layer and the SDK raises its negotiation
error, with the real cause one level down:

```ts
reason: `could not establish an MCP session (${e?.cause?.code ?? e?.cause?.message ?? 'unreachable'})`
```

So the operator sees `could not establish an MCP session (ECONNREFUSED)` rather
than a bare protocol code. Without that unwrap, every form of upstream death
looks identical.

A failure of this class, like `CONNECTION_CLOSED`, `ECONNRESET`, `HTTP_400` and
`HTTP_404`, drops the cached connection so the next call reconnects. The 400 is
in that list for an empirical reason: the MCP reference server answers `400 "No
valid session ID provided"` after a restart where the spec calls for `404`, so
both are treated as reconnect.

### What the caller sees

An `isError` **tool result** with readable text, not a protocol error:

```
The "fx" server could not complete convert_currency: connection refused.
Other servers are unaffected.
```

The spec separates tool failures from protocol errors, and the separation is the
whole point. A protocol error usually aborts the model's turn. An `isError`
result is handed to the model as content, so it can read the message and adapt —
try a different tool, tell the user which server is down, or answer with what it
already has. The sentence *"Other servers are unaffected"* is there so a model
does not conclude the whole gateway is broken.

The same shape covers a disabled server, a policy denial and an unknown name
(steps 17–19 of the trace), and each writes an audit row with an outcome of
`success | error | timeout | denied` plus an error class, so the dashboard can
show a real error rate rather than a count of successes.

`verify-e2e.sh` check 16 asserts the blast radius directly: deleting one upstream
pod leaves a tool call to a *different* server succeeding.

### The catalog is why listing survives

`tools/list` is always served from `tool_catalog` in Postgres and never fans out.
A dead upstream cannot delay or break listing for the others, by construction
rather than by hope. The cost is staleness, and here the mechanics are stricter
than the architecture document implies — see section 6.

---

## 6. `notifications/tools/list_changed`

### When it fires

`notifyToolsChanged()` is the only publisher, defined in `src/mcp/server.ts`:

```ts
notifyToolsChanged: () => {
  handler.notify.toolsChanged();
  log.debug('notified clients: tools/list_changed');
}
```

The SDK types `ServerNotifier.toolsChanged()` as *"Publish
`notifications/tools/list_changed` to every open subscription that opted in."*
Its call sites, all of them:

| Trigger | Call site |
|---|---|
| Admin registers a server | `api.ts:290`, after the immediate probe and catalog discovery |
| Admin edits a server (URL, credential, enable/disable, timeout) | `api.ts:348` immediately, then `api.ts:355` again after the re-probe and refresh |
| Admin removes a server | `api.ts:372` (catalog rows go with it by `ON DELETE CASCADE`) |
| Admin re-approves a changed tool definition | `api.ts:388` |
| Admin changes a tool policy | `api.ts:553`, `api.ts:561` |
| A catalog refresh found a real delta | `index.ts:44`, wired through `upstreams.setCatalogChangeHandler` and fired by `refreshCatalog` only when `delta.added \|\| delta.changed \|\| delta.removed` |
| A health flip, either direction | `probe()` → `onCatalogChange?.()` on the `wasConnected` transition and on recovery |
| Hazardous tools newly denied | `index.ts:123`, inside `denyHazardousTools` |

The debounce on a health flip is the three-strike threshold itself, not a timer:
the handler fires on the *transition* to `unreachable` and on the transition back
to `connected`, so a flapping upstream produces at most one notification per 90 s
of sustained failure rather than one per probe.

### "An upstream reporting its own change" — it does not

The gateway subscribes to **no** upstream notifications. There is no
`setNotificationHandler` and no `onNotification` anywhere in
`services/gateway/src/`. An upstream that sends `notifications/tools/list_changed`
is ignored.

So a change on a running upstream is found by polling, not by being told. That
polling loop was itself missing until an audit against this document found it.
`refreshAll()` ran exactly once, at boot, and `start()` only ticked `probeAll()`;
`probe()` calls `refreshCatalog` **only on recovery**
(`if (server.status !== 'connected')`). A server that was healthy and stayed
healthy was therefore never re-discovered, so a tool added at runtime appeared
only if the gateway restarted, an admin `PATCH`ed that server, or the server
flapped to `unreachable` and back.

That mattered more than it looks, because it made another feature unreachable.
The tool-definition hash in section 3 exists to catch an upstream quietly
redefining a tool an admin already approved. A hash can only catch that if
something re-reads the definitions — so with no refresh loop, rug-pull detection
could not fire on a server that never went down, which is precisely the server a
rug-pull would come from.

`start()` now runs two independent timers:

```ts
this.healthTimer  = setInterval(…, cfg.healthIntervalMs);   // 30 s
this.catalogTimer = setInterval(…, cfg.catalogIntervalMs);  // 300 s
```

`catalogIntervalMs` comes from `CATALOG_INTERVAL_MS`, which the chart sets from
`gateway.catalogIntervalMs`. It is deliberately an order of magnitude slower than
the health probe: health is one cheap round trip, a catalog refresh is a full
`tools/list` plus a transaction per upstream. A tool added to a running upstream
is now visible within one catalog interval, and a redefinition is flagged in the
same window.

What is still not implemented is reacting to the upstream *telling* us. Holding a
`subscriptions/listen` stream open per upstream is real additional state and
failure handling for a bounded staleness win, so polling is the trade this
project makes.

### Which clients actually receive it

Only clients on the 2026-07-28 path holding an open `POST subscriptions/listen`
stream against **this process**. Two limitations, both load-bearing:

1. **Legacy clients get nothing.** On the stateless legacy path there is no
   stream to push down. A client that learned the tool list before an admin
   disabled a server keeps that list and keeps offering those tools to its model.
   That is why step 19 of the trace — rejecting a call to a disabled server at
   call time, with a message saying to re-list — is the only mechanism those
   clients have, and is load-bearing rather than belt and braces.
   `verify-e2e.sh` asserts both halves: the tool disappears from the list, and a
   call to it is refused.

2. **The event bus is in-process.** `createMcpHandler` uses an
   `InMemoryServerEventBus` (named as such in the SDK's own types), so
   `handler.notify.toolsChanged()` reaches the subscriptions held by *this*
   replica. With `gateway.replicas: 2` — which the production values set — a
   catalog change detected by replica A does not reach a modern client streaming
   from replica B until that client re-lists. There is **no Postgres
   `LISTEN/NOTIFY` in the code**; it is named in system-design.md as the intended
   fix, since the database is already a hard dependency and so adds no component,
   and it is not implemented. At one replica, the local and demo configuration,
   the gap does not appear.

Both limits land on the same mitigation: the authoritative check is at call time,
not at discovery time. `tools/list` also returns `ttlMs: 0`, so a client that
honours the hint caches nothing — any positive TTL would keep a disabled server's
tools alive — and `cacheScope: 'private'`, because the list varies by role and a
shared cache marked public could serve one member's list to another.
`verify-e2e.sh` check 9 asserts `cacheScope === 'private'`.

---

## 7. The chat agent as an MCP client

### It connects to the gateway's own `/mcp`

`POST /api/chat` in `src/index.ts` does not reach into the gateway's internals.
It opens an MCP client over loopback:

```ts
const cookie = req.headers.cookie;
const client = new Client(
  { name: 'urumi-dashboard-agent', version: '0.1.0' },
  { versionNegotiation: { mode: 'auto' } },
);
const transport = new StreamableHTTPClientTransport(
  new URL(`http://127.0.0.1:${cfg.port}/mcp`),
  { fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      if (cookie) headers.set('cookie', cookie);
      const authz = req.headers.authorization;
      if (authz) headers.set('authorization', authz);
      return fetch(input, { ...init, headers });
    } },
);
await client.connect(transport);
```

Then `client.listTools(undefined, { timeout: cfg.listTimeoutMs })` and, as the
model's tool callback, `client.callTool({ name, arguments: args },
{ timeout: cfg.defaultCallTimeoutMs })`. The client is closed in a `finally`.

### Why that means there is no second permission path

The loopback request re-enters `app.post('/mcp', …)` and walks **every** step of
section 1: `requireAllowedHostAndOrigin`, `express.json`, `authenticateMcpRequest` — which
finds the `urumi_session` cookie and calls `principalFromSession` — the `req.auth`
assignment, the rate limiter, `visibleTools` filtered by that user's role, the
exact-match lookup, the call-time policy re-check, the SSRF guard, the header
stripping, the timeouts, and `writeAudit`.

So role filtering, tool policy, deadlines and audit rows for the agent are
produced by literally the same code that serves Claude Code. There is no parallel
permission system to keep in sync, which is the kind of claim that is usually
asserted and here is true by construction: if the agent could call something, an
external client with that user's key could too, and vice versa.

`principalFromSession` sets `actor: 'chat'`, so the audit row carries
`actor='chat'` with the real `user_email` and a `NULL api_key_id`. That is the
whole attribution mechanism — one field, set in one place. The commit *"Chat
agent verified end to end against Claude on the live cluster"* records the
confirmation in Postgres: `actor='chat'`, `user_email='admin@urumi.local'`, the
server slug, the tool, the outcome and the duration. `verify-e2e.sh` asserts it
too, and skips rather than fails when no model key is configured, since nothing
else in the system depends on one.

The loop runs in the backend, never the browser, so the model key never leaves
the cluster. The agent also negotiates with `mode: 'auto'` against the gateway's
own endpoint, which means the gateway's modern downstream path is exercised by
the agent on every chat turn.

### Why the real Messages API and not an OpenAI-compatible shim

`src/config.ts` picks a provider: `anthropic` goes through
`@anthropic-ai/sdk` 0.133.0 in `src/agent/anthropic.ts`, anything else goes
through plain chat-completions over `fetch` in `src/agent/chat.ts`. Claude is
deliberately **not** routed through the OpenAI-compatible shim Anthropic also
publishes, even though that would have been fewer lines. Two differences the
agent actually depends on:

1. **Tool calls arrive as content blocks.** A call is a `tool_use` block *inside*
   the assistant message, and results go back as `tool_result` blocks in **one**
   user message. `anthropic.ts` pushes the assistant turn back verbatim —
   `messages.push({ role: 'assistant', content: response.content })` — because the
   `tool_result` blocks have nothing to attach to otherwise. The commit message
   notes that splitting results across messages trains the model to stop making
   parallel calls. A chat-completions client models this as a separate
   `tool_calls` field and a `role: 'tool'` message per result, which is a
   different conversation shape.

2. **`stop_reason` carries cases a chat-completions client cannot express.**
   - `refusal` — a safety classifier declined, arriving as **HTTP 200 with empty
     content**. `anthropic.ts` checks it *before* reading `content`, because a
     loop that only looks for tool calls reads a refusal as an empty answer and
     reports "the model returned no text".
   - `pause_turn` — a server-side tool ran long; the partial turn must be
     appended and re-sent to continue. `anthropic.ts` does exactly that and
     `continue`s the loop rather than treating it as a finished answer.

   Both branches are in the code and both are named in the file's header comment.

Other consequences of that choice, for completeness: `tools` take
`input_schema` and the system prompt is a top-level field; thinking is always on
and adaptive on the current Opus model, so passing a budget is rejected and the
parameter is omitted; forced tool choice is rejected, so the agent uses `auto` and
steers from the prompt; and server-side fallbacks are enabled via
`betas: ['server-side-fallback-2026-07-01']` so a decline is retried on another
model inside the same call.

The loop is hand-written rather than the SDK's tool runner because the tools are
not known at build time — they are whatever the gateway's catalog currently
exposes **to this user**, which changes when an admin adds a server or edits a
permission — and because every call has to be recorded for the UI and the audit
trail.

`src/agent/chat.ts`'s header comment still says *"Plain OpenAI-compatible chat
completions over fetch. No vendor SDK"*. That described the file before the
Anthropic provider was added and is now wrong for the default path; see
section 9.

---

## 8. How to watch all of this yourself

Namespaces are `urumi` (gateway, Postgres, dashboard, fx-mcp) and `store-a`
(WordPress, MariaDB, woo-mcp). Everything below runs against the local k3d
cluster.

### Gateway logs

Structured JSON, one line per event, every line carrying `ts`, `level`,
`svc: "gateway"` and `msg` (`src/log.ts`). Credentials are never logged: a
`REDACT` set covers `password`, `authorization`, `token`, `secret`, `apiKey` and
friends, applied recursively to four levels.

```bash
kubectl -n urumi logs -f deploy/urumi-platform-gateway
# or: make platform-logs
```

The lines worth knowing, and the fields that carry the information:

| `msg` | Fields that matter |
|---|---|
| `gateway listening` | `port`, `llmConfigured`, `llmProvider`, `llmModel` — the boot banner tells you whether chat will work |
| `upstream connected` | `slug`, **`era`** — this is where you see `modern` vs `legacy` per upstream |
| `catalog updated` | `slug`, `added`, `changed`, `removed`, `total` |
| `upstream marked unreachable` | `slug`, `reason`, `failures` — only logged on the transition at three strikes |
| `upstream recovered` | `slug` |
| `upstream call failed` | `slug`, `tool`, `reason` — the classified reason from section 5 |
| `health loop started` | `intervalMs`, `threshold` |
| `rejected revoked api key` | `keyId`, `userId` |
| `rejected request with unexpected Host header` | `host` |
| `denied hazardous tools for every role` | `rules` |
| `AUDIT WRITE FAILED` | `err`, `tool`, `outcome` — error level, because a silent audit gap is worse than a noisy one |

Useful filters:

```bash
# era negotiation, per upstream
kubectl -n urumi logs deploy/urumi-platform-gateway | grep 'upstream connected'

# every classified upstream failure
kubectl -n urumi logs deploy/urumi-platform-gateway | grep 'upstream call failed'

# turn on debug to see list_changed publications and probe failures below threshold
helm upgrade --install urumi charts/platform -n urumi \
  -f deploy/values-platform-local.yaml -f deploy/values-secrets.yaml \
  --set gateway.logLevel=debug
```

At `debug` you additionally get `notified clients: tools/list_changed` and
`upstream probe failed` (with `failures`), which is the only way to watch the
three-strike counter climb.

### woo-mcp logs

Same shape, `svc: "woo-mcp"`.

```bash
kubectl -n store-a logs -f deploy/store-a-store-woo-mcp
kubectl -n store-a get pods -l app.kubernetes.io/component=woo-mcp
```

| `msg` | Fields |
|---|---|
| `woo-mcp listening` | `port`, `store`, `wpBaseUrl`, `wpCanonicalHost` — confirms the Service URL and the Host header it will present |
| `tool ok` | `tool`, `ms` — one line per successful tool call, from `guarded()` |
| `tool failed` | `tool`, `ms`, `status`, `code` — a `WooError`, with WooCommerce's own code |
| `tool threw` | `tool`, `ms`, `err` — anything else |
| `woo request ok` | `method`, `path`, `status`, `ms` — debug level; this is the per-REST-request line |
| `woo request failed` | `method`, `path`, `status`, `code`, `ms`, `body` (first 400 chars) |
| `readiness check failed` | `err` |
| `store has no timezone_string set; treating as UTC` | `gmtOffset` — if you see this, bootstrap did not set the zone and every date window is wrong |

To watch one tool call cross both services, tail both at once:

```bash
kubectl -n urumi    logs -f deploy/urumi-platform-gateway   | grep -E 'upstream|call failed' &
kubectl -n store-a  logs -f deploy/store-a-store-woo-mcp    | grep -E 'tool (ok|failed)' &
```

### MCP Inspector CLI against the gateway

The quickest way to see the aggregated catalogue. Needs only the URL and a key.

```bash
export KEY='urumi_…'            # from the dashboard, API keys view; shown once

npx @modelcontextprotocol/inspector --cli http://app.localtest.me:8080/mcp \
  --transport http --header "Authorization: Bearer $KEY" --method tools/list

npx @modelcontextprotocol/inspector --cli http://app.localtest.me:8080/mcp \
  --transport http --header "Authorization: Bearer $KEY" \
  --method tools/call --tool-name woo__list_orders --tool-arg period=today

# the permission boundary, on the call rather than by omission
npx @modelcontextprotocol/inspector --cli http://app.localtest.me:8080/mcp \
  --transport http --header "Authorization: Bearer $KEY" \
  --method tools/call --tool-name woo__create_product \
  --tool-arg name=ShouldFail --tool-arg price=1
```

### Forcing each protocol era from a client

**Inspector** defaults to the 2025 era, which is the reason `legacy: 'reject'`
was never an option here — the commands above exercise the legacy path.

**A hand-built SDK client** picks the era through `versionNegotiation`:

```ts
// 2025 only — this is the DEFAULT if you omit the option entirely
new Client(info, { versionNegotiation: { mode: 'legacy' } });

// probe with server/discover, fall back to initialize — what the gateway uses
new Client(info, { versionNegotiation: { mode: 'auto' } });
```

**Raw curl** picks the era by what you send. Modern, with the full
2026-07-28 envelope — this is `scripts/verify-e2e.sh`'s `mcp()` helper, expanded:

```bash
curl -sS -X POST http://app.localtest.me:8080/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H "Authorization: Bearer $KEY" \
  -H 'MCP-Protocol-Version: 2026-07-28' \
  -H 'Mcp-Method: tools/call' \
  -H 'Mcp-Name: woo__list_orders' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{
        "name":"woo__list_orders",
        "arguments":{"period":"today"},
        "_meta":{
          "io.modelcontextprotocol/protocolVersion":"2026-07-28",
          "io.modelcontextprotocol/clientInfo":{"name":"curl","version":"1"},
          "io.modelcontextprotocol/clientCapabilities":{}
        }}}'
```

The three `_meta` keys are what replace the `initialize` handshake: the protocol
version, who the client is, and what it can do, on every request. Drop them and
the request is classified as legacy.

The response is either a plain JSON body or an SSE frame, depending on whether
the handler emitted anything before the result. `verify-e2e.sh` handles both with
an `unwrap` helper, which is worth copying:

```bash
unwrap() { python3 -c "
import sys
raw=sys.stdin.read()
for l in raw.splitlines():
    if l.startswith('data: '):
        print(l[6:]); break
else:
    print(raw)
"; }
```

Legacy, for comparison — no envelope, no `MCP-Protocol-Version`, and
`tools/list` comes back without `ttlMs`/`cacheScope`:

```bash
curl -sS -X POST http://app.localtest.me:8080/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H "Authorization: Bearer $KEY" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

A `GET /mcp` or `DELETE /mcp` is answered `405` by the SDK under the stateless
posture, and anything else by the gateway's own `app.all('/mcp', …)` with an
`Allow: POST` header.

### The whole thing at once

```bash
make verify            # scripts/verify-e2e.sh: 29 assertions against the live cluster
make netpol-proof      # the store's MCP server is unreachable except from the gateway
```

`verify-e2e.sh` opens its own port-forward to the gateway, logs in as the
bootstrap admin, drives the REST API for admin actions and **raw MCP over
Streamable HTTP** for every tool call. It reaches into the database for no
assertion. Current result: 29 passed, 0 failed.

Unit tests, which need no cluster:

```bash
cd services/gateway  && npm test   # 56 tests: naming 14, security 31, agent 6, upstream-headers 5
cd services/woo-mcp  && npm test   # 15 tests, all timezone arithmetic
```

`upstream-headers.test.ts` imports from `dist/` rather than `src/`, unlike the
others, because Node's type-stripping cannot resolve `.js` specifiers from a
`.ts` entry point. It drives a real HTTP server standing in for an upstream and
inspects the headers that arrived, which is the only way to test the
Authorization-stripping requirement honestly.

---

## 9. Where this document corrects another

Recorded here rather than smoothed over, because each one is a place the code and
the prose disagree.

Items 1 to 5 were found by this audit and have since been **fixed**; the entries
stay because the disagreement is the useful part. Items 6 and 7 are open, and are
limitations rather than defects.

1. **The `tools/call` deadline was 3 s, not 30 s.** FIXED. `connect()` built the
   transport with `buildFetch(server, cfg.connectTimeoutMs)`, so every request on
   the cached connection carried `AbortSignal.timeout(3000)`, tighter than the SDK
   request timeout and therefore binding. It now builds with
   `transportDeadlineMs`, the loosest of the four deadlines. Section 4 above.

2. **There was no periodic catalog refresh.** FIXED. `src/mcp/upstream.ts`'s
   header said *"A background loop refreshes the catalog"* and system-design.md §5
   said the list *"can be up to one refresh interval stale"*, but `refreshAll()`
   ran once at boot and the health loop re-discovered only on recovery — which
   also meant the tool-definition hash could never fire on a healthy server.
   `start()` now runs a second timer on `CATALOG_INTERVAL_MS`. Section 6 above.

3. **`UPSTREAM_CALL_TIMEOUT_MS` / `gateway.callTimeoutMs` did not affect upstream
   tool calls.** FIXED. `call_timeout_ms` is `NOT NULL DEFAULT 30000`, so the `||`
   fallback to the config value could not fire for a registered server. The API's
   zod default now reads `cfg.defaultCallTimeoutMs`, so the chart value is what a
   newly registered server inherits. Section 4 above.

4. **system-design.md §4's tuple-hash example did not collide.** FIXED.
   `["woo","a_b"]` and `["woo-a","b"]` differ under every plausible join, because
   slugs forbid underscores. The principle was right, the demonstrating pair was
   not; it is now `["woo","a-b"]` versus `["woo-a","b"]`, which collide under a
   hyphen join (both `"woo-a-b"`, digest `1cf2e476`). Section 3 above.

5. **`src/agent/chat.ts`'s header comment was stale.** FIXED. It claimed *"No
   vendor SDK, because every candidate provider for a free tier speaks this
   shape"*, which stopped being true when the Anthropic provider was added — and
   that provider is the default, since `LLM_MODEL` defaults to `claude-opus-5-5`
   and `resolveProvider()` infers `anthropic` from the `claude-` prefix.

6. **An upstream reporting its own change is not handled.** OPEN, by choice. No
   `setNotificationHandler` or `onNotification` exists in the gateway, so an
   upstream's own `notifications/tools/list_changed` is ignored and a change is
   instead found by the catalog loop within `CATALOG_INTERVAL_MS`. Section 6
   above.

7. **Upstream cancellation is not propagated.** OPEN.
   `services/woo-mcp/src/tools/index.ts` reads no `AbortSignal`, so a tool keeps
   running after the gateway has given up on it. Bounded at
   `maxPages × wpTimeoutMs` = 150 s of wasted work; the caller already has its
   error. Section 4 above.

None of these broke anything in the deployment as it stood, which is exactly why
they survived: upstream tool sets are fixed in the charts, the demo's slowest tool
call is 246 ms, and the cluster runs one gateway replica. Each would have shown up
only under a load or a topology the project has not had yet. That is the argument
for writing a document like this one against the code rather than from memory.
Three of the five fixed items are invisible to every test in the repo, and were
found by describing the behaviour precisely enough that the gap became obvious.
