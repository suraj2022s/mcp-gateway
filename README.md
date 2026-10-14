# Urumi — WooCommerce hosting with a team MCP gateway on Kubernetes

[![checks](https://github.com/suraj2022s/urumi-mcp-gateway/actions/workflows/checks.yml/badge.svg)](https://github.com/suraj2022s/urumi-mcp-gateway/actions/workflows/checks.yml)

A WooCommerce store, an MCP server written from scratch that exposes its products
and orders as tools, a gateway that aggregates every registered MCP server behind
one endpoint, and a dashboard with a chat agent that uses those tools.

Everything runs in Kubernetes. The same Helm charts install locally and on a k3s
VPS; only values differ.

```
make bootstrap && make cluster-up && make images && make store-up && make platform-up && make verify
```

The last command asserts every requirement against the live cluster and prints a
pass/fail table. The current result is **29 passed, 0 failed**.

---

## What is here

| Layer | Where | State |
|---|---|---|
| WooCommerce store on Kubernetes | [charts/store/](charts/store/), [services/wordpress/](services/wordpress/) | working |
| WooCommerce MCP server (written here, not installed) | [services/woo-mcp/](services/woo-mcp/) | working |
| Gateway, aggregating every upstream behind one MCP endpoint | [services/gateway/](services/gateway/) | working |
| React dashboard | [services/dashboard/](services/dashboard/) | working |
| Chat agent, acting as the logged-in user | [services/gateway/src/agent/](services/gateway/src/agent/) | working |
| Two further upstreams, so three in total | [services/fx-mcp/](services/fx-mcp/), [charts/platform/](charts/platform/) | working |

### The documents

Start with whichever matches what you want to check.

| Document | What it is for |
| --- | --- |
| [requirement traceability](docs/traceability.md) | Every requirement in the brief, mapped to the code that implements it and the command that proves it. Start here to grade against the brief. |
| [system design and tradeoffs](docs/system-design.md) | The architecture, and what was given up for what. |
| [MCP internals](docs/mcp-internals.md) | One tool call traced end to end through both protocol eras, plus the five places writing it found the code and the prose disagreeing. |
| [threat model](docs/threat-model.md) | Trust boundaries, the controls on each, and what is deliberately out of scope. |
| [runbook](docs/runbook.md) | Operating it: what breaks, how it looks when it breaks, and what to do. |
| [production and VPS](docs/production.md) | The same charts on a k3s VPS, with TLS. |
| [demo script](docs/demo-script.md) | The walkthrough, in order, with the commands. |
| [testing](docs/testing.md) | The five test layers, and the bug each one exists because of. |

The brief's list of attempted bonus and stand-out items, with what is only
partly done and what was skipped, is in [Bonus and stand-out
items](#bonus-and-stand-out-items) below.

[STATUS.md](STATUS.md) is the honest status, including what is **not** done.

---

## Local setup

### What you need

- Docker, and a Linux shell. On Windows that means WSL2 with Docker Engine
  inside it; Docker Desktop is not required.
- `kubectl`, `helm` (3.12 or newer, tested on 3.22) and `k3d` (tested on 5.9).
  They do not need root: see [tools without sudo](#installing-the-tools-without-sudo).
- About 4 GB of RAM free for the cluster.
- Node 22 only if you want to run the services outside containers. The images
  build their own.

### On Windows, keep WSL alive first

WSL shuts the distribution down when its last process exits, which stops Docker
and takes any running cluster with it. Each `wsl.exe … <command>` would otherwise
be a fresh boot. Hold it open before you start:

```bash
# Leave this running in its own terminal, or keep any WSL shell open.
wsl.exe -d Ubuntu --exec sleep infinity
```

Kernel `uptime` will not reveal the problem, because WSL2 shares one VM kernel
across distributions. The symptom is a cluster that was healthy a minute ago
answering nothing.

### Bring it up

```bash
# 1. Generate every secret once. Writes deploy/values-secrets.yaml, which is
#    gitignored. It prints the WordPress and dashboard admin passwords.
make bootstrap

# 2. Create the local cluster. k3s v1.37.1, the same version as the VPS target,
#    with its bundled Traefik as the ingress controller.
make cluster-up

# 3. Build the images and load them into the cluster.
#    The WordPress image downloads WooCommerce, so it is skipped unless asked for.
WITH_WORDPRESS=true make images

# 4. The store: WordPress, MariaDB, the Woo MCP server, and a bootstrap Job that
#    installs and configures WooCommerce.
make store-up

# 5. The platform: gateway, Postgres, dashboard, and the extra upstreams.
make platform-up

# 6. Prove it works.
make verify
```

Then open:

| | URL | Credentials |
|---|---|---|
| Storefront | http://shop.localtest.me:8080 | — |
| WooCommerce admin | http://shop.localtest.me:8080/wp-admin | `admin` / from `make bootstrap` |
| Dashboard | http://app.localtest.me:8080 | `admin@urumi.local` / from `make bootstrap` |
| MCP endpoint | http://app.localtest.me:8080/mcp | your API key |

### The local domain approach

`*.localtest.me` is real public DNS that resolves to `127.0.0.1`. No hosts-file
edit, and it works for browsers and for `curl` alike, which `*.localhost` does
not: browsers resolve that but `getaddrinfo` generally does not, so a healthcheck
that works in Chrome fails in a shell script.

`k3d` publishes the cluster load balancer on host port 8080, and WSL2 forwards
localhost from Windows into the distribution. Verified on this machine: a Windows
browser reaches a pod through the Ingress in 8 to 43 ms with nothing added to
`hosts`.

Two things worth knowing. The port is part of the hostname as far as WordPress is
concerned, so `WP_HOME` carries `:8080`; drop it and WordPress issues canonical
redirects that break assets and the REST API. And a local resolver may synthesise
a NAT64 `AAAA` record for these names which does not connect; the stack falls
back to IPv4 immediately, but if a name ever stalls, that is why, and a hosts
entry fixes it. For a recorded demo, adding hosts entries removes the DNS from
the equation entirely.

### Installing the tools without sudo

All three are single binaries and install into your home directory:

```bash
mkdir -p ~/.local/bin && export PATH="$HOME/.local/bin:$PATH"

curl -sSLo ~/.local/bin/kubectl "https://dl.k8s.io/release/v1.37.1/bin/linux/amd64/kubectl"
chmod +x ~/.local/bin/kubectl

curl -sSLo /tmp/helm.tgz https://get.helm.sh/helm-v3.22.0-linux-amd64.tar.gz
tar -xzf /tmp/helm.tgz -C /tmp && install -m 0755 /tmp/linux-amd64/helm ~/.local/bin/helm

curl -sSLo ~/.local/bin/k3d https://github.com/k3d-io/k3d/releases/download/v5.9.0/k3d-linux-amd64
chmod +x ~/.local/bin/k3d
```

Add `export PATH="$HOME/.local/bin:$PATH"` to your shell profile.

---

## How to drive it

### Place an order

Through the browser, which is what the demo shows:

1. Open http://shop.localtest.me:8080 — the shop page is the front page.
2. Add a product to the cart, go to checkout.
3. Fill the address, choose **Cash on delivery**, place the order.
4. Confirm it at http://shop.localtest.me:8080/wp-admin → WooCommerce → Orders.

Or scripted, which is what CI and the pre-demo check use:

```bash
scripts/checkout-cod.sh
# ==> ORDER PLACED
#     order_id: 17
#     status:   processing
```

It uses the WooCommerce Store API with a cart token, so no browser or session is
needed.

### Connect an external MCP client

Sign in to the dashboard, open **API keys**, and generate one. The plaintext is
shown exactly once, with the client snippets pre-filled.

```bash
claude mcp add --transport http urumi http://app.localtest.me:8080/mcp \
  --header "Authorization: Bearer urumi_…"
```

Cursor, in `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "urumi": {
      "url": "http://app.localtest.me:8080/mcp",
      "headers": { "Authorization": "Bearer urumi_…" }
    }
  }
}
```

MCP Inspector, which is the quickest way to see the aggregated catalogue:

```bash
npx @modelcontextprotocol/inspector --cli http://app.localtest.me:8080/mcp \
  --transport http --header "Authorization: Bearer urumi_…" --method tools/list
```

One URL and one key gets every tool from every enabled server. The upstream
servers' own credentials are never needed and cannot be read.

### Use the chat agent

Set a model key before `make platform-up`, in `deploy/values-secrets.yaml`:

```yaml
  llmApiKey: "sk-ant-…"
```

For Claude that is an API key from **console.anthropic.com**. A Claude.ai
subscription does not include API access; it is billed separately. The provider
is inferred from the model name, so a Gemini or Groq key works by changing
`llm.model` instead.

Then open the dashboard's **Chat** view and ask:

- *How many orders came in today, and what is the total revenue?*
- *What was today's order revenue converted to EUR?* — this one needs two
  different upstream servers, and the model chains them itself.
- *Create a product called Brass Table Lamp priced at 2499.* — refused for a
  member, allowed for an admin.

Every tool call it makes is shown with its arguments, duration and outcome, and
appears in the audit log under your name.

---

## Production, on a VPS

Same charts, different values. See [docs/production.md](docs/production.md) for
the full path; in outline:

```bash
curl -sfL https://get.k3s.io | INSTALL_K3S_VERSION=v1.37.1+k3s1 \
  INSTALL_K3S_EXEC="server --write-kubeconfig-mode 0644 --tls-san <your-ip>" sh -

helm upgrade --install store-a charts/store -n store-a --create-namespace \
  -f deploy/values-prod.yaml -f deploy/values-secrets.yaml \
  --set store.host=shop.example.com

helm upgrade --install urumi charts/platform -n urumi --create-namespace \
  -f deploy/values-platform-prod.yaml -f deploy/values-secrets.yaml \
  --set host=app.example.com
```

What changes between local and production is only: the ingress hosts, TLS on,
replica counts, resource sizes, the log level, the image registry and pull
policy, the Host-header allowlist, and cookie security. Nothing structural. k3s
bundles the same Traefik that k3d does, which is the reason one set of plain
`Ingress` manifests serves both.

---

## Bonus and stand-out items

The brief asks for a list of which optional items were attempted and where to
find them. This is that list, including the four that were not attempted and the
places where an item is only partly done.

### Attempted: the bonus section, and all nine stand-out items

Done and verified on the live cluster: **2** tool permissions, **3** OAuth,
**4** handling many tools, **5** hosted servers by image, **6** security
hardening, **7** scaling, **8** observability, **9** upgrades and rollback.
**1** VPS deployment is prepared and renders clean against the production values
but has not run on a real server, because that needs one.

**The multi-store provisioning bonus.** Off by default; turn it on with
`stores.enabled=true` in the platform values, which is also what creates the
ServiceAccount that can manage namespaces.

| Requirement | Where |
| --- | --- |
| Create and delete from the dashboard, with Provisioning / Ready / Failed, URL and created time | [Stores.tsx](services/dashboard/src/views/Stores.tsx), `/api/stores` in [api.ts](services/gateway/src/http/api.ts) |
| Several at once | a keyed lock in [provisioner.ts](services/gateway/src/stores/provisioner.ts): parallel across stores, serial within one, because Helm takes no lock of its own |
| Kubernetes-native, own namespace, database, Secrets, volumes and Ingress host | `helm upgrade --install` of **the same `charts/store`** that installs the first store, shipped inside the gateway image |
| Automatic MCP registration, with tool names that say which store | the store's slug *is* its MCP slug, so its tools are `<slug>__list_orders` |
| Clean teardown | registration first, then the release, then the namespace, which takes the Secrets and volumes with it |
| Isolation | the chart's per-namespace NetworkPolicies; a provisioned store's MCP pod cannot reach another store's database or WordPress |
| Guardrails | ResourceQuota and LimitRange per namespace, `stores.maxPerUser`, and a provisioning timeout enforced against a stored timestamp rather than an in-process timer |
| Recovery | `reconcile()` on boot resumes or fails anything left mid-transition; `helm upgrade --install` makes a retry converge |

Three things worth knowing, each found by testing rather than by reading:

- **Per-store secrets are derived, not random.** All twelve values the chart needs
  come from an HMAC of the platform key and the store slug. Random values would
  break a retry: the second attempt would hand MariaDB a new root password while
  its data directory still held the one it was initialised with.
- **The bootstrap Job is an ordinary resource, not a Helm hook.** As a
  `post-install` hook it deadlocked, because Helm runs post-install hooks only
  after `--wait` is satisfied, and woo-mcp cannot pass its readiness probe until
  the bootstrap has configured WooCommerce. That bug only ever affected the FIRST
  install of a brand new store, which is why creating one finally surfaced it.
- **A killed provisioner leaves the Helm release locked.** Helm records a
  `pending-install` state that refuses every later attempt, so the reconciler
  clears it before retrying.

Not covered: nothing here runs on more than one node's worth of stores, and the
cluster is soft multi-tenancy. Two stores are isolated from each other at the
network and namespace level, but they share an API server and a kernel.

**1. Production-like VPS deployment.** Prepared and render-verified, not run on a
real server. The same two charts, driven by
[deploy/values-prod.yaml](deploy/values-prod.yaml) and
[deploy/values-platform-prod.yaml](deploy/values-platform-prod.yaml), with
[scripts/vps-install.sh](scripts/vps-install.sh) to install k3s and
[deploy/cert-manager-issuer.yaml](deploy/cert-manager-issuer.yaml) for TLS.
What changes between local and VPS is documented in
[docs/production.md](docs/production.md). Both charts lint and render cleanly
against the production values, which `make lint` checks. The charts have not
been applied to a real VPS, so treat this as prepared and verified by rendering
rather than demonstrated running.

**2. Tool permissions.** Per-role and per-user policy in
[services/gateway/src/auth/policy.ts](services/gateway/src/auth/policy.ts).
A denied tool is both hidden from `tools/list` and refused if called directly,
which matters because an MCP client caches the list: `visibleTools(role)` in
[services/gateway/src/mcp/server.ts](services/gateway/src/mcp/server.ts) is used
for the listing and again for the call. The end-to-end suite asserts both, and
asserts that the refusal is recorded as `denied` in the audit log rather than
silently dropped.

**6. Security hardening.** The largest of these.
- **SSRF.** An admin-supplied upstream URL is checked by
  [services/gateway/src/mcp/ssrf.ts](services/gateway/src/mcp/ssrf.ts). It is an
  allowlist rather than a private-IP blocklist, because this product's own
  upstreams *are* private cluster addresses, so a blanket block would forbid the
  main use case.
- **Default-deny NetworkPolicies**, in both charts, with
  [scripts/netpol-proof.sh](scripts/netpol-proof.sh) demonstrating the store's
  MCP server is unreachable from an unrelated namespace. The script also states
  what it does *not* cover.
- **Non-root containers**, with one honest exception: the gateway, dashboard,
  Postgres, MariaDB, the Woo MCP server and the extra upstreams all run as a
  non-root uid, but **WordPress runs as uid 0** because the official image's
  entrypoint fixes permissions on its content volume before dropping to
  `www-data` for request handling.
- **Upstream credentials encrypted at rest** with AES-256-GCM in
  [services/gateway/src/crypto/secretbox.ts](services/gateway/src/crypto/secretbox.ts),
  and never returned to the browser or to an MCP client.
- **Least-privilege RBAC** is *not applicable* here, which is itself a design
  choice: no component talks to the Kubernetes API, so none has a ServiceAccount
  token worth stealing. The bonus provisioning section is what would have
  required it.

**9. Upgrades and rollback.** The `helm upgrade` and `helm rollback` commands for
the store and the platform, with the caveat that a rollback restores manifests
and not data, are in [docs/demo-script.md](docs/demo-script.md) section 11 and
[docs/production.md](docs/production.md).

**7. Scaling.** Both halves of the brief's wording.

Per-key rate limiting is implemented and configurable
(`gateway.rateLimitPerMinute`). And "run more than one gateway replica and show
that MCP sessions and upstream connections still work" is now shown rather than
argued: `make verify-multi-replica` scales to two replicas and checks, through
the Service so requests land on either, that a dashboard session minted by one
replica is accepted by the other, that an API key minted through one
authenticates MCP on either, that both serve one shared catalogue, that two
simultaneous boots neither duplicate seeded rows nor race the schema migration,
that a tool call succeeds whichever replica receives it, that two independent
health loops do not corrupt upstream status, and that calls from both land in one
audit log. Nine assertions, then it scales back to one.

This repository previously claimed replica-safety in three places as an argument
from where the state lives. Running it is what turned that into evidence.

**8. Observability.** `GET /metrics` on the gateway, in Prometheus text format,
with exactly what the brief names: tool calls by server and outcome, a latency
histogram per server, upstream up/down with its status, consecutive health-probe
failures, and catalogue size per server.

Two decisions worth the review. The numbers are read from `audit_log` rather than
counted in memory, because every tool call already writes a row there with its
duration and outcome: in-memory counters would be a second, less reliable copy
that resets on restart and differs per replica, so a scrape landing on one
replica would miss the other's traffic. And it is hand-rolled rather than using
`prom-client`, because three metrics with two labels is less code than the
dependency's own configuration. Both trades reverse at a larger scale, and the
comments say so.

The other half of observability was already there: every upstream carries a
`status_reason` the dashboard shows, and errors are classified by code and status
rather than by `instanceof`, which is what makes a failure legible rather than
generic.

**3. OAuth on the gateway.** OAuth 2.1 per the MCP authorization specification,
with the gateway as BOTH the protected resource and the authorization server.
The spec allows that, and here it is the only sensible arrangement: this service
already owns the accounts, the sessions and the roles.

What the spec requires of a server, and where each is met:

| Requirement | Where |
| --- | --- |
| MUST implement RFC 9728 Protected Resource Metadata | `/.well-known/oauth-protected-resource` |
| MUST provide RFC 8414 or OIDC discovery | served at BOTH well-known paths, since clients try either |
| MUST validate the token audience (RFC 8707) | a token issued for another resource is refused even though we minted it |
| MUST NOT accept or transit other tokens | opaque tokens, looked up in our own table; nothing is ever forwarded upstream |
| MUST be OAuth 2.1 | S256 PKCE only, no implicit grant, no client secrets |
| SHOULD support Client ID Metadata Documents | preferred over DCR, which this revision deprecates |
| SHOULD emit `iss` (RFC 9207) and advertise it | both, together, so the pair cannot drift |
| 401 vs 403 | 401 for an invalid token, 403 with `insufficient_scope` for a valid one |

Tokens are opaque rather than JWTs. Being both roles, validation is a database
lookup, so a JWT would add a signing key to generate, rotate and protect in
exchange for nothing, and it could not be revoked before expiry. Opaque tokens
revoke on the next call.

Consent reuses the dashboard session rather than building a second login, and the
consent page is server-rendered with no JavaScript, because it must work before
any bundle loads and it is the one screen where what the user sees has to be
exactly what they approve.

It **complements** API keys rather than replacing them: the same `/mcp` endpoint
accepts an API key, an OAuth token or a dashboard session cookie, which is
verified by a test that uses a key and a token against the same endpoint in one
run.

28 conformance assertions pass (`scripts/verify-oauth.sh`), including the
negative ones that matter: `plain` PKCE refused, a foreign `resource` refused at
authorize time, an unregistered `redirect_uri` answered with 400 and never
redirected to, a wrong `code_verifier` refused, a replayed code refused, a
rotated refresh token dead, and a revoked token failing on the very next call.

**4. Handling many tools.** Progressive disclosure. Above
`gateway.toolSearchThreshold`, `tools/list` returns three meta-tools instead of
the catalogue: `gateway__search_tools`, `gateway__describe_tool` and
`gateway__call_tool`. Tool definitions are sent to the model on every turn before
it has decided anything, so a large catalogue is a per-turn tax; published
measurements put 58 tools at roughly 55,000 tokens.

A threshold rather than a mode, because the trade reverses: below it, listing
every tool costs less than the round trip a search adds. It belongs at the
gateway rather than the client because a client can only defer what the server
makes deferrable, and the common MCP clients take `tools/list` at face value.

`gateway__call_tool` does NOT call upstreams itself. The `tools/call` handler body
was extracted into one `executeToolCall` function and both go through it, so the
policy check, the deny list, the timeout and the audit row are shared by
construction rather than by remembering. The evidence is in the audit log: an
indirect call records the real tool name, not `gateway__call_tool`. Search and
describe read only what the caller's role can already see, and describe gives the
same answer for "does not exist" and "not yours".

Ranking is weighted term matching over name, title and description, not
embeddings. 14 tests pin the ordering, because a search returning the ten least
relevant tools would still look like a successful call. Writing them found that
searching "products" scored `create_product` at zero, since the plural does not
substring-match the singular.

**5. Hosted MCP servers by container image.** `POST /api/servers` takes `image`
in place of `url`, and the platform installs `charts/hosted-mcp`, derives the
address of the Service it created and registers that. Deleting removes the
release first, then the registration.

The image is a string someone typed into a form, so the pod gets no egress unless
explicitly granted, ingress from the gateway's namespace only, a read-only root
filesystem, all capabilities dropped, no ServiceAccount token and explicit
limits. Not done, and said rather than implied: no image signature verification
and no seccomp profile beyond the runtime default.

Verified by adding the reference server by image rather than URL: Deployment,
Service and NetworkPolicy created, registered connected with 13 tools discovered
and 11 visible because the existing hazardous-tool denials applied with no
special handling, unreachable from an unrelated namespace, and delete left zero
of everything.

### Not attempted

Nothing. All nine stand-out items have been attempted; item 1 is the only one
prepared rather than demonstrated, because it needs a server to deploy to.

---

## Repository layout

```
charts/store/          one WooCommerce store per Helm release, in its own namespace
charts/platform/       gateway, Postgres, dashboard, and the non-store upstreams
services/woo-mcp/      the WooCommerce MCP server: 5 tools over Streamable HTTP
services/fx-mcp/       a small currency MCP server that requires a bearer token
services/gateway/      MCP endpoint, upstream manager, REST API, chat agent
services/dashboard/    React dashboard
services/wordpress/    WordPress + WP-CLI + pinned WooCommerce, one image
deploy/                values files, k3d cluster config
scripts/               verify-e2e.sh, verify-cold-start.sh, check-brief.sh,
                       check-manifests.py, check-traceability.py,
                       checkout-cod.sh, build-images.sh, vps-install.sh,
                       netpol-proof.sh, fix-low-mtu-network.sh
docs/                  traceability, system design, MCP internals, threat
                       model, runbook, production, demo script
```

---

## Tests

```bash
make check-brief        # all 66 deliverables the brief names are present
make lint               # helm lint, both charts render, 186 manifest invariants
make test               # 96 unit tests and a typecheck of all four services
make verify-cold-start  # the gateway seeds itself from an EMPTY database
make verify             # 29 assertions against the live cluster
make check-docs         # the traceability matrix still matches the suite
```

Only `make test` needs Node on the host. Everything else needs just Docker,
`kubectl`, `helm` and `k3d`, because the images build their own Node.

The five layers, and the bug each one exists because of, are in
[docs/testing.md](docs/testing.md).

The unit tests concentrate on the things that are wrong in subtle ways rather
than loudly: store-timezone arithmetic across midnight and a daylight-saving
transition, the tool-name collision scheme against three different client
limits, the SSRF allowlist, credential encryption, and API-key hashing.

---

## Useful commands

```bash
make cluster-info          # what is running
make store-logs            # follow the WooCommerce bootstrap Job
make platform-logs         # follow the gateway
make netpol-proof          # show the MCP server is unreachable except from the gateway
make store-down            # uninstall the store (PVCs and Secrets are kept)
make cluster-down          # delete the cluster and everything in it
```

---

## Notes on a few choices

These are the decisions a reader is most likely to question. The reasoning for
all of them, with what each one costs, is in
[docs/system-design.md](docs/system-design.md).

- **The gateway is written here, not adopted.** Fifteen open-source MCP gateways
  were evaluated. None covers this brief, and every candidate fails at least two
  hard requirements without forking.
- **The MCP server talks to WooCommerce over the REST API**, authenticating with
  a WordPress Application Password. Not WooCommerce consumer keys: over plain
  in-cluster HTTP WooCommerce attempts only OAuth 1.0a, and it builds the
  signature base string from the site's stored home URL, so a caller using the
  cluster Service name signs a different URL than the server and gets 401 however
  correct the signer is.
- **Orders are read only through WooCommerce**, never SQL. They live in HPOS
  tables, so queries against `wp_posts` find nothing at all.
- **One endpoint serves two MCP protocol revisions**, the current stateless
  2026-07-28 and the 2025-era one that MCP Inspector still defaults to.
- **`tools/list` is served from a database catalogue**, never by fanning out to
  upstreams, which is what makes a dead server unable to break listing for the
  others.
- **Gateway readiness ignores upstream health** on purpose. Tying them together
  would let one dead upstream pull the gateway out of its Service and break calls
  to every other server.
