# Demo video script

A shot-by-shot run for the submission video, with the exact commands in order.
The brief lists the sections the video must cover; this follows that order so
nothing is missed.

Target length: **12 to 15 minutes.** Rehearse it twice before recording. Nothing
here should be attempted for the first time on camera.

---

## Before you record

Run this checklist. Every line should succeed.

```bash
# 1. Keep WSL alive for the whole recording, in its own terminal.
wsl.exe -d Ubuntu --exec sleep infinity

# 2. Everything up and healthy.
make cluster-info
kubectl get pods -A | grep -v Running | grep -v Completed   # should be empty

# 3. The whole definition of done passes.
make verify                                                 # 29 passed, 0 failed

# 4. The chat agent has a model key and answers.
grep -q 'llmApiKey: ""' deploy/values-secrets.yaml && echo "NO KEY SET — fix this"
```

Then:

- Add hosts entries so a DNS hiccup cannot spoil a take. `*.localtest.me`
  resolves publicly, but the first lookup of a new name occasionally fails on
  this machine, and that failure on camera looks like a broken system.
  ```
  127.0.0.1 shop.localtest.me
  127.0.0.1 app.localtest.me
  ```
- Open these tabs in order: storefront, WooCommerce admin (logged in), the
  dashboard (logged in as admin), a second browser **profile or incognito
  window** signed in as the member, and two terminals.
- Set the terminal font large enough to read after compression. Roughly 16pt.
- Have the member's API key already generated and copied somewhere, so the
  external-client section does not stall.
- Close anything with notifications.

A note on honesty: if something fails during a take, say so and explain it
rather than cutting around it. The brief asks you to defend your choices, and a
calm explanation of a failure is better evidence of understanding than a
suspiciously smooth run.

---

## 1. What this is (1 minute)

On screen: `docs/system-design.md`, the ASCII diagram.

Say:

> Four layers. A WooCommerce store on Kubernetes. An MCP server I wrote that
> exposes its products and orders as tools. A gateway that is an MCP client to
> every registered server and is itself one MCP endpoint exposing all their
> tools. And a dashboard with a chat agent that uses those tools.
>
> Only Traefik is reachable from outside the cluster. Everything else is
> ClusterIP, and the MCP servers additionally only accept traffic from the
> gateway.

Point at the public-versus-internal marking on the diagram. Do not read the
whole document aloud.

---

## 2. The store, and a real order (2 minutes)

Browser, storefront at `http://shop.localtest.me:8080`.

1. Show the shop page with products. Say that this is a **logged-out** window,
   which matters: WooCommerce turns on Coming Soon mode for every fresh install
   and administrators bypass it, so a store can look fine to you and be invisible
   to every customer. Bootstrap disables it explicitly.
2. Add a product to the cart. Go to checkout.
3. Fill the address. Choose **Cash on delivery**. Place the order.
4. Switch to the WooCommerce admin tab, Orders. Show the order that just
   appeared.

Say while the order page loads:

> Cash on delivery needs a shipping method to exist in the matching zone or it
> never appears at checkout, even when the gateway is enabled. The bootstrap Job
> creates a flat-rate method for that reason.

---

## 3. Kubernetes: what runs where (2 minutes)

Terminal.

```bash
kubectl get pods -A -o wide | grep -E 'store-a|urumi'
kubectl get svc,ingress -n store-a
kubectl get svc,ingress -n urumi
```

Say:

> Two namespaces. The store is one Helm release; the platform is another. One
> Ingress publishes the storefront, one publishes the dashboard, and on the
> dashboard host the same Ingress routes `/api` and `/mcp` to the gateway. That
> is what lets a team member paste one URL into their client.
>
> Notice what has no Ingress: the MCP servers, Postgres and MariaDB.

Then probes and limits:

```bash
kubectl get deploy -A -o json | python3 -c '
import sys,json
for it in json.load(sys.stdin)["items"]:
    ns = it["metadata"]["namespace"]
    if ns not in ("store-a","urumi"): continue
    for c in it["spec"]["template"]["spec"]["containers"]:
        r = c.get("resources", {})
        print(f"{it[chr(34)+chr(34)] if False else it[\"metadata\"][\"name\"]:34} "
              f"ready={bool(c.get(\"readinessProbe\"))} live={bool(c.get(\"livenessProbe\"))} "
              f"req={bool(r.get(\"requests\"))} lim={bool(r.get(\"limits\"))}")
'
```

If that one-liner feels fragile on camera, use the simpler version:

```bash
kubectl -n store-a describe deploy store-a-store-wordpress | grep -A3 -E 'Liveness|Readiness|Limits|Requests'
```

Say:

> Readiness, liveness and startup probes on every workload, and requests and
> limits on every container. Two details worth pointing out. The WordPress probe
> sends an explicit Host header, because without it WordPress answers with a
> canonical redirect and the probe reads as a failure. And the MariaDB probe does
> not pass the root password on the command line, because that would put it in
> `kubectl describe` output, which contradicts the no-hardcoded-secrets
> requirement I am being graded on.

Then persistence:

```bash
kubectl get pvc -A
kubectl -n store-a delete pod -l app.kubernetes.io/component=wordpress
# wait for it to come back, then reload the storefront
```

Say: the order survived, because the database and `wp-content` are on separate
PVCs that are kept even through `helm uninstall`.

---

## 4. Internal-only, and how it is enforced (1 minute)

```bash
make netpol-proof
```

Let it run. It shows three things in order: no Ingress or NodePort names the MCP
server; a pod in an unrelated namespace gets no answer at all; and the gateway
itself connects fine, which is what makes the first two restrictions rather than
an outage.

Then read the last paragraph of its output aloud, or paraphrase:

> What this does not stop is anyone holding cluster credentials, because
> `kubectl port-forward` and `kubectl exec` go through the API server rather than
> the pod network, so NetworkPolicy does not apply to them. That is a property of
> Kubernetes, not a gap in these rules, and the threat model says so.

---

## 5. The dashboard, as the admin (2 minutes)

Dashboard, **Servers** view.

Say:

> Four upstreams. Three is the requirement: my WooCommerce server, a currency
> server I wrote, and the official MCP reference server, which I register twice
> on purpose.
>
> Look at the protocol column. The MCP specification changed this year to a
> stateless revision, and my two servers negotiated it, while the reference
> server only speaks the older one. The same gateway code serves both from one
> endpoint. Most clients still default to the older revision, so supporting only
> one would have broken something.

Expand `everything-a` and `everything-b`.

> Both of these expose a tool called `echo`. The gateway surfaces them as
> `everything-a__echo` and `everything-b__echo`. The slug is admin-assigned and
> forbids underscores, which is what makes the first double underscore an
> unambiguous separator. And routing never parses that name: it is an exact
> lookup in a table, because a parse would be a place where a caller could aim a
> call at a server they are not allowed to use.

Point at the `fx` credential badge.

> That server needs a bearer token. The dashboard shows that one is set and the
> last four characters, and nothing more. The value is encrypted at rest and
> injected server-side. There is no API that returns it, so this page could not
> display it even if I wanted it to.

---

## 6. The chat agent, as user A (2 minutes)

Dashboard, **Chat**.

Ask:

> How many orders came in today, and what is the total revenue?

Wait for the answer. Point at the tool-call panel.

> It called `woo__list_orders`. The panel shows the arguments, the duration and
> the outcome, because showing which tools were called is a requirement and it is
> also the only way you can tell this came from the store rather than from the
> model's imagination.
>
> Notice the window it quotes. The store is in Asia/Kolkata, so "today" runs from
> 18:30 UTC the previous day. Reasoning in UTC would put five and a half hours of
> orders on the wrong day, and the tool computes the window in the store's
> timezone and reports it so the model does not have to guess.

Now ask:

> Create a product called Brass Table Lamp priced at 2499.

Then switch to the storefront tab, reload, and show it appearing.

Then the two-upstream prompt:

> What was today's order revenue converted to EUR?

> That needed two different upstream servers. It called my WooCommerce server for
> the orders and then my currency server for the conversion, and the model chained
> them itself.

---

## 7. An external MCP client, as user B (2 minutes)

Terminal. Use the member's key you prepared.

```bash
export KEY='urumi_…'
npx @modelcontextprotocol/inspector --cli http://app.localtest.me:8080/mcp \
  --transport http --header "Authorization: Bearer $KEY" --method tools/list \
  | python3 -c 'import sys,json; d=json.load(sys.stdin); print(len(d["tools"]), "tools"); [print(" ", t["name"]) for t in d["tools"][:8]]'
```

Say:

> One URL, one key, and user B sees the tools of every enabled server. They never
> configured any of them and they cannot see the upstream credentials.

Then the same orders question through the external client:

```bash
npx @modelcontextprotocol/inspector --cli http://app.localtest.me:8080/mcp \
  --transport http --header "Authorization: Bearer $KEY" \
  --method tools/call --tool-name woo__list_orders --tool-arg period=today
```

Then show the permission boundary:

```bash
npx @modelcontextprotocol/inspector --cli http://app.localtest.me:8080/mcp \
  --transport http --header "Authorization: Bearer $KEY" \
  --method tools/call --tool-name woo__create_product \
  --tool-arg name=ShouldFail --tool-arg price=1
```

> Refused, because members are read-only by default. And that refusal happens on
> the call, not just by hiding the tool from the list. Filtering discovery alone
> is not access control: that exact mistake is a published vulnerability in
> another MCP gateway, where anyone who knew an identifier could use a server the
> interface had hidden from them.

---

## 8. Team and control: revoke, disable, kill (2 minutes)

**Revoke.** Dashboard as admin, **API keys**, revoke user B's key. Then
immediately in the terminal:

```bash
npx @modelcontextprotocol/inspector --cli http://app.localtest.me:8080/mcp \
  --transport http --header "Authorization: Bearer $KEY" --method tools/list
echo "exit code: $?"
```

> Rejected on the very next call. The gateway reads the revoked state from the
> database on every request and caches no decision.

**Disable.** Dashboard, Servers, disable `fx`. Then show its tools gone from the
chat agent's tool list and a direct call refused.

> The tools disappear, and a call to one is refused rather than merely hidden,
> because some clients cache the list and would otherwise keep trying.

**Kill a pod.** Terminal:

```bash
kubectl -n urumi delete pod -l app.kubernetes.io/component=everything-a
```

Then watch the dashboard: `everything-a` goes Unreachable with a reason, while
every other server stays Connected. Ask the chat agent another orders question to
show it still works.

> One dead upstream does not break the others. Two things make that true. Tool
> listing is served from a database catalogue rather than by calling every
> upstream, so a dead server cannot delay it. And the gateway's readiness probe
> deliberately ignores upstream health, because if it did not, one dead upstream
> would pull the whole gateway out of its Service and break calls to every other
> server.

---

## 9. The audit log (1 minute)

Dashboard, **Audit log**.

> Every call from both sections. The chat agent's calls are marked `chat` and
> attributed to me; the external client's are marked `mcp` and attributed to user
> B. That falls out of the design rather than being special-cased: the chat agent
> connects to the gateway's own MCP endpoint as the logged-in user, so it goes
> through the same authentication, the same policy filter and the same audit path
> as Claude Code would.
>
> The refused `create_product` is here too, as `denied`. An attempt is auditable,
> not just a success.
>
> There is no arguments column on purpose. Arguments contain customer names and
> emails, so the gateway stores a digest. An audit log that quietly becomes a
> second copy of personal data is a liability rather than a control.

---

## 10. Security posture (1 minute 30)

On screen: `docs/threat-model.md`, then the relevant code.

Cover four things, briefly:

1. **API keys** are hashed with HMAC-SHA256 and a server-side pepper, not
   bcrypt. The key is 32 bytes of CSPRNG output, so there is nothing to brute
   force and a deliberately slow hash would just add latency to every tool call.
2. **Upstream credentials** are AES-256-GCM encrypted at rest, write-only in the
   API, and the client's own Authorization header is stripped before any upstream
   call. The specification is explicit that a server must not pass a client's
   token through, and a published vulnerability in another gateway shows why: a
   passthrough fallback meant a fabricated header yielded full access.
3. **A malicious upstream.** Show the Servers view and explain the
   definition-pinning: each tool definition is hashed at approval, and a change
   withholds the tool pending re-approval. Explain why an aggregating gateway
   makes this worse, not better: it puts every server's descriptions into one
   model context, so one compromised server can influence how the model uses
   another's tools.
4. **What a member cannot do:** reach a write tool, see another member's audit
   entries, read any upstream credential, or starve others, since limits are
   per key.

---

## 10b. The bonus: provision a second store (2 minutes 30)

The brief's own test for this section: compare today's orders across two stores,
then delete one and show that its tools and resources are gone.

**Have this ready before you record.** Provisioning takes about 90 seconds, which
is dead air. Either start it just before this section and cut to it, or
provision ahead of time and demonstrate only the comparison and the teardown.

Turn it on first; it is off by default, because enabling it is what grants the
gateway a ServiceAccount that can manage namespaces:

```bash
helm upgrade urumi charts/platform -n urumi \
  -f deploy/values-platform-local.yaml -f deploy/values-secrets.yaml \
  --set host=app.localtest.me --set stores.enabled=true --wait
```

**Say while it comes up:** every store is a Helm release of the same chart that
installed the first one, shipped inside the gateway image. So a new store gets
the same probes, the same resource limits, the same NetworkPolicies and the same
idempotent WordPress bootstrap, with no second definition of what a store is.

In the dashboard, **Stores** → create one with the slug `bee`. Point out that the
slug becomes four things at once: the namespace, the Helm release, the hostname
and the MCP tool prefix. That is why it cannot be renamed later; renaming a store
would rename every tool an agent has already learned.

While it provisions:

```bash
kubectl get ns store-bee
kubectl -n store-bee get pods,pvc,ingress,resourcequota,limitrange
```

**Point at the quota and the LimitRange.** Those are on for a provisioned store
and off for the first one, which is installed by hand with the whole cluster to
itself. The quota caps what one store can take; the LimitRange gives a pod that
forgets to ask some limits anyway.

When it says Ready, the headline moment, in the chat agent:

> Compare how many orders came in today across the two stores: the woo store and
> the bee store. Give the count for each.

It calls `woo__list_orders` **and** `bee__list_orders` in one turn. Nothing about
that is hardcoded: the second store registered its own MCP server when it came
up, and the prefix is what makes the two legible to the model.

Then isolation, which is the claim worth proving rather than asserting:

```bash
# store-bee's MCP server cannot reach store-a's database
kubectl -n store-bee exec deploy/bee-store-woo-mcp -- \
  node -e "const s=require('net').connect(3306,'store-a-store-mariadb.store-a.svc.cluster.local');
           s.setTimeout(5000);
           s.on('connect',()=>console.log('REACHED IT'));
           s.on('timeout',()=>console.log('blocked'));
           s.on('error',e=>console.log('blocked:',e.code));"
```

Then delete it from the dashboard and show what went:

```bash
kubectl get ns store-bee          # NotFound
helm -n store-bee list            # empty
kubectl get pv | grep store-bee   # nothing
```

and in the chat agent, ask about the bee store again: its tools are gone, so the
agent has nothing to call.

**The honest line to say here:** three of the four bugs in this feature were only
reachable by killing the provisioner mid-install on purpose. The bootstrap Job
used to be a Helm hook, which deadlocked against woo-mcp's readiness probe on the
very first install of a brand new store; a killed Helm leaves the release locked
in `pending-install`; and the bootstrap script was not idempotent against a
half-installed plugin directory. None of them could happen on a store that had
ever worked, which is exactly why they survived so long.

## 11. Local to production (1 minute 30)

On screen: `deploy/values-local.yaml` and `deploy/values-prod.yaml` side by side,
then `docs/production.md`.

> Same charts. The difference is the ingress hosts, TLS on, replica counts,
> resource sizes, the image registry, the Host allowlist and cookie security.
> Nothing structural. No template is conditional on the environment.
>
> That works because the local cluster is k3d running the same k3s version as the
> VPS target, with the same bundled Traefik, so one set of plain Ingress
> manifests serves both. I chose k3d over minikube partly for that and partly
> because minikube's default network plugin does not enforce NetworkPolicy at
> all, so the isolation I just demonstrated would have been accepted and silently
> ignored.

Then upgrade and rollback:

```bash
helm -n store-a history store-a
helm -n store-a upgrade store-a charts/store \
  -f deploy/values-local.yaml -f deploy/values-secrets.yaml \
  --set store.host=shop.localtest.me --set wordpress.php.memoryLimit=320M --wait
helm -n store-a history store-a
helm -n store-a rollback store-a --wait
```

Then reload the storefront to show the order is still there.

> A rollback restores manifests, not data. It will not undo a database
> migration, so the real recovery path is the PVC plus a dump taken beforehand.
> The document has the commands.

---

## 12. Close (30 seconds)

```bash
make verify
```

Let the pass/fail table fill the screen.

> Twenty-six assertions covering every item in the definition of done, run
> against the live cluster, in one command. `STATUS.md` lists what is not done and
> the limitations I know about, including that rate limits are per replica and
> that cluster credentials bypass the network isolation.

---

## What to cut if you are over time

In order:

1. The persistence demonstration in section 3 (pod delete and reload).
2. The upgrade and rollback commands in section 11; describe them instead.
3. Section 10b's provisioning wait. Provision the second store before recording
   and keep only the cross-store comparison and the teardown, which are the two
   moments that actually show something.
3. The `get_order` PII masking, if you were planning to show it.

Do **not** cut: the two-upstream prompt, the revoke, the disable, the pod kill,
or the audit log. Those are named requirements in the brief.
