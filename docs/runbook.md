# Runbook

For whoever is on call. During a demo that is the author, with about ninety
seconds to decide. Every section is a symptom, the command that tells you which
cause it is, and the fix.

Two facts to hold before you touch anything:

- **`kubectl port-forward` and `kubectl exec` bypass NetworkPolicy.** They go
  through the API server to the kubelet, not across the pod network. So a probe
  that succeeds through them says nothing about what a pod can reach, and a
  NetworkPolicy problem will look fine to you and broken to the gateway.
- **Nothing seeds the upstream servers.** They are registered through the
  dashboard (`POST /api/servers`), and the registration lives in Postgres. The
  PVC carries `helm.sh/resource-policy: keep`, so `helm uninstall` keeps it, but
  `k3d cluster delete` does not. After a cluster rebuild you have four servers
  to re-register and the fx bearer token to re-enter.

---

## Names

Release names decide every object name, so these are the ones to type.

| | Namespace | Object |
|---|---|---|
| WordPress | `store-a` | `deploy/store-a-store-wordpress` |
| MariaDB | `store-a` | `deploy/store-a-store-mariadb` |
| Woo MCP server | `store-a` | `deploy/store-a-store-woo-mcp`, Service port 3000 |
| Bootstrap Job | `store-a` | `-l app.kubernetes.io/component=bootstrap` (the Job name carries the Helm revision) |
| Store secrets | `store-a` | `secret/store-a-store-secrets`, `secret/store-a-store-mcp-credentials` |
| Gateway | `urumi` | `deploy/urumi-platform-gateway` |
| Postgres | `urumi` | `deploy/urumi-platform-postgres` |
| Dashboard | `urumi` | `deploy/urumi-platform-dashboard` |
| fx MCP server | `urumi` | `deploy/urumi-platform-fx-mcp` |
| Platform secrets | `urumi` | `secret/urumi-platform-secrets` |

Every workload also carries `app.kubernetes.io/component`: `wordpress`,
`mariadb`, `woo-mcp`, `bootstrap`, `gateway`, `postgres`, `dashboard`,
`fx-mcp`, `everything-a`, `everything-b`. The label is on the Deployment, the
Service and the pod template, so `-l app.kubernetes.io/component=gateway`
selects all three. It was on the pod template only at one point, which made
every standard selector return nothing.

---

## First, always

```bash
make cluster-info
kubectl get pods -A | grep -vE 'Running|Completed'   # should print nothing
make verify                                          # 29 assertions, non-zero exit on any failure
```

`make verify` is the fastest way to find out *which* layer is broken, because
each assertion names what it tried. Read the first FAIL line and jump to the
matching section below.

---

## The storefront shows a Coming Soon splash

A visitor gets a holding page instead of the shop. You will probably not notice
it yourself: **administrators and shop managers bypass the splash**, so the
storefront looks correct in the tab you have been logged into all day and is
hidden from every real visitor. Every fresh WooCommerce install since 9.6 sets
`woocommerce_coming_soon` to `yes`.

```bash
# What a logged-out visitor sees. Cookies are the whole point, so send none.
curl -s -H 'Host: shop.localtest.me:8080' http://127.0.0.1:8080/ | grep -ci 'coming soon'

# What the options actually say.
kubectl -n store-a exec deploy/store-a-store-wordpress -- \
  wp --allow-root option get woocommerce_coming_soon
kubectl -n store-a exec deploy/store-a-store-wordpress -- \
  wp --allow-root option get woocommerce_store_pages_only
```

Fix:

```bash
kubectl -n store-a exec deploy/store-a-store-wordpress -- \
  wp --allow-root option update woocommerce_coming_soon no
kubectl -n store-a exec deploy/store-a-store-wordpress -- \
  wp --allow-root option update woocommerce_store_pages_only no
```

`--allow-root` is needed because the WordPress container's main process is root;
WP-CLI refuses to run as root otherwise. These two commands write options to
MariaDB rather than files, so running them as root costs nothing.

The durable fix is the bootstrap Job, which sets both options on every run
(`charts/store/templates/bootstrap-configmap.yaml`, the block commented "THE
demo-killer"). Re-run it with `make store-up`.

Assertion 1 of `scripts/verify-e2e.sh` fails specifically on this: it requires
HTTP 200 *and* no "coming soon" in the body, because 200 alone passes while the
shop is invisible.

---

## The MCP server gets 401 from WooCommerce

The woo-mcp pod goes NotReady, or tool calls come back with a WooCommerce error.
`/readyz` on that pod authenticates against `wc/v3/system_status`, so a
credential failure takes the pod out of its Service instead of letting it serve
broken tools.

**Read the 401 message, then ignore what it says.** WooCommerce's
`authentication_fallback` filter makes a wrong Application Password return a 401
whose message talks about **consumer keys**. There are no consumer keys in this
system. The woo-mcp client appends a hint saying so
(`services/woo-mcp/src/woo/client.ts`, the 401 branch), because the message on
its own sends you to the wrong problem for an hour.

```bash
# The pod's own view, including WooCommerce's response body.
kubectl -n store-a logs deploy/store-a-store-woo-mcp | grep 'woo request failed'
kubectl -n store-a get pods -l app.kubernetes.io/component=woo-mcp
```

Then walk these four in order. Any one of them produces a 401.

```bash
# 1. The mu-plugin that enables Application Passwords over plain HTTP.
#    WordPress gates them on is_ssl() || environment=local, and in-cluster
#    traffic is plain HTTP, so without this filter core never offers them.
kubectl -n store-a exec deploy/store-a-store-wordpress -- \
  ls -l /var/www/html/wp-content/mu-plugins/

# 2. The network option core gates the auth path on.
kubectl -n store-a exec deploy/store-a-store-wordpress -- \
  wp --allow-root option get using_application_passwords

# 3. Permalinks. Plain permalinks mean /wp-json is not routed at all.
kubectl -n store-a exec deploy/store-a-store-wordpress -- \
  wp --allow-root option get permalink_structure

# 4. The user exists and holds the role the tools need.
kubectl -n store-a exec deploy/store-a-store-wordpress -- \
  wp --allow-root user get mcp-bot --field=roles
```

Expected: `000-urumi-app-passwords.php` present, the option `1`, the permalink
structure `/%postname%/`, the role `shop_manager`.

Item 2 is the one that wastes a day. Core opens
`wp_authenticate_application_password()` with
`if ( ! WP_Application_Passwords::is_in_use() ) { return $input_user; }`, which
reads the `using_application_passwords` network option. Only core's own
`create_new_application_password()` sets that flag. Bootstrap registers the
password by writing user meta directly, so the flag has to be set explicitly
(`charts/store/templates/bootstrap-configmap.yaml`,
`register-app-password.php`). With the flag missing, the credential arrives,
`PHP_AUTH_USER` is populated, the hash verifies when you test it by hand, and
every REST call still returns 401, because core never runs the check.

Fix, in order of preference:

```bash
# Re-run bootstrap. It re-registers the Application Password, sets the flag,
# flushes permalinks, and proves the credential over real HTTP before exiting.
make store-up

# If only the mu-plugin is missing, the pod did not get the ConfigMap mount.
# mcp.allowAppPasswordsOverHttp must be true, then roll the pod.
grep -n allowAppPasswordsOverHttp charts/store/values.yaml
kubectl -n store-a rollout restart deploy/store-a-store-wordpress

# After rotating secrets.mcpAppPassword, woo-mcp must restart: the credential
# reaches it as an env var from the Secret, and env vars do not update live.
kubectl -n store-a rollout restart deploy/store-a-store-woo-mcp
```

To test the credential by hand without waiting for a Job:

```bash
PW=$(kubectl -n store-a get secret store-a-store-mcp-credentials \
      -o jsonpath='{.data.app-password}' | base64 -d)
kubectl -n store-a exec deploy/store-a-store-wordpress -- \
  curl -s -o /dev/null -w '%{http_code}\n' \
    -H 'Host: shop.localtest.me:8080' \
    -u "mcp-bot:$PW" \
    'http://localhost/wp-json/wc/v3/products?per_page=1'
```

Expect `200`. The `Host` header is not optional: WordPress compares host *and*
port against its stored home URL and issues a canonical redirect otherwise, and
a redirect drops the `Authorization` header, so the failure comes back looking
like bad credentials. This command puts the password in the pod's process list
for its duration, which is why the Job's own self-check is the better path.

Background on why this is Application Passwords and not WooCommerce consumer
keys. Over plain HTTP, `WC_REST_Authentication::authenticate()` reaches only
OAuth 1.0a, because `perform_basic_authentication()` sits behind `is_ssl()`. And
OAuth 1.0a cannot work either: `check_oauth_signature()` builds the signature
base string from `get_home_url()` rather than the request host, so an in-cluster
caller signs a different URL than the server and gets 401 however correct the
signer is. Application Passwords authenticate in core *before* WooCommerce's
filter runs, so `authenticate()` returns at its first line and accepts the
already-authenticated user. There is no base string to get wrong, and no
dependence on the host.

---

## /wp-json returns a WordPress 404 page, not a REST error

You get HTML with a WordPress "nothing found" page where you expected JSON. That
is plain permalinks: without pretty permalinks, `/wp-json/*` is not routed.

```bash
curl -s -o /dev/null -w '%{http_code}\n' \
  -H 'Host: shop.localtest.me:8080' http://127.0.0.1:8080/wp-json/
kubectl -n store-a exec deploy/store-a-store-wordpress -- \
  wp --allow-root option get permalink_structure
```

Fix:

```bash
kubectl -n store-a exec deploy/store-a-store-wordpress -- \
  wp --allow-root rewrite structure '/%postname%/' --hard
kubectl -n store-a exec deploy/store-a-store-wordpress -- \
  wp --allow-root rewrite flush --hard
```

The woo-mcp client detects this case rather than reporting a parse error: a
non-JSON body produces "permalinks are probably still Plain, so /wp-json/wc/v3
is not routed", with the command to run.

One caveat on the `exec` fix. The PVC covers `/var/www/html/wp-content` only, so
anything `--hard` writes outside that path lives in the container's writable
layer and is gone when the pod restarts. The option itself is in MariaDB and
survives. `make store-up` re-runs the bootstrap Job, which does both as uid 33.

---

## An upstream shows Unreachable

Read the reason before touching anything. Each reason points at a different
cause, and they come from `describeUpstreamError` in
`services/gateway/src/mcp/upstream.ts`.

```bash
# The reason the gateway recorded, per server.
kubectl -n urumi exec deploy/urumi-platform-postgres -- \
  psql -U urumi -d urumi -c \
  'select slug, enabled, status, consecutive_failures, status_reason from upstream_servers order by slug;'

# The same thing as it happened, with the slug and the failure count.
kubectl -n urumi logs deploy/urumi-platform-gateway | grep -E 'unreachable|upstream call failed'
```

If `psql` asks for a password, prefix the command inside the pod with
`env PGPASSWORD="$(kubectl -n urumi get secret urumi-platform-secrets -o jsonpath='{.data.postgres-password}' | base64 -d)"`.
The dashboard's Servers view and `GET /api/servers` show the same field as
`statusReason`.

| `status_reason` | Usual cause |
|---|---|
| `connection refused` | nothing listening: pod down, or the wrong port in the registered URL |
| `DNS name not found` | wrong Service name or namespace in the URL |
| `no response before the timeout` | a NetworkPolicy drop looks exactly like silence; or the pod is wedged |
| `upstream rejected our credential (401)` | that server's credential is missing or wrong (fx requires a bearer token) |
| `could not establish an MCP session (…)` | the real cause is inside the parentheses; the auto-negotiating client reports its own failure first |
| an SSRF message | the registered URL is not on the allowlist, so the gateway refused to dial it |

Then:

```bash
# 1. Is the pod up and ready?
kubectl -n urumi   get pods -l app.kubernetes.io/component=fx-mcp
kubectl -n store-a get pods -l app.kubernetes.io/component=woo-mcp
kubectl -n store-a logs deploy/store-a-store-woo-mcp --tail=50

# 2. Does the registered URL match the Service?
kubectl -n store-a get svc -l app.kubernetes.io/component=woo-mcp

# 3. NetworkPolicy. Allowing the gateway's EGRESS is not enough on its own:
#    the destination needs the matching INGRESS rule.
kubectl -n store-a get networkpolicy
kubectl -n store-a describe networkpolicy store-a-store-mcp-gateway-only
kubectl -n urumi   get networkpolicy
```

That asymmetry is worth dwelling on, because it has already cost a debugging
session here: the bootstrap Job had egress to WordPress but WordPress had no
ingress rule for the Job, and the Job's REST self-check failed with no log on
either side. A policy drop produces silence, not an error. If one side looks
right, check the other side before anything else.

The gateway's own namespace policy has to list each store namespace it may
reach; that comes from `networkPolicy.storeNamespaces` in the platform values.

Timing, so you do not chase a status that is about to fix itself: probes run
every 30 s (`HEALTH_INTERVAL_MS`) and a server flips to Unreachable only after
three consecutive failures (`UNHEALTHY_THRESHOLD`), so up to about 90 s.
Recovery is picked up on the next tick, and a recovered server also gets its
catalogue refreshed. A disabled server is never probed and reports `disabled`.

Two deliberate behaviours that look wrong and are not:

- **The gateway stays Ready with every upstream dead.** `/readyz` checks the
  process and Postgres and nothing else. If readiness followed upstream health,
  one dead server would pull the gateway out of its Service and break calls to
  every other server.
- **`tools/list` keeps answering for the dead server's siblings**, because it is
  served from the Postgres catalogue rather than by fanning out to upstreams.

One related gotcha: the gateway does not subscribe to an upstream's own
`tools/list_changed`. A tool added upstream while the gateway runs is picked up
on the next catalogue refresh, which is a background loop on
`CATALOG_INTERVAL_MS` (5 minutes by default), and also runs at boot, when a
server recovers, and when an admin saves that server. If you do not want to wait
for the loop, saving the server in the dashboard (`PATCH /api/servers/:id`)
forces a probe and a refresh immediately.

`scripts/netpol-proof.sh` demonstrates the isolation side of this in three
separate steps, and ends by stating what it does *not* cover (`exec` and
`port-forward`).

### An `everything` pod will not become ready

Its startup probe fails with `connection refused` on port 3001 and the
container log is empty. The two reference upstreams run
`@modelcontextprotocol/server-everything` through `npx`, which **fetches the
package from the registry when the container starts**. Without egress the
download never completes, so nothing ever listens and the probe cycles the pod.

Check egress from the node before looking anywhere else:

```bash
kubectl -n urumi exec deploy/urumi-platform-gateway -c gateway -- \
  node -e "fetch('https://registry.npmjs.org/').then(r=>console.log(r.status)).catch(e=>console.log('FAIL',e.cause?.code))"
```

This matters for repeat runs of `scripts/verify-e2e.sh`, because its pod-kill
check deletes an `everything-a` pod on purpose. On a good network the pod
returns within a few seconds. On a bad one it cannot, and the next run's
"all upstreams Connected" check fails for that reason rather than a gateway
fault. The suite waits up to 120 s for upstreams to settle before asserting,
which is past the product's own 90 s worst case, so a failure after that wait
means the pod is genuinely not coming back.

`fx`, `woo-mcp`, the gateway, Postgres, WordPress and MariaDB all run from
images with their dependencies already inside, so none of them has this
property.

### Egress fails on a hotspot or VPN, and every layer looks correct

Symptoms, in the order they confuse people:

- the chat agent reports it could not open a connection to the model provider
- an `everything` pod never becomes ready and its log is empty
- DNS resolves correctly from inside the pod
- a TCP connect to the destination succeeds
- the NetworkPolicy permits the traffic and routing is intact
- it looks intermittent, and some hosts work while others do not

That combination is a **path MTU smaller than 1500**, which is normal on a
mobile hotspot, a VPN, or any tunnelled uplink. WSL, Docker and k3d all
configure 1500 anyway, and Path MTU Discovery cannot correct it because the
ICMP "fragmentation needed" replies that would signal the smaller path are
usually filtered. Small packets therefore get through, which is why DNS and the
TCP handshake succeed, and large ones are silently dropped, which is why the TLS
handshake and the real response hang. Whether a given host fails depends on how
big its certificate chain happens to be, which is where the apparent randomness
comes from.

Measure it rather than guessing:

```bash
make fix-mtu          # probes the real path MTU and prints what it would change
```

Apply it as root inside WSL, because it changes interfaces and iptables:

```bash
# Linux
sudo bash scripts/fix-low-mtu-network.sh

# Windows with WSL, from the repository root
wsl -d Ubuntu -u root -- bash "$(wslpath -a scripts/fix-low-mtu-network.sh)"
```

The script lowers the MTU on the WSL uplink, the Docker bridges and the k3d
nodes, and then clamps TCP MSS on each node. The clamp is the part that matters
for a cluster that is already running: a pod keeps the MTU its interface was
created with, so without it the pod keeps advertising a segment size too large
for the path and the fix appears to have done nothing.

None of it persists. WSL restores `eth0` on boot and a k3d node restart resets
both its MTU and its iptables rules, so re-run after either. The observed case
on this project was a path MTU of 1300 against interfaces set to 1500, which
took the end-to-end suite from 26 of 28 to 28 of 28 with no change to any
chart or service.

---

## The bootstrap Job fails

Helm reports `BackoffLimitExceeded` or `DeadlineExceeded`. That is the Job
wrapper, not the cause. Get the cause from the pod.

```bash
kubectl -n store-a get pods -l app.kubernetes.io/component=bootstrap
kubectl -n store-a logs -l app.kubernetes.io/component=bootstrap --tail=200

# The field the Job's own message hides:
kubectl -n store-a get pod -l app.kubernetes.io/component=bootstrap \
  -o jsonpath='{range .items[*]}{.status.containerStatuses[*].lastState.terminated.reason}{"\n"}{end}'
```

`OOMKilled` there is the known one. The Job is the memory spike of this chart,
not its steady state: at 256Mi it was killed part-way through configuring
WooCommerce, and the only thing Helm said was `BackoffLimitExceeded`. Limits are
now 768Mi with `WP_CLI_PHP_ARGS=-d memory_limit=512M` (`charts/store/values.yaml`,
under `bootstrap:`). If it happens again, raise
`bootstrap.resources.limits.memory`.

The Job is idempotent and re-runnable. Every step is guarded, so a run that died
half way converges on the next one.

```bash
make store-up     # helm upgrade re-runs the Job
```

It re-runs because of `helm.sh/hook-delete-policy: before-hook-creation`. Job
specs are effectively immutable, so without that policy a second `helm upgrade`
fails with "field is immutable" instead of running the Job again.

Other causes, in the order they occur in the script: the initContainer waiting
on MariaDB (it opens a TCP connection rather than running `mariadb-admin ping`,
which needs credentials and so looped forever against a healthy server); a
missing NetworkPolicy ingress rule on WordPress for the REST self-check; and the
self-check itself, which is the 401 section above. `activeDeadlineSeconds` is
900, so a wedged run fails rather than hanging through your demo.

---

## The cluster is gone (Windows)

Everything was healthy a minute ago and now nothing answers. On Windows this is
almost always WSL: it shuts the distribution down when its last process exits,
which stops Docker and takes the k3d containers with it. Each
`wsl.exe … <command>` would otherwise be a fresh boot.

**Kernel `uptime` will not show it**, because WSL2 shares one VM kernel across
distributions. The giveaway is Docker's start time.

```bash
wsl.exe -d Ubuntu --exec systemctl show docker --property=ActiveEnterTimestamp
wsl.exe -d Ubuntu --exec docker ps
k3d cluster list
```

If `ActiveEnterTimestamp` moved since you last looked, the distro was restarted
underneath you.

Fix, then prevention:

```bash
# Hold the distro open for the whole session, in its own terminal.
wsl.exe -d Ubuntu --exec sleep infinity

# The k3d containers were stopped, not deleted. Start them again.
k3d cluster start urumi
kubectl get nodes
```

If the containers were actually removed it is a full rebuild, and the upstream
registrations go with the Postgres PVC:

```bash
make cluster-up && make images && make store-up && make platform-up
# then re-register the four upstreams in the dashboard and re-enter the fx token
make verify
```

---

## Kubernetes object ages read hours wrong

`kubectl get pods` shows ages of several hours for pods you created minutes ago,
or the reverse. This is the WSL clock jumping after the host sleeps, not
Kubernetes. It resynchronises on its own.

```bash
wsl.exe -d Ubuntu --exec date -u
date -u                      # compare with the Windows side
kubectl get events -A --sort-by=.lastTimestamp | tail -20
```

Cosmetic here, and worth knowing for one reason: OAuth 1.0a validates a
timestamp and a nonce, so a clock that silently jumps hours would have produced
intermittent 401s that look like a broken signer. Store auth uses Application
Passwords, which carry no timestamp, so this cannot affect it. If you do see
wrong ages, wait for the resync rather than restarting anything.

---

## The chat agent says no model is configured, or returns an auth error

Two different failures with two different fixes.

```bash
# What the gateway decided at boot.
kubectl -n urumi logs deploy/urumi-platform-gateway | grep 'gateway listening'
```

That line carries `llmConfigured`, `llmProvider` and `llmModel`.

**"The chat agent has no model configured."** `LLM_API_KEY` is empty. The
endpoint says so deliberately instead of failing obscurely, and nothing else in
the system depends on it.

```bash
grep -n 'llmApiKey' deploy/values-secrets.yaml      # likely: llmApiKey: ""
# set it, then:
make platform-up
kubectl -n urumi rollout restart deploy/urumi-platform-gateway
```

**"The model rejected our API key."** The key is set and wrong.
`services/gateway/src/agent/anthropic.ts` matches the SDK's typed error classes
most-specific-first, so four cases are distinguishable: authentication, a model
this key may not use, an unrecognised model name, and a rate limit.

The likely cause is the one the message names: **a Claude.ai subscription is not
an API key.** API access is billed separately, and the key comes from
console.anthropic.com. Subscription credentials will never work here.

If the message is about the model name, `LLM_MODEL` is wrong. The provider is
inferred from it — `^claude-` means the Anthropic SDK, anything else means the
OpenAI-compatible path — so a typo in the model name can also send a Claude
model to a chat-completions endpoint and produce an opaque 404.

`scripts/verify-e2e.sh` skips its three chat assertions when
`secrets.llmApiKey` is empty rather than failing them, so a passing run does not
by itself prove the agent works. Read the line it prints.

---

## A tool shows "definition changed, needs re-approval"

The dashboard flags the tool in place and the gateway withholds it: it is absent
from `tools/list` and refused on `tools/call`.

Each tool's definition is sha256-hashed at discovery (`toolDefinitionHash` in
`services/gateway/src/mcp/naming.ts`). When a server reports a different hash
for a name it already had, the catalogue keeps the row and sets
`changed_pending`; `visibleTools` in `services/gateway/src/mcp/server.ts` filters
on `approved && !changed_pending`.

This is deliberate. A tool description is instructions to a model. A server that
earns trust and then rewrites its descriptions to steer the model has changed
what your users are running without anyone approving it. The cost is explicit: a
legitimate upstream release makes its tools vanish until an admin looks at them.

```bash
kubectl -n urumi exec deploy/urumi-platform-postgres -- \
  psql -U urumi -d urumi -c \
  'select server_id, original_name, changed_pending from tool_catalog where changed_pending;'
```

Fix: dashboard → Servers → expand the server → **Approve new definition**. That
is `POST /api/servers/:id/tools/:tool/approve`, admin only, and it logs
`tool definition re-approved` with who did it. Read the new description first;
that is the entire point of the step.

---

## Rotating a secret, and what it breaks

Secrets live in the gitignored `deploy/values-secrets.yaml`, generated once by
`make bootstrap`. `deploy/values-secrets.yaml.example` is committed and
documents every key. Two of them are destructive.

| Key | What rotating it does |
|---|---|
| `apiKeyPepper` | **Invalidates every issued API key.** Keys are stored as HMAC-SHA256(key, pepper), so a new pepper matches nothing. Every member has to generate a new key and reconfigure their client. |
| `credentialEncryptionKey` | **Makes every stored upstream credential undecryptable.** The servers survive, their credentials do not, and each has to be re-entered. Must be base64 of exactly 32 bytes or the gateway refuses to start, naming the length it got. |
| `mcpAppPassword` | Safe. Re-run bootstrap to re-register it in WordPress, then restart woo-mcp so it reads the new env var. |
| `bootstrapAdminPassword` | No effect on an existing install. Seeding is idempotent, so the account is not updated. Change it in the dashboard. |
| `wpAdminPassword` | No effect on an existing install. Use `wp user update` or wp-admin. |
| `postgresPassword`, `mariadbRootPassword`, `mariadbPassword` | **Does not change the already-initialised data directory.** The database keeps the old password and the pod then fails to authenticate. Change it inside the database first, then here. |
| the eight WordPress salts | Logs every WordPress session out, including yours. The right response to a suspected session compromise, and a bad accident otherwise. |
| `fxApiToken` | Change it here *and* update that server's credential in the dashboard, since the gateway's stored copy is what it presents. |
| `llmApiKey` | Only the chat agent is affected. |

The sequence for any of them:

```bash
$EDITOR deploy/values-secrets.yaml
make store-up        # or make platform-up, depending which chart owns the key
kubectl -n urumi   rollout restart deploy/urumi-platform-gateway
kubectl -n store-a rollout restart deploy/store-a-store-woo-mcp
```

The restarts are not optional: both services read secrets as environment
variables through `secretKeyRef`, and env vars do not change under a running
pod. Secrets carry `helm.sh/resource-policy: keep`, so `helm uninstall` leaves
them in place and a reinstall picks the old values back up unless you delete
them.

The gateway refuses to start on a missing secret or a known placeholder
(`changeme`, `secret`, `todo`, and so on) rather than booting with a default. If
a pod is in `CrashLoopBackOff` right after a secret change, read the first log
line: it names the variable.

[docs/production.md](production.md) covers the production secret story,
including why the `lookup | randAlphaNum` pattern is not used.

---

## Reading the logs

The gateway, woo-mcp and fx-mcp each write one JSON object per line to stdout.
JSON because these get grepped under time pressure and a consistent shape beats
pretty printing. Credentials are redacted by field name
(`services/gateway/src/log.ts`).

Every line has `ts`, `level`, `svc` and `msg`. The fields that matter are the
ones attached to the event:

| Field | Where | Use |
|---|---|---|
| `slug` | upstream events | which server |
| `reason` | upstream failures | the classified cause, the same string as `status_reason` |
| `failures` | probe failures | how close to the three-strike threshold |
| `era` | `upstream connected` | `modern` (2026-07-28) or `legacy` (2025-11-25) |
| `tool` | `upstream call failed` | the upstream's own tool name, not the exposed one |
| `by` | admin actions | which admin did it |
| `keyId`, `userId` | auth and rate limiting | who was refused |
| `status`, `code`, `ms`, `body` | woo-mcp `woo request failed` | WooCommerce's own answer, first 400 characters |

```bash
# Follow the gateway.
make platform-logs
kubectl -n urumi logs -f deploy/urumi-platform-gateway

# Boot decisions: port, provider, model, whether a key is configured.
kubectl -n urumi logs deploy/urumi-platform-gateway | grep 'gateway listening'

# Which protocol era each upstream negotiated.
kubectl -n urumi logs deploy/urumi-platform-gateway | grep 'upstream connected'

# Health and call failures.
kubectl -n urumi logs deploy/urumi-platform-gateway | grep -E 'unreachable|recovered|call failed'

# Refused requests.
kubectl -n urumi logs deploy/urumi-platform-gateway | grep -E 'revoked api key|rate limited|unexpected Host'

# The store side.
kubectl -n store-a logs deploy/store-a-store-woo-mcp | grep 'woo request failed'
kubectl -n store-a logs -l app.kubernetes.io/component=bootstrap --tail=200

# The previous container, after a crash or an OOM kill.
kubectl -n urumi logs deploy/urumi-platform-gateway --previous
```

Raise detail with `gateway.logLevel` in the platform values (`debug` locally,
`info` in production). `debug` is where per-probe failures *below* the threshold
appear, which is what you want while chasing a flapping upstream.

Two things are deliberately **not** in the logs:

- **Tool calls.** They go to the `audit_log` table in Postgres, with
  `user_email`, `actor` (`mcp` or `chat`), `server_slug`, `tool`, `duration_ms`,
  `outcome` (`success`, `error`, `timeout` or `denied`), `error_class` and
  `arg_digest`. Read them through `GET /api/audit` — an admin sees everything, a
  member only their own — or directly:

  ```bash
  kubectl -n urumi exec deploy/urumi-platform-postgres -- \
    psql -U urumi -d urumi -c \
    'select started_at, user_email, actor, server_slug, tool, outcome, duration_ms from audit_log order by started_at desc limit 20;'
  ```

- **Tool arguments.** Only `arg_digest`, a hash. Arguments contain customer
  data, and an audit log that stored them verbatim would be a second copy of it.
  The cost is real: you cannot reconstruct what was asked, only that it was
  asked, by whom, and what happened.

---

## Pre-demo checklist

Run these in order. Anything that fails has a section above. For camera setup,
tab order and what to say, see [docs/demo-script.md](demo-script.md); this list
is only about whether the system is ready.

```bash
# 1. Keep WSL alive for the whole session, in its own terminal.
wsl.exe -d Ubuntu --exec sleep infinity

# 2. Cluster and pods.
kubectl get nodes
kubectl get pods -A | grep -vE 'Running|Completed'          # expect nothing

# 3. A model key is set, or the chat section cannot be shown.
grep -q 'llmApiKey: ""' deploy/values-secrets.yaml && echo 'NO MODEL KEY'

# 4. The whole definition of done.
make verify                                                 # expect 29 passed, 0 failed

# 5. All four upstreams registered, enabled and Connected.
kubectl -n urumi exec deploy/urumi-platform-postgres -- \
  psql -U urumi -d urumi -c \
  'select slug, enabled, status, protocol_era from upstream_servers order by slug;'

# 6. The storefront as a visitor sees it: 200, products, no splash.
curl -s -o /tmp/home.html -w '%{http_code}\n' \
  -H 'Host: shop.localtest.me:8080' http://127.0.0.1:8080/
grep -ci 'coming soon'      /tmp/home.html                  # expect 0
grep -c  'add_to_cart_button' /tmp/home.html                # expect more than 0

# 7. At least one order dated today in the store's timezone, so that
#    "how many orders came in today" has something to find.
scripts/checkout-cod.sh

# 8. Isolation, if you are showing it.
make netpol-proof
```

Two more that are not commands. Have the member's API key generated and copied
somewhere first, because the plaintext is shown exactly once and the gateway
stores only a hash. And know that `make verify` leaves state behind on purpose:
it creates `userb@urumi.local`, revokes one of their keys and issues another,
toggles the fx server off and on, and deletes an `everything-a` pod. All of that
is intended and self-healing, but do not be surprised to find it in the
dashboard afterwards.
