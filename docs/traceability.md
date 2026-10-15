# Requirement traceability

Every requirement, where it is implemented, and what proves it. Written so a
reviewer comparing several similar submissions can check completeness without
reading the code first.

Anything not done says **NOT DONE** rather than being left out. A wrong claim
here is worse than an absent one.

## How to read the proof column

Three kinds of evidence, in descending order of strength:

- **E*n*** — assertion *n* of `scripts/verify-e2e.sh`, which runs against the
  live cluster. The key below gives each one's exact label and line. Current
  result: **29 passed, 0 failed**.
- **A named unit test** — quoted exactly, so `--test-name-pattern` finds it.
  71 tests pass: 51 in `services/gateway/test/`, 15 in `services/woo-mcp/test/`.
- **A command** — something a reviewer can run to see the thing for themselves.

```bash
make verify                                   # the 29 assertions (needs a live cluster)
cd services/gateway && npm test               # 51 tests
cd services/woo-mcp && npm test               # 15 tests
make lint                                     # helm lint + render both charts
make netpol-proof                             # the internal-only claim, in three steps

# one named test
cd services/gateway && node --test --experimental-strip-types \
  --test-name-pattern 'identical tool names on different servers do not collide' test/*.test.ts
```

## Key to the 29 assertions

In script order, with the label exactly as the script prints it. There are
deliberately no line numbers here: they went stale the moment an assertion was
inserted, whereas the label is stable and greppable.

The numbering has one failure mode worth stating, because it already happened
once. Inserting an assertion renumbers every later one, and this table was
regenerated from the script without the references in the sections below being
moved with it, so for a while everything from E12 up pointed two assertions too
low. A reader checking "revoking a key takes effect at once" was sent to the
environment-dumping refusal. Both are regenerated together now, by
`scratchpad/fix_traceability.py` in the session that added the 29th assertion,
and the check for it is cheap: pick three rows at random and confirm the label
you land on is about the thing the row claims.

```bash
grep -n 'ok "storefront returns 200' scripts/verify-e2e.sh
```

| | Assertion label |
|---|---|
| E1 | storefront returns 200 to a logged-out visitor, with no Coming Soon splash |
| E2 | products are rendered on the storefront for a logged-out visitor |
| E3 | Cash-on-Delivery checkout created order ${NEW_ORDER} |
| E4 | all ${TOTAL} upstreams report Connected (${SLUGS}) |
| E5 | gateway negotiated BOTH protocol eras across upstreams (${ERAS}) |
| E6 | identical upstream tool names coexist without collision (${ECHO_NAMES}) |
| E7 | upstream credentials are never returned by the API (write-only) |
| E8 | user B sees ${N_TOOLS} tools spanning ${N_SERVERS} servers through one endpoint |
| E9 | tools/list returns cacheScope private, so a shared cache cannot leak one member's list to another |
| E10 | user B asked for today's orders and got ${CNT}, windowed in ${TZ} from ${FROM} |
| E11 | a second upstream answered in the same session, so one prompt can span two servers |
| E12 | a member cannot read upstream URLs, credential state or the unfiltered catalogue |
| E13 | an environment-dumping tool is refused for every role, not merely hidden |
| E14 | a member is refused a write tool, on the CALL and not merely hidden from the list |
| E15 | a revoked key is rejected with 401 on its very next call |
| E16 | disabling a server removed its tools from the aggregated list |
| E17 | calling a disabled server's tool is refused, so a client with a stale list cannot reach it |
| E18 | with one upstream pod deleted, a tool call to a DIFFERENT server still succeeded |
| E19 | the chat agent answered by calling ${TOOLS}, acting as ${ACTING} |
| E20 | one prompt made the agent use two different upstreams (${CROSSTOOLS}) |
| E21 | the agent created a product and it is live on the storefront (${PNAME}) |
| E22 | the agent's ${N_CHAT} calls are in the audit log as actor 'chat', attributed to ${CHAT_WHO} |
| E23 | the dashboard is served at the platform host |
| E24 | /api and /mcp on the same host reach the gateway and refuse anonymous callers (401, 401) |
| E25 | the store's MCP server is NOT reachable from an unrelated namespace (curl code '${PROBE:-000}') |
| E26 | the store's MCP server has no Ingress and no NodePort |
| E27 | the audit log holds ${A_TOTAL} entries, ${A_USERB} attributed to user B (outcomes: ${A_OUTCOMES}) |
| E28 | refused calls are recorded as 'denied', so an attempt is auditable, not just a success |
| E29 | the audit log stores an argument digest, not raw arguments, so it is not a second copy of customer data |

## 1. Kubernetes and Helm

| Requirement | Implemented in | Proof |
|---|---|---|
| WooCommerce store runs on Kubernetes | `charts/store/templates/wordpress.yaml`, `mariadb.yaml`, `services/wordpress/Dockerfile` | E1, E2, E3 |
| Installed by Helm, one release per store in its own namespace | `charts/store/`, `make store-up` (`--create-namespace`) | `make lint`; `helm template store-a charts/store -n store-a -f deploy/values-local.yaml -f deploy/values-secrets.yaml --set store.host=shop.localtest.me` |
| Platform installed by a second chart | `charts/platform/` | `make lint` |
| Readiness and liveness probes on every workload | each template; gateway `charts/platform/templates/gateway.yaml` lines 169–182 | `kubectl get pods -A -l app.kubernetes.io/part-of=urumi-platform -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{range .spec.containers[*]}{.name}={.readinessProbe.httpGet.path}{.readinessProbe.exec.command}{" "}{end}{"\n"}{end}'` — an empty value means a container has none |
| Resource requests and limits on every workload | `charts/*/values.yaml`, `deploy/values-*.yaml` | `kubectl get pods -A -l app.kubernetes.io/part-of=urumi-platform -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{range .spec.containers[*]}{.name}={.resources.limits.memory}{" "}{end}{"\n"}{end}'` |
| Persistent storage for store data | PVCs in `wordpress.yaml` (`wp-content` only), `mariadb.yaml`, `charts/platform/templates/postgres.yaml`; all annotated `helm.sh/resource-policy: keep` | `kubectl get pvc -A`; `make store-down` then `make store-up` keeps the data |
| One public surface, path-routed | `charts/store/templates/ingress.yaml`, `charts/platform/templates/ingress.yaml` (`/mcp`, `/api`, then `/`) | E23, E24 |
| MCP servers internal-only | ClusterIP Services with no Ingress or NodePort, plus `charts/store/templates/networkpolicy.yaml` | E25, E26; `make netpol-proof` |
| Default-deny NetworkPolicy, then minimum pinholes | `charts/store/templates/networkpolicy.yaml`, `charts/platform/templates/networkpolicy.yaml` | E25; `make netpol-proof`; `kubectl -n store-a get networkpolicy` |
| No hardcoded secrets | `make bootstrap` writes gitignored `deploy/values-secrets.yaml`; `store.requireSecrets` / `platform.requireSecrets` in `_helpers.tpl` fail the render; `required()` in `services/gateway/src/config.ts` refuses placeholders at boot | E7; `grep -rn 'REPLACE_ME' deploy/values-secrets.yaml.example`; `helm template charts/platform -n urumi` with no secrets file fails naming the key |
| Namespace guardrails | `charts/store/templates/guardrails.yaml` (ResourceQuota, LimitRange) | `kubectl -n store-a get resourcequota,limitrange` |
| Same charts to a production VPS, configuration only | `deploy/values-prod.yaml`, `deploy/values-platform-prod.yaml`, `deploy/cert-manager-issuer.yaml`, `scripts/vps-install.sh`, [docs/production.md](production.md) | `helm template store-a charts/store -n store-a -f deploy/values-prod.yaml -f <secrets> --set store.host=shop.example.com` renders 25 documents. **Never run on a real VPS** — see Not done |
| Store bootstrap is idempotent and re-runnable | `charts/store/templates/bootstrap-job.yaml` (`hook-delete-policy: before-hook-creation`), `bootstrap-configmap.yaml` (every step guarded) | run `make store-up` twice, then E1–E3 |
| Pod failure does not take the system down | stateless gateway and MCP servers; `charts/platform/templates/gateway.yaml` probe split | E18 |

Known exception, stated rather than hidden: the WordPress container serves as
uid 33 but Apache starts as root to bind port 80. Every other workload sets
`runAsNonRoot`, drops all capabilities, and the gateway and woo-mcp also run
`readOnlyRootFilesystem`.

---

## 2. The WooCommerce MCP server

| Requirement | Implemented in | Proof |
|---|---|---|
| Written here, not an existing server or WooCommerce's own MCP feature | `services/woo-mcp/src/**` | `cat services/woo-mcp/package.json` — three runtime dependencies, no WooCommerce or database client |
| Speaks MCP over Streamable HTTP | `services/woo-mcp/src/index.ts` (`createMcpHandler`, stateless per request) | E4 (it connects), E8 (its tools are listed), E10 (a tool call answers) |
| Both protocol revisions from one endpoint | `services/woo-mcp/src/index.ts`; SDK `@modelcontextprotocol/server` 2.3.1 | E5 (gateway sees both eras in use); for woo specifically: `kubectl -n urumi exec deploy/urumi-platform-postgres -- psql -U urumi -d urumi -c 'select slug, protocol_era from upstream_servers;'` → `woo` is `modern` |
| Exposes products as tools | `services/woo-mcp/src/tools/index.ts` — `list_products` (line 146), `create_product` (222) | E8; `GET /api/tools` |
| Exposes orders as tools | same file — `list_orders` (290), `get_order` (427), `update_order_status` (504) | E10, E14 |
| Reads orders correctly under HPOS | `services/woo-mcp/src/woo/client.ts` — WooCommerce REST v3 only, never SQL | E10 returns a real order; no database driver in `package.json` |
| "Today" is the store's day, not UTC | `services/woo-mcp/src/woo/time.ts`; sent with `dates_are_gmt=true` and explicit statuses | E10 (window reported as `Asia/Kolkata`, from `2026-10-10T18:30Z`), plus `time.test.ts`: `'today in IST starts at 18:30 UTC the previous day'`, `'an order placed at 00:30 IST belongs to that IST day, not the previous UTC day'`, `'an order placed at 23:45 IST is still today, though it is tomorrow in UTC'`, `'a DST zone shifts its offset across the transition'`, `'half-hour and 45-minute offsets are handled'` |
| Authenticates to WooCommerce without hardcoded credentials | Application Password in `secret/store-a-store-mcp-credentials`, generated by `make bootstrap`, registered by the Job's `register-app-password.php`, read as env by `charts/store/templates/woo-mcp.yaml` | the Job's `verify-rest.php` fails the install if auth does not work; E10 exercises the path end to end |
| Application Passwords usable over in-cluster HTTP | one-line mu-plugin in `charts/store/templates/wordpress.yaml` applying `wp_is_application_passwords_available`, plus the `using_application_passwords` network option set in `register-app-password.php` | `kubectl -n store-a exec deploy/store-a-store-wordpress -- ls /var/www/html/wp-content/mu-plugins/`; see [docs/runbook.md](runbook.md) for the 401 path |
| Probes that reflect reality | `services/woo-mcp/src/index.ts` — `/healthz` process-only, `/readyz` authenticates against WooCommerce | `kubectl -n store-a exec deploy/store-a-store-woo-mcp -- wget -qO- localhost:3000/readyz` (or read the pod's Ready condition) |
| A status change is attributable inside WooCommerce | `update_order_status` writes an order note naming the acting gateway user; no-op changes are rejected | **Not covered by `verify-e2e.sh`.** Verified by hand against the live store during the woo-mcp commit (`git log --grep 'five tools over Streamable HTTP'`): `processing → completed` wrote the note and the repeat was refused. Reproduce: call `woo__update_order_status` twice with the same status and read the order notes in wp-admin |
| Customer PII masked for non-admins | `services/woo-mcp/src/tools/index.ts` lines 468–489 (`role` from `authInfo.extra`, default masked) | **Partial.** Masking works and was verified directly against the pod. The gateway does not forward the caller's role upstream (`buildFetch` in `services/gateway/src/mcp/upstream.ts` deletes `authorization` and sets only the upstream credential), so *every* call through the gateway is treated as non-admin and masked. Admin unmasking through the gateway is **NOT DONE** |

---

## 3. The gateway

| Requirement | Implemented in | Proof |
|---|---|---|
| One MCP endpoint aggregating every registered server | `services/gateway/src/mcp/server.ts`, `services/gateway/src/index.ts` (`POST /mcp`) | E8 (31 tools from 4 servers, one URL, one key) |
| At least three upstream servers | `charts/platform/templates/upstreams.yaml` (fx, everything-a, everything-b) plus the store's woo-mcp | E4 names the slugs |
| Register, edit, disable and remove servers | `services/gateway/src/http/api.ts` — `POST /servers` (190), `PATCH /servers/:id` (252), `DELETE /servers/:id` (318); UI in `services/dashboard/src/views/Servers.tsx` | E16, E17 |
| Live status: Connected / Unreachable / Disabled, with a reason | `services/gateway/src/mcp/upstream.ts` (`probe`, `describeUpstreamError`); surfaced as `status` and `statusReason` by `GET /api/servers` | E4; reason strings tabulated in [docs/runbook.md](runbook.md) |
| Three-strike health, so one blip does not flap | `probe()` + `UNHEALTHY_THRESHOLD` (3) and `HEALTH_INTERVAL_MS` (30 s) | `kubectl -n urumi logs deploy/urumi-platform-gateway \| grep 'upstream marked unreachable'` shows `failures` |
| List the tools each server exposes | `GET /api/servers` (tools per server) and `GET /api/tools`; `Servers.tsx` | E8; open the Servers view |
| Route a call to the right upstream | exact-match `Map` lookup in `services/gateway/src/mcp/server.ts`; never a parse of the exposed name | E10, E11; `naming.test.ts`: `'display parsing splits on the FIRST separator'` |
| Two servers may expose the same tool name | `services/gateway/src/mcp/naming.ts` — `<slug>__<tool>`, slug grammar forbids `_` | E6 (`everything-a__echo` and `everything-b__echo` coexist), plus `naming.test.ts`: `'identical tool names on different servers do not collide'`, `'slug grammar forbids underscores, which is what makes the separator unambiguous'`, `'two upstream names that sanitise alike still get distinct exposed names'`, `'an overlong name is truncated with a deterministic hash, not silently cut'`, `'every generated name fits what Anthropic and OpenAI accept'`, `'a dot in an upstream tool name never reaches the exposed name'` |
| A dead upstream does not break the others | `tools/list` served from the Postgres catalogue; `Promise.allSettled` fan-out; readiness ignores upstream health | E18; `charts/platform/templates/gateway.yaml` probe comment |
| Per-user API keys for external clients | `services/gateway/src/auth/keys.ts`; `POST /api/keys` (413), plaintext returned once | E8 uses a minted key; `security.test.ts`: `'a generated key verifies against its stored hash and nothing else'`, `'the stored hash does not contain the key'`, `'a different pepper produces a different hash for the same key'`, `'the lookup prefix is derivable from the presented key'`, `'hashesEqual rejects malformed input instead of comparing empty buffers'` |
| Keys are not recoverable from the database | HMAC-SHA256 with a pepper from a Kubernetes Secret, not bcrypt | same tests; rationale in the header comment of `keys.ts` |
| Upstream credentials encrypted at rest and write-only | `services/gateway/src/crypto/secretbox.ts` (AES-256-GCM); `describeSecret` used by `GET /api/servers` | E7, plus `security.test.ts`: `'a credential round-trips through encryption'`, `'each encryption uses a fresh nonce, so ciphertexts differ'`, `'the wrong key cannot decrypt'`, `'a tampered ciphertext is rejected rather than silently altered'`, `'describeSecret never returns the secret itself'`, `'an absent credential describes as unset'` |
| A client's token is never passed upstream | `buildFetch` in `services/gateway/src/mcp/upstream.ts` deletes `authorization` and `proxy-authorization`, sets `redirect: 'error'` | code is four lines and commented; **no automated test** |
| Admin-supplied upstream URLs cannot be aimed at internal targets | `services/gateway/src/mcp/ssrf.ts` — allowlist, checked on every outbound connection, fails closed on DNS failure | `security.test.ts`: `'in-cluster service names are allowed'`, `'the cloud metadata address is blocked over https, by address'`, `'the cloud metadata address is blocked over plain http too'`, `'metadata.google.internal is blocked by name'`, `'loopback is blocked'`, `'a private address given directly is blocked, with advice'`, `'non-http schemes are blocked'`, `'credentials embedded in the URL are refused'`, `'an external upstream must use https'`, `'an unresolvable name fails closed rather than being assumed safe'` |
| A changed tool definition is withheld pending re-approval | sha256 pin in `naming.ts`; `changed_pending` in `services/gateway/src/db/index.ts` `replaceCatalog`; filtered in `server.ts` `visibleTools` | `naming.test.ts`: `'definition hash is stable under key reordering but changes with content'`. **The withholding itself is not asserted by `verify-e2e.sh`** — reproduce by editing a tool description in `services/fx-mcp/src/index.ts`, rebuilding, and saving the server in the dashboard |
| Untrusted upstream text is sanitised | `sanitiseUpstreamText` in `naming.ts` | `naming.test.ts`: `'upstream text is stripped of ANSI escapes and control characters'`, `'overlong descriptions are truncated'`, `'undefined text stays undefined'` |
| Per-key rate limiting | `services/gateway/src/http/ratelimit.ts` | **No test and no e2e assertion.** In-process fixed window; with N replicas the effective limit is N times `rateLimitPerMinute`, stated in `deploy/values-platform-prod.yaml` and the module header |
| Host and Origin validation | `requireAllowedHostAndOrigin` in `services/gateway/src/http/auth.ts` (421 on a foreign Host, 403 on a foreign Origin) | `grep -n allowedHosts deploy/values-platform-prod.yaml` — the HOST allowlist is pinned in production and empty locally because Traefik already matches the host; the ORIGIN check needs no allowlist, since an Origin must be same-origin with the Host it addresses, and Traefik does not look at Origin at all |
| `tools/list` is spec-correct for the 2026 revision | `services/gateway/src/mcp/server.ts` (`cacheScope`, `ttlMs`) | E9 |
| Live `tools/list_changed` on admin changes | `notifyToolsChanged` in `server.ts`, called from the API handlers | E16 asserts the *effect* (tools gone from the list). The push itself is not asserted. With more than one replica only the replica holding a client's `subscriptions/listen` stream notifies it, because the event bus is in-process — a stale list, never a wrong answer, since E17 shows the call is refused anyway. A Postgres `LISTEN/NOTIFY` bus is **NOT DONE** |
| Upstream-initiated `tools/list_changed` is followed | — | **NOT DONE.** The gateway refreshes a catalogue at boot, on recovery, and when an admin saves a server (`PATCH /api/servers/:id` triggers probe + refresh). It does not subscribe to upstream notifications |

---

## 4. Team and access

| Requirement | Implemented in | Proof |
|---|---|---|
| Team members with accounts | `users` table in `services/gateway/src/db/schema.sql`; `POST /api/members` (362); `services/dashboard/src/views/Team.tsx` | E8 and E10 run as `userb@urumi.local`, created by the script |
| Passwords stored safely | `services/gateway/src/auth/password.ts` — scrypt, N=2^17, r=8, p=1, parameters stored with the hash | read the module; **no unit test** |
| Two roles, admin and member | `Role` in `services/gateway/src/config.ts`; `requireAdmin` in `services/gateway/src/http/api.ts` | E14; `curl` any `/api/servers` write as a member → 403 |
| Member default is read-only | `seed()` in `services/gateway/src/index.ts` denies every write tool to members on first boot | E14 |
| Per-tool permissions on top of roles | `services/gateway/src/auth/policy.ts`; `tool_policies` table; `POST /api/policies`; the Permissions panel in `Team.tsx` | `security.test.ts`: `'with no rules everything is allowed'`, `'a tool-level deny blocks that tool for that role only'`, `'a server-level deny blocks every tool from that server'`, `'a tool-level allow overrides a server-level deny'`, `'deny wins over allow at the same level'`, `'a denial carries a reason the caller can be shown'`, `'filter uses the same decision as evaluate'`, `'write tools are recognised regardless of which server they came from'` |
| A hidden tool is also a refused tool | the same decision applied in `tools/list` and `tools/call` (`server.ts`) | E14 — refused **on the call**, which is the point |
| Each member gets their own key; one URL for everything | `POST /api/keys`; `services/dashboard/src/views/Keys.tsx` shows the plaintext once with client snippets | E8; the Claude Code / Cursor / Inspector snippets in [README.md](../README.md) |
| Revoking a key takes effect at once | `POST /api/keys/:id/revoke`; authentication reads `revoked_at` on every request with no cached decision | E15 (401 on the very next call) |
| Members see only their own keys and audit entries | scope checks in `GET /api/keys` (398) and `GET /api/audit` (472) | read those two handlers; **not asserted by the e2e script** |
| Audit log of every tool call | `audit_log` table; written by `server.ts` `finish()` | E27 |
| Denials audited, not only successes | `outcome` is one of `success`, `error`, `timeout`, `denied` | E28 |
| Audit log is not a second copy of customer data | `arg_digest` only, computed in `server.ts` | E29 |
| Calls attributed to the right person | `user_email`, `api_key_id`, `actor` columns | E27, E22 |

---

## 5. The chat agent

| Requirement | Implemented in | Proof |
|---|---|---|
| A dashboard chat that answers from store data | `services/gateway/src/agent/chat.ts`, `anthropic.ts`; `POST /api/chat` in `services/gateway/src/index.ts`; `services/dashboard/src/views/Chat.tsx` | E19 |
| It uses the gateway's tools, with no second permission path | the agent connects to the gateway's **own** `/mcp` as an MCP client carrying the user's session cookie (`index.ts`, the `/api/chat` handler) | E19 (`actingAs` is the logged-in user), E22 (its calls are in the audit log as `actor='chat'` attributed to that user) |
| One prompt can need tools from two different servers | model-driven; nothing hardcoded | E20 — "What was today's order revenue converted to EUR?" used `woo` then `fx` |
| Show which tools were called | `invocations` in the `/api/chat` response (tool, arguments, duration, outcome); rendered inline by `Chat.tsx` | E19 reads that field; open the Chat view |
| A member cannot use the agent to exceed their role | the agent is just another MCP client, so policy applies unchanged | E14 covers the shared code path. **The agent-specific case is not separately asserted** — reproduce by signing in as the member and asking it to create a product |
| Provider is configuration, not code | `services/gateway/src/config.ts` (`resolveProvider`, inferred from the model name); `llm.*` in the platform values | `grep -n 'llm:' -A6 deploy/values-platform-local.yaml`; `agent.test.ts`: `'gateway tool names already satisfy the Anthropic tool-name rule'` |
| Schemas survive a non-Anthropic provider | `services/gateway/src/agent/schema.ts` | `agent.test.ts`: `'a JSON Schema keyword that function-calling APIs reject is removed'`, `'anyOf collapses to its first object branch rather than being dropped'`, `'nested properties and array items are cleaned recursively'`, `'a non-object schema degrades to an object schema instead of throwing'`, `'cleanup terminates on a deeply nested schema'` |
| Missing or wrong model key fails legibly | `chat.ts` (`configured`), `anthropic.ts` (`describeAnthropicError`) | `kubectl -n urumi logs deploy/urumi-platform-gateway \| grep 'gateway listening'` reports `llmConfigured`; messages and fixes in [docs/runbook.md](runbook.md) |
| Confirmation before a consequential write | — | **NOT DONE.** Planned (PLAN.md §9) and not built. A member is denied write tools outright; an admin's agent can call `woo__update_order_status` with no extra confirmation step |
| Follow-up questions can reference an earlier tool result | — | **NOT DONE.** History is turns only; intermediate tool exchanges stay server-side. Sending partial exchanges back would be malformed, so the fix is server-side session storage |

---

## 6. Definition of done, as a flow

The order a reviewer would walk it in. `make verify` runs all of it in about a
minute and prints a pass/fail table.

| Step | Proof |
|---|---|
| A fresh install produces a storefront a logged-out visitor can use | E1, E2 |
| A real order is placed and paid Cash on Delivery | E3 (`scripts/checkout-cod.sh`, Store API with a cart token — no browser needed) |
| Three or more MCP servers are registered and all report Connected | E4 |
| The gateway serves both MCP protocol eras from one codebase | E5 |
| Two servers with an identical tool name coexist | E6 |
| A team member pastes one URL and one key into an external client and sees every tool | E8, E9 |
| Asking for today's orders returns the right answer in the store's timezone | E10 |
| One session spans two different upstreams | E11 |
| The chat agent answers from the store, as the logged-in user | E19 |
| The agent creates a product with a name and price, and it appears on the storefront | E21 (checked in public storefront HTML fetched with no cookie, not by trusting the tool's reply) |
| One prompt makes the agent use two upstreams | E20 |
| A member is refused a write tool on the call | E14 |
| An admin disables a server; its tools disappear and calls to them are refused | E16, E17 |
| A revoked key fails on its next call | E15 |
| One upstream pod dies and the others keep working | E18 |
| The MCP servers are unreachable from outside and from an unrelated namespace | E25, E26, `make netpol-proof` |
| Upstream credentials never leave the server | E7 |
| Everything is attributed, including refusals, without storing customer data | E22, E27, E28, E29 |
| The dashboard and the gateway share one host | E23, E24 |

What `make verify` does **not** cover, so it is not mistaken for coverage: the
order note written by a status change, the no-op status rejection, PII masking,
rate limiting, the definition-change withholding, member-scoped audit and key
listing, and anything on a real VPS. Each is listed above with how to check it
by hand.

---

## 6b. The multi-store bonus

Implemented and verified by hand on the live cluster, not by `make verify`; see
section 7 for why. Each row is the brief's own wording.

| Requirement | Where it is | How it was shown |
| --- | --- | --- |
| Create and delete stores from the dashboard | [Stores.tsx](../services/dashboard/src/views/Stores.tsx); `GET/POST /api/stores`, `DELETE /api/stores/:id` in [api.ts](../services/gateway/src/http/api.ts) | a store created from the form reached Ready in ~90 s; deleting it removed everything in 24 s |
| Status Provisioning / Ready / Failed, URL and created time | the `stores` table's state machine in [schema.sql](../services/gateway/src/db/schema.sql); `storeView()` | all four states observed, including Failed with a reason on a provisioning timeout |
| Several stores at once | `KeyedLock` in [provisioner.ts](../services/gateway/src/stores/provisioner.ts) | unit tested: same store serialised, different stores parallel. Helm takes no lock of its own, so this is the caller's job |
| Kubernetes-native, own namespace, database, Secrets, volumes, Ingress host | `helm upgrade --install` of **the same `charts/store`**, shipped in the gateway image | `kubectl -n store-bee get pods,pvc,secret,ingress` showed its own of each |
| Automatic MCP registration | `install()` creates the upstream row when the release is up | `bee` appeared as Connected with no manual step |
| Tool names say which store | the store slug **is** its MCP slug | tools appeared as `bee__list_orders`, `bee__create_product`, … |
| Clean teardown | `uninstall()`: registration, then release, then namespace | tools 5 → 0, registration gone, namespace NotFound, 0 volumes left |
| Isolation, shown with NetworkPolicies | the chart's per-namespace policies | store-bee's MCP pod blocked from store-a's database **and** WordPress |
| ResourceQuota and LimitRange per namespace | [guardrails.yaml](../charts/store/templates/guardrails.yaml), enabled for provisioned stores | both present in `store-bee`; the first store leaves them off deliberately |
| A maximum number of stores per user | `stores.maxPerUser`, counted in `countStoresByOwner` | 409 with the limit named in the message |
| A provisioning timeout | `stores.timeoutMs`, enforced against the stored `started_at` | observed firing: a store failed with "exceeded the 900s provisioning timeout" |
| Creating a store is safe to retry | `helm upgrade --install`, plus secrets derived rather than random | a retry after a failure converged; derivation is unit tested |
| A provisioner restart completes or fails cleanly | `reconcile()` on boot | the gateway was killed mid-provision; it resumed and the store reached Ready 60 s later |
| **The bonus test:** compare today's orders across two stores, then delete one | the agent, unchanged | one prompt used `woo__list_orders` and `bee__list_orders`; after deletion the agent could no longer reach it |

Four bugs were found doing this, three of them unreachable by normal use. They
are listed in [STATUS.md](../STATUS.md) and the reasoning is in
[docs/testing.md](testing.md).

The security cost of the feature is a ClusterRole that can create and delete
namespaces, which is why it is off by default. Its exact verbs, what is
deliberately withheld, and the blast radius if the gateway is compromised are in
[docs/threat-model.md](threat-model.md) section 5b.

---

## 7. Not done

| Item | State |
|---|---|
| Deployment on a real VPS | **NOT DONE.** `deploy/values-prod.yaml`, `deploy/values-platform-prod.yaml`, `scripts/vps-install.sh`, `deploy/cert-manager-issuer.yaml` and [docs/production.md](production.md) exist, and both charts render against the production values. None of it has been run on a VPS, and no public URL or TLS certificate exists |
| Agent eval harness | **NOT DONE.** `scripts/evals/` is an empty directory. Planned in PLAN.md §12.2 |
| Demo video | **NOT RECORDED.** The script is written: [docs/demo-script.md](demo-script.md) |
| Admin unmasking of customer PII through the gateway | **NOT DONE.** See section 2 |
| Confirmation before consequential agent writes | **NOT DONE.** See section 5 |
| Cluster-wide rate limiting | **NOT DONE.** Per replica only; the consequence is stated in the production values |
| Cross-replica `tools/list_changed` | **NOT DONE.** In-process event bus; stale list, never a wrong answer |
| Upstream `tools/list_changed` subscription | **NOT DONE.** Catalogue refreshes on boot, recovery, admin save and a 5-minute loop |
| An automated assertion for store provisioning | **NOT DONE.** Covered by unit tests and the walkthrough in [docs/demo-script.md](demo-script.md) §10b. Creating a store costs minutes and leaves a namespace behind on failure, so `make verify` does not do it |
| Two stores provisioning simultaneously, for real | **NOT DONE.** The keyed lock that permits it is unit tested; the cluster case has not been run |
| Metrics endpoint | **NOT DONE.** `/healthz` and `/readyz` plus structured logs; no Prometheus endpoint |
| Automated backups | **NOT DONE.** The `pg_dump` and `mariadb-dump` commands are in [docs/production.md](production.md); nothing schedules them |
| Outbound email from the store | **BROKEN BY OMISSION.** No sendmail in the container, so WooCommerce records "Could not instantiate mail function" in the order notes. Mailpit would fix it |
| WordPress fully non-root | **NOT DONE.** Apache starts as root to bind port 80 and serves as uid 33. Documented exception |

Two more limits that are properties of the environment rather than gaps:

- `kubectl port-forward` and `kubectl exec` bypass NetworkPolicy, because they
  go through the API server to the kubelet rather than the pod network. That is
  how `verify-e2e.sh` reaches the gateway. It means cluster credentials are
  equivalent to full access.
- Kubernetes Secrets are base64 in etcd unless the cluster configures encryption
  at rest. On single-node k3s, etcd is a file on the host, so host access is
  Secret access.

---

## Documents

The brief names several documents. What exists is on disk, so check rather than
trust this list:

```bash
ls docs/
```

At the time of writing: [production.md](production.md),
[demo-script.md](demo-script.md), [runbook.md](runbook.md) and this file, plus
[README.md](../README.md) (setup and how to drive it), [STATUS.md](../STATUS.md)
(verified versus not done) and [PLAN.md](../PLAN.md) (the original design and
the research findings that invalidated the obvious approach). The README links
the system-design, MCP-internals and threat-model documents; if a link there
404s, that document is not written yet.

`git log --format=%s%n%b` is the fullest record of why each decision was made
and which bugs were found by running the thing.
