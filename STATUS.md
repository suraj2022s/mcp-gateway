# Status

Honest state of the build. Updated 2026-10-12.

Nothing is marked done unless it was verified against the live cluster. Where a
thing is unproven, it says so.

## One command proves it

```
make verify          # scripts/verify-e2e.sh
```

Latest run: **29 passed, 0 failed** against a live k3d cluster running the same
k3s version as the VPS target (v1.37.1).

| Area | What passes |
|---|---|
| Store | storefront public to a logged-out visitor, products rendered, real Cash-on-Delivery order placed through the Store API |
| Gateway | 4 upstreams registered and Connected; both MCP protocol eras negotiated from one codebase; identical tool names coexist; credentials never returned by the API |
| External client | user B sees 31 tools from 4 servers with one URL and one key; `cacheScope: private`; today's orders correct in the store timezone; a second upstream answers in the same session |
| Team and control | member refused a write tool on the call; revoked key rejected 401 on the next call; disabling a server removes its tools and refuses calls to them; deleting one upstream pod leaves other servers working |
| Chat agent | answers by calling `woo__list_orders` as the logged-in user; one prompt makes it use two different upstreams; its calls land in the audit log as `actor=chat` attributed to that user |
| Dashboard | served at the platform host; `/api` and `/mcp` on the same host reach the gateway and refuse anonymous callers |
| Isolation | the store's MCP server unreachable from an unrelated namespace, and has no Ingress and no NodePort |
| Audit | calls attributed to the right user; denials recorded, not just successes; argument digest stored rather than raw arguments |

Unit tests: **183 passing** (168 gateway, 15 woo-mcp). All four services typecheck
clean and the dashboard builds for production.

Four more layers run outside `make verify`:

```
make check-docs          # the traceability key still matches the suite
make lint                # both charts render, and 186 manifest invariants hold
make verify-cold-start   # the gateway seeds itself from an EMPTY database
```

| Layer | Result |
|---|---|
| Brief deliverables present | 66 of 66 |
| Manifest invariants, 4 renders including production values | 186 passed |
| Fresh clone in a scrubbed environment | 43 passed |
| Cold start from an empty database | 11 passed |
| Two gateway replicas | 9 passed |
| Documentation consistency | traceability key matches the suite |

`GET /metrics` on the gateway serves tool calls by server and outcome, a latency
histogram per server, upstream up/down with its reason, consecutive probe
failures and catalogue size. Read from the audit log rather than counted in
memory, so the numbers survive a restart and agree whichever replica answers.

## The multi-store bonus

**Implemented and verified on the live cluster**, off by default
(`stores.enabled=true` turns it on, which is also what creates the ServiceAccount
that can manage namespaces). See the stand-out list in
[README.md](README.md#bonus-and-stand-out-items) for the requirement-by-requirement
table.

Verified by hand, not by the suite: a store provisioned from the dashboard in
about 90 seconds, reached Ready, registered its own MCP server, and its tools
appeared as `bee__list_orders` and so on. One prompt made the chat agent compare
today's orders across **both** stores, calling `woo__list_orders` and
`bee__list_orders`. Deleting it removed its tools, its registration, its
namespace, its volumes and its Helm release in 24 seconds, after which the agent
could no longer reach it. A provisioned store's MCP pod is blocked from another
store's database and WordPress. Killing the gateway mid-provision and letting it
restart produced a store that reconciled and reached Ready 60 seconds later.

Four bugs were found by doing that, three of which no amount of normal use would
have reached:

1. The bootstrap Job, as a Helm `post-install` hook, **deadlocked** against
   woo-mcp's readiness probe on the first install of a brand new store. It is an
   ordinary resource now. This also affected a from-scratch install of the first
   store, so it was not bonus-only.
2. A killed provisioner leaves the Helm release in `pending-install`, which
   refuses every retry. The reconciler clears it.
3. The bootstrap script was not idempotent against a half-installed plugin
   directory left in a surviving volume.
4. The gateway's egress NetworkPolicy has to allow the API server's **endpoint**
   address, not its Service ClusterIP, because a policy is matched after
   kube-proxy rewrites the destination.

### Not done in the bonus

- **No automated assertion in `make verify`.** Creating a store costs minutes and
  leaves a namespace behind on failure, so it is covered by unit tests and a
  scripted walkthrough instead.
- **Concurrency is tested at the lock, not in the cluster.** Two stores
  provisioning simultaneously is a unit test of the keyed lock; it has not been
  run for real.
- **Soft tenancy only.** Stores are isolated by namespace and NetworkPolicy, not
  by kernel or control plane. They share a node and an API server. See
  [docs/threat-model.md](docs/threat-model.md) section 5b for the blast radius of
  the ClusterRole this feature needs.

## All four layers work

- **Store.** WordPress, WooCommerce 11.2.1, MariaDB, persistent storage, and an
  idempotent bootstrap Job that proves its own REST credential before exiting.
- **WooCommerce MCP server.** Five tools over Streamable HTTP, both protocol
  eras, PII masked for non-admins, no-op status changes rejected, and order
  notes attributing agent actions back into WooCommerce itself.
- **Gateway.** Tool aggregation and routing, per-user hashed API keys, two roles
  plus per-tool policy, audit log, upstream health with three-strike thresholds,
  per-key rate limiting, SSRF guard, encrypted upstream credentials.
- **Dashboard and chat agent.** Seven views covering every user story. The agent
  connects to the gateway's own MCP endpoint as the logged-in user, so there is
  no second permission path, and it is verified against Claude Opus 5.5.
- **Three upstreams**, as required: the WooCommerce server, a self-written
  currency server that requires a bearer token, and the official reference
  server run twice to demonstrate the collision scheme.
- **Kubernetes.** Two Helm charts, probes and resource limits on every workload,
  default-deny NetworkPolicies, no hardcoded secrets.

## Not done yet

- **VPS deployment.** `values-prod.yaml`, the k3s install script and
  cert-manager TLS are not written. This is the next piece of work.
- **Documents.** README is written. The system design, MCP internals and threat
  model documents the brief names are still outstanding; the reasoning exists in
  code comments and commit messages but has not been collected.
- **Multi-store bonus.** Not started, and gated behind the above.
- **Demo video.** Not recorded.

## Known issues and accepted limitations

- **Outbound email fails in the store pod** (`Could not instantiate mail
  function`), because there is no sendmail in the container. WooCommerce records
  the failure in the order notes. Harmless for the demo; Mailpit would make the
  emails visible and is a small change.
- **WordPress serves as uid 33 but Apache starts as root** to bind port 80.
  Moving it to 8080 to run fully non-root is possible and not done, so this is a
  documented exception rather than a silent one.
- **Rate limiting is per replica, not cluster-wide.** With N gateway replicas the
  effective limit is N times the configured one. A shared Redis bucket would fix
  it; the honest statement is here rather than a pretence otherwise.
- **`kubectl port-forward` and `kubectl exec` bypass NetworkPolicy**, because
  they go through the API server to the kubelet rather than across the pod
  network. That is how the verification script reaches the gateway. It means
  cluster credentials are equivalent to full access, which the threat model
  treats as such rather than claiming otherwise.
- **The reference upstream is fetched with npx at container start**, so its pod
  needs egress on first boot. It is granted only 443, holds no Secret, and its
  environment-dumping and URL-fetching tools are denied by policy.
- **Two checks need working internet, and fail loudly without it.** The chat
  agent calls the Anthropic API, and the two `everything` upstreams run the
  reference MCP server by fetching its package with `npx` at container start.
  So on a degraded network the chat assertions fail and, if the suite's
  pod-kill test has just restarted `everything-a`, that pod cannot come back
  either and the "all upstreams Connected" assertion fails with it. Both are
  environmental. The gateway, the store, the WooCommerce MCP server, `fx` and
  every isolation, policy and audit check run entirely offline.
- **A cancelled tool call keeps running inside woo-mcp.** The gateway aborts its
  own request, but `services/woo-mcp/src/tools/index.ts` reads no AbortSignal,
  so a paginating `list_orders` runs to completion regardless, bounded at
  `maxPages x wpTimeoutMs`. Wasted work, not a correctness problem, and the
  client already has its error.
- **The gateway does not subscribe to an upstream's own list_changed.** A tool
  change on a healthy upstream is picked up by the catalog loop within
  `CATALOG_INTERVAL_MS` (5 minutes by default) rather than immediately.
- **The chat agent's history is turns only.** Intermediate tool exchanges stay on
  the server, so a follow-up question cannot reference a specific earlier tool
  result by name. Sending partial tool exchanges back would be malformed, so the
  fix is server-side session storage rather than a client change.
- **WSL tears down its distro when the last process exits**, stopping Docker and
  the cluster with it, so a keepalive process is required locally. Kernel
  `uptime` does not reveal this because WSL2 shares one VM kernel across distros.
- **The WSL clock can jump** after the host sleeps, which made Kubernetes object
  ages read hours wrong during development. It resynced on its own. Relevant
  because OAuth 1.0a would have been sensitive to it, which is one more reason
  the store auth does not use it.
