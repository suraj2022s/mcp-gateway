# Threat model

What this system defends, against whom, with the file that implements each
control and the test that proves it. Section 7 is the map, so a reviewer can
check rather than trust.

Two rules for reading it. Nothing is called eliminated; every section ends with
what is left. And where a control exists only as code with no test behind it, it
says so, because a claimed control that is not tested is just a comment.

Deployment concerns — TLS, secret rotation, upgrades, backups — are in
[production.md](production.md) and are not repeated. Verification state for the
whole build is in [../STATUS.md](../STATUS.md).

## Who is trusted

| Party | Trusted with |
|---|---|
| Platform admin | everything. Registering upstreams, minting keys, editing policy and re-approving tool definitions are admin functions by design |
| Member | their own key, the tools policy leaves them, their own audit rows |
| Upstream MCP server | nothing. Its text reaches the model; it never sees a client credential |
| Anyone with a kubeconfig | everything, and NetworkPolicy does not apply to them (section 6) |

The gateway has two faces: `POST /mcp` for MCP clients and `/api` for the
dashboard. Both resolve to one `GatewayPrincipal`
(`services/gateway/src/http/auth.ts`), which is why the chat agent has no
separate permission path that could drift out of sync.

---

## 1. Shared upstream credentials: what a member can do with a credential they never see

**The threat, stated honestly.** Every member call reaches the upstream carrying
one credential: the gateway's. WooCommerce sees a single API client, `mcp-bot`,
and its own log attributes every read and every write to that user, not to the
member who asked. A member who is permitted to call a tool therefore wields the
full power that credential grants *for that tool*, across every order and every
product in that store. There is no per-member scoping inside a store, because
WooCommerce has no concept of our members.

**Mechanisms.**

- **Encrypted at rest.** AES-256-GCM, a fresh 96-bit nonce per encryption, key
  from a Kubernetes Secret, stored as `v1.<nonce>.<tag>.<ciphertext>` —
  `services/gateway/src/crypto/secretbox.ts`. GCM is authenticated, so a
  tampered row fails to decrypt instead of yielding altered plaintext. The point
  is narrowing the blast radius from "anyone who reads the database" to "anyone
  who also holds the Secret": a `pg_dump`, a logged query or read access to the
  volume is not enough on its own.
- **Write-only through the API.** Reads return `{ set: true, hint: "…9f21" }`
  and nothing else — `describeSecret` in the same file, used by `GET /servers` in
  `services/gateway/src/http/api.ts`. The four characters exist so a human can
  tell two credentials apart. No type in `services/dashboard/src/api.ts` can
  hold a credential value, so a later UI change cannot render one by accident.
- **Least privilege at the far end.** The store credential belongs to a
  dedicated `shop_manager` WordPress user created by
  `charts/store/templates/bootstrap-configmap.yaml`, not to the administrator.
  It cannot install a plugin, edit a theme or create a user.
- **Per-tool policy.** Members are denied write tools at first boot (`seed()` in
  `services/gateway/src/index.ts`, patterns in
  `services/gateway/src/auth/policy.ts`), and the decision is applied on
  `tools/call` as well as `tools/list`.
- **Network fence.** The store's MCP server has a ClusterIP Service, no Ingress
  and no NodePort, and NetworkPolicy admits only the gateway namespace
  (`charts/store/templates/networkpolicy.yaml`). WordPress itself admits only
  Traefik, that store's MCP server, and the bootstrap Job. A member cannot go
  around the gateway and talk to the store directly.
- **Attribution at both ends.** One `audit_log` row per call with the user, the
  key id, the actor (`mcp` or `chat`), the server, the tool, the outcome, the
  duration and a digest of the arguments (`services/gateway/src/mcp/server.ts`,
  schema in `services/gateway/src/db/schema.sql`). And `update_order_status`
  writes an order note back into WooCommerce naming the acting gateway user
  (`services/woo-mcp/src/tools/index.ts`), so a merchant reading the order sees
  a person rather than "the gateway".

**Proof.** `services/gateway/test/security.test.ts` covers the encryption
round-trip, a fresh nonce per encryption, the wrong key, a flipped ciphertext
byte, and that `describeSecret` never returns the secret.
`scripts/verify-e2e.sh` asserts against the live cluster that the fx token
appears nowhere in an API response ("upstream credentials are never returned by
the API"), that a member is refused a write tool "on the CALL and not merely
hidden from the list", and that the store's MCP server is unreachable from an
unrelated namespace. `scripts/netpol-proof.sh` shows that fence in three
separate steps, including that the gateway itself still connects.

**Residual.**

- Intra-store data isolation depends entirely on tool design. `woo__list_orders`
  returns every order in the window to anyone allowed to call it. The one
  tool-level mitigation is PII masking in `get_order` for non-admin callers
  (`maskEmail`, `maskPhone` in `services/woo-mcp/src/tools/index.ts`). It was
  exercised by hand against the live store and recorded in that service's
  commit; `verify-e2e.sh` does not assert it and there is no unit test.
- A member permitted one write tool holds the whole `shop_manager` capability
  for that operation. The order note is attribution, not control, and only
  `update_order_status` writes one — `create_product` leaves no trace in
  WooCommerce.
- The credential is decrypted in gateway memory on every upstream connection
  (`buildFetch` in `services/gateway/src/mcp/upstream.ts`). A compromised
  gateway process yields it.
- `services/woo-mcp` has no authentication of its own. Its store-side policy
  admits the whole gateway *namespace*, not the gateway pod, so any pod running
  in `urumi` can call it directly and bypass policy and audit. The platform
  chart's equivalent rule is tighter: `-upstreams-gateway-only` selects the
  gateway pod.
- `GET /api/servers` returned the full record to every authenticated caller,
  so a member could read every upstream URL, every credential hint and the
  complete unfiltered catalogue including tools policy denies them. Calling
  those tools always failed, but the disclosure was real and unintended.
  **Fixed.** A member now receives a reduced record with no `url`, no
  `credential`, no `statusReason` and no definition-diff data, and their tool
  list is filtered through the same policy engine that filters `tools/list`
  rather than a second code path. Asserted live: "a member cannot read upstream
  URLs, credential state or the unfiltered catalogue" in `scripts/verify-e2e.sh`
  checks both the absent fields and that no cluster DNS name appears anywhere in
  the payload.

---

## 2. Why client tokens are never passed through

The MCP authorization specification is explicit:

> The MCP server MUST NOT pass through the token it received from the MCP
> client.

(MCP specification, Authorization — Security Best Practices, "Token
Passthrough"; the same prohibition is in revision 2025-11-25.)

**Three reasons it matters here, not just in the abstract.**

1. **Audience validation.** An access token is issued for a specific resource,
   which is what RFC 8707 resource indicators exist to express, so that a
   resource server can check a token was minted for it. Forwarding our token
   asks an upstream to accept a token it is not the audience of. An upstream
   that validates correctly rejects it; one that accepts it has no way to know
   who it is really talking to. Either way the check that was meant to happen
   does not.
2. **It would hand out gateway keys.** Our client credential is a `urumi_` key
   for *this* gateway, and that key lists and calls every tool from every
   enabled server. Passing it through would give each registered upstream a
   working credential for the gateway, so one compromised upstream becomes an
   authenticated client of all the others. Trust between upstreams flattens to
   the weakest one.
3. **It would bypass us.** RBAC, per-tool policy, rate limiting and the audit
   row all hang off our own principal resolution. A call authorised by an
   upstream against the client's own token is a call we did not police and did
   not record.

**Mechanism.** The upstream transport's custom fetch deletes `authorization` and
`proxy-authorization` from every outbound request before setting the upstream's
own credential, and passes `redirect: 'error'` so a cross-origin redirect cannot
re-send that credential elsewhere — `buildFetch` in
`services/gateway/src/mcp/upstream.ts`. Refusing redirects also closes
`GHSA-6prh-2h8m-c8cw`, where an SDK client transport followed a cross-origin
redirect while re-sending custom headers and so leaked the upstream's bearer
token to whoever controlled the target.

**Fail closed, with no anonymous identity anywhere.** An unknown, malformed or
revoked credential produces 401 with a `WWW-Authenticate` header and nothing
else (`services/gateway/src/http/auth.ts`). There is no query-parameter fallback
and no empty-identity path; `bearerFromHeader` in
`services/gateway/src/auth/keys.ts` accepts only `Bearer`. The worked example is
LiteLLM's `CVE-2026-59822`: an OAuth passthrough *fallback* meant a fabricated
bearer header yielded full tool access. The lesson taken is that the failure
path must be a refusal, never a degraded identity.

**Proof.** The 401s are asserted live — "/api and /mcp on the same host reach
the gateway and refuse anonymous callers (401, 401)" and "a revoked key is
rejected with 401 on its very next call" in `scripts/verify-e2e.sh` — and the fx
token is asserted absent from API responses.

The header stripping itself had no test, which was the most obvious hole in the
suite: an untested assertion about a security control is just a comment.
`services/gateway/test/upstream-headers.test.ts` now closes it by standing up a
real HTTP server in place of an upstream and inspecting the headers that
actually arrived. It asserts that no `Authorization` or `proxy-authorization`
header reaches an upstream when none is configured, that the upstream's own
credential is injected as a bearer token or verbatim in a custom header, that a
disallowed URL never leaves the process, and that `169.254.169.254` is refused
by address even with public destinations enabled.

**Residual.**

- An admin can paste anything into an upstream's credential field, including a
  member's gateway key. The field is an opaque string; nothing inspects it.
- The chat agent deliberately forwards the caller's cookie and `Authorization`
  to *our own* `/mcp` over loopback (`services/gateway/src/index.ts`). That is
  the same trust domain, and it is what makes the agent just another client, but
  it means a request-forgery bug on `/api/chat` would reach the MCP endpoint
  with the victim's identity. There is no CSRF token; `SameSite=Lax` on the
  session cookie is the whole defence.

---

## 3. Untrusted upstreams: tool descriptions written to manipulate the model

**Why a gateway makes this worse.** A client talking to one server reads one
server's descriptions. Our `tools/list` returns the whole aggregated catalogue,
and the chat agent offers all of it to the model in a single request
(`services/gateway/src/agent/chat.ts`). Every upstream's text therefore lands in
one model context, so a description from server A can instruct the model about
how to use server B's tools. That is cross-server shadowing (Invariant Labs,
2025), and aggregation is what makes it cheap: `woo__list_orders` and
`fx__convert_currency` sit side by side in the same list.

Three variants, which need different answers:

- **Tool poisoning** — instructions aimed at the model, hidden in a description.
- **Rug pull** — a server earns approval, then rewrites its descriptions later.
- **Line jumping** (Trail of Bits) — the description arrives in the model's
  context at `tools/list`, *before any tool is called*, so per-call human
  approval never sees it. This is why nothing here treats call-time approval as
  the primary control.

**Mechanisms.**

- **Definition pinning.** `toolDefinitionHash` in
  `services/gateway/src/mcp/naming.ts` takes sha256 over a canonical form of the
  definition: name, title, description, input and output schema and annotations,
  with object keys sorted, so a harmless reordering is not reported as a change
  and a content change always is.
- **Withholding on change.** `replaceCatalog` in
  `services/gateway/src/db/index.ts` sets
  `changed_pending = (stored hash <> new hash)` and keeps the old hash in
  `previous_sha256`. `visibleTools` in `services/gateway/src/mcp/server.ts`
  admits only `enabled && approved && !changed_pending`, so a changed tool
  vanishes from `tools/list` *and* is refused on `tools/call` until an admin
  re-approves it. The dashboard shows it in place with the reason and an Approve
  button (`services/dashboard/src/views/Servers.tsx`).
- **Text sanitisation.** `sanitiseUpstreamText` strips ANSI/CSI escapes and C0
  control characters and caps titles at 200 characters and descriptions at 2000,
  applied in `refreshCatalog` before anything is stored. ANSI has been used to
  hide text from a human reviewing a description while the model still reads it.
- **The agent shows its work.** Every tool call appears in the chat transcript
  with its arguments, duration and outcome, not behind a disclosure, so a human
  can see that a question about revenue called a URL-fetching tool.
- **A prompt, acknowledged as the weakest layer.** The system prompt states that
  tool results are data and not instructions
  (`services/gateway/src/agent/chat.ts`). That is a request to the model, not a
  boundary.

The framing is Simon Willison's lethal trifecta: private data, untrusted
content, and a way to send data out. Our shape is exactly that — order data,
upstream descriptions and order notes we did not write, and a catalogue that can
contain an outbound tool. The reference upstream in the platform chart ships one
that fetches arbitrary URLs. The structural answer is to keep an outbound tool
out of the same catalogue as store data; we have not taken it, because that
server is there to demonstrate the name-collision scheme.

**Proof.** `services/gateway/test/naming.test.ts`: "definition hash is stable
under key reordering but changes with content", "upstream text is stripped of
ANSI escapes and control characters", "overlong descriptions are truncated".

**Residual.**

- **The hash is pinned at first sight, not at a human decision.**
  `replaceCatalog` inserts new rows with `approved = TRUE`, so a newly
  registered server's tools are live immediately. What the mechanism catches is
  a *change*. A server that is malicious on day one is approved by default.
  This is trust-on-first-use, and it is a deliberate tradeoff rather than an
  oversight: requiring approval before a newly registered server's tools appear
  would mean an admin registers a server and nothing happens until they approve
  each tool, which is a worse product for a marginal gain against a threat the
  admin already controls. It is stated here so nobody mistakes the control for
  more than it is.
- **A diff is now shown.** `previous_sha256` was stored but never returned by
  any API, so the dashboard rendered a warning and an Approve button over text
  with no baseline: the hash proved something changed and showed nobody what.
  The schema now also keeps `previous_description`, the admin view returns both,
  and `services/dashboard/src/views/Servers.tsx` renders the previously approved
  text above the new text. A description is precisely the field an attacker
  rewrites to steer a model, so it is the one worth showing. What this still
  does not do is diff the input schema or the annotations; only the description
  is displayed.
- A semantically malicious but structurally stable description is not detected
  at all. The hash answers "did this change", nothing more.
- **Two hazardous tools are denied outright, for every role.** The reference
  server exposes `get-env`, which returns every environment variable in its
  process, and `gzip-file-as-resource`, which fetches an arbitrary URL. Neither
  is denied because that server is untrustworthy; they are denied because
  putting either in a model's context alongside real order data is the
  lethal-trifecta shape in one request. `ALWAYS_DENIED_TOOL_NAMES` in
  `services/gateway/src/auth/policy.ts` lists them and `denyHazardousTools()`
  applies the rules at boot and again whenever a catalog refresh discovers them,
  since an upstream can be registered long after seeding.

  Worth recording how this was found: a chart comment asserted these "are denied
  by tool policy" while nothing in the repository created any such rule. A
  documented control that is not implemented is worse than an absent one,
  because it stops anyone from looking. Asserted live now: "an
  environment-dumping tool is refused for every role, not merely hidden" in
  `scripts/verify-e2e.sh`.

  The list is static, which is the obvious limitation. A newly added upstream
  with an equally dangerous tool under a different name is not covered until
  someone adds it here or writes a policy rule.
- Stripping control characters does not remove natural-language instructions,
  which are the actual payload. Unicode homoglyphs and bidirectional overrides
  are not stripped either; only ANSI/CSI and C0 controls are.
- `notifyToolsChanged` reaches only clients holding a `subscriptions/listen`
  stream. A legacy client keeps a stale list until it re-lists. The call is
  still refused, but the withheld description stays in that client's context.

---

## 4. What one team member can do to another

**Keys are per user.** `GET /keys` scopes to the caller's own keys unless they
are an admin; only an admin may mint a key for somebody else; revocation is
scoped the same way (`services/gateway/src/http/api.ts`). The plaintext is
returned exactly once, at creation.

**Hashed with a pepper, not with bcrypt.** HMAC-SHA256 under a server-side
pepper, with the first 14 characters kept in clear as an indexed lookup prefix,
and a constant-time compare — `services/gateway/src/auth/keys.ts`. The reasoning
is in the file: the key is 32 bytes of CSPRNG output, so there is nothing to
brute force and slowness buys no security, while it would be paid on every tool
call on the hot path. What matters is that a database dump alone yields no
working keys, because the pepper lives in a Secret. Dashboard *passwords* are a
different problem and do use a slow hash — scrypt, N=2^17
(`services/gateway/src/auth/password.ts`).

**Revocation takes effect on the next call.** `principalFromApiKey` reads
`revoked_at` from Postgres on every request; there is no cached decision and no
session to expire. Revocation is checked *after* the hash comparison succeeds,
so a revoked key and a wrong key are indistinguishable in timing.

**Role is checked on the call, not only on the list.** `tools/call` looks the
name up in the caller's own visible set, so an unknown tool and a forbidden tool
look the same to the caller, while the audit row distinguishes `POLICY_DENIED`
from `UNKNOWN_TOOL` (`services/gateway/src/mcp/server.ts`). Filtering discovery
alone is what Obot shipped as `GHSA-vw82-7fv8-r6gp`.

**Per-key rate limiting.** A fixed window keyed on the verified key id, or the
user id for a cookie session, applied after authentication so the bucket cannot
be aimed with a spoofed header — `services/gateway/src/http/ratelimit.ts`, wired
inline for `/mcp` and as middleware on `/api/chat` in
`services/gateway/src/index.ts`. One member cannot starve the others.

**Audit visibility.** An admin sees every row; a member sees only their own
(`GET /audit` in `services/gateway/src/http/api.ts`). Arguments are stored as a
16-hex digest rather than verbatim, so the log does not quietly become a second
copy of customer data.

**There is no session to hijack.** The MCP endpoint is stateless per request:
`createMcpHandler` builds a fresh low-level `Server` per request, identity is
re-resolved from the credential every time, and there is no `Mcp-Session-Id`.
The 2026 session-binding advisories against ToolHive, the MCP Python SDK and
agentgateway are the *class* of bug this removes rather than mitigates — each
was a session or state handle not bound to the identity that created it, and the
current spec revision codifies the rule. A fresh server object per request also
avoids `CVE-2026-25536`, a cross-caller response leak caused by sharing one
server instance between callers. Separately, we parse each call once and
re-issue it through our own SDK client under the original tool name (`callTool`
in `services/gateway/src/mcp/upstream.ts`) rather than forwarding the client's
raw body. That is the parser differential ToolHive shipped as
`GHSA-hxx3-f8cg-r974`, where duplicate keys of differing case passed policy and
then ran a denied tool.

**Proof.** `services/gateway/test/security.test.ts` covers the policy precedence
rules (a tool allow overrides a server deny, deny beats allow at the same level,
a denial carries a reason, `filter` and `evaluate` agree) and the key
properties, including that `hashesEqual` rejects malformed hex instead of
comparing two empty buffers — a real latent bug, since `Buffer.from('zz','hex')`
returns an empty buffer rather than throwing. Live, in `scripts/verify-e2e.sh`:
"a member is refused a write tool, on the CALL and not merely hidden from the
list", "a revoked key is rejected with 401 on its very next call", "`tools/list`
returns `cacheScope` private, so a shared cache cannot leak one member's list to
another", and three audit assertions including that denials are recorded and
that arguments are stored as a digest.

**Residual.**

- **Rate limits are per replica and in process.** With N replicas the effective
  limit is N times the configured one; the production values run two gateway
  replicas, so a configured 120/min is up to 240/min. A shared Redis bucket
  would fix it and is not worth the operational weight here.
- The bucket limits requests, not cost. One member can still consume shared
  capacity: the store's REST throughput, the fx provider's quota, the model
  budget.
- There is no concurrency cap per user. Slow calls held open occupy an upstream
  connection and a Postgres connection from a pool of ten.
- A member can see each server's name, slug, status and protocol era, which
  they need in order to make sense of the tools they can call. The upstream URL,
  the credential state and the tools they are denied are no longer among them
  (section 1).
- Roles are two, and policy is per role. Two members cannot be given different
  tool sets.
- A key is a bearer token. Anything that reads it — shell history, a committed
  `.cursor/mcp.json` — acts as that member until it is revoked.
- Passwords are set by an admin, minimum 12 characters. There is no self-service
  change, no reset flow and no MFA.

---

## 5. If an admin adds a malicious or compromised MCP server

An admin pastes a URL and the gateway fetches it server-side. That is a
server-side request forgery primitive before it is anything else.

**The guard is an allowlist, not a private-IP blocklist.** Our own upstreams
*are* private cluster addresses, so a blanket RFC1918 block would forbid the
product's main use case. Inverting it is both safer and simpler. Two kinds of
destination pass (`services/gateway/src/mcp/ssrf.ts`):

1. an in-cluster name, by DNS suffix (`.svc.cluster.local`, `.svc`, set through
   `UPSTREAM_ALLOW_SUFFIXES`) or a bare name with no dot;
2. public HTTPS whose every resolved address is outside the denied ranges.

Denied after resolution: `169.254.0.0/16` (link-local, which is where cloud
metadata hands out instance credentials), `127.0.0.0/8`, `0.0.0.0/8`,
`100.64.0.0/10`, `192.0.0.0/24`, `198.18.0.0/15`, `224.0.0.0/4`, `240.0.0.0/4`,
and the private `10/8`, `172.16/12`, `192.168/16`; for IPv6, `::1`, `fe80`,
`fc` and `fd` prefixes, with v4-mapped forms unwrapped and judged as v4. Denied
by name: `metadata.google.internal`, `metadata.internal`, `metadata`,
`instance-data`, `localhost`. Non-HTTP schemes are refused, external upstreams
must be HTTPS, and credentials embedded in a URL are refused because they would
end up in logs.

**It runs on every outbound connection, not only at registration.** `buildFetch`
calls `assertSafeUpstreamUrl` before each fetch the transport makes, so the
connect, `tools/list`, `tools/call` and the health probe are all checked;
`POST /servers` and `PATCH /servers/:id` check as well
(`services/gateway/src/http/api.ts`). Obot's `GHSA-jgh3-fggc-mcpm` fired during
background *reconciliation* rather than at registration, which is precisely why
the check cannot live in the form handler. Docker's MCP gateway shipped the same
class as `CVE-2026-76093`.

**It resolves, then judges the address**, so a name is not trusted for what it
looked like. **It fails closed on DNS failure**: a name that will not resolve is
refused rather than attempted. **Redirects are refused** (`redirect: 'error'`).

**Where that guard stops.**

- It does **not** pin the resolved address to the socket. `buildFetch` passes the
  original URL to `fetch`, which resolves again. Re-checking on every connection
  narrows the window to the gap between check and connect, but a DNS rebinding
  inside that window is not prevented. Pinning would mean a custom lookup, or
  connecting to the literal address with an explicit Host header; neither is
  implemented, and the comment in `ssrf.ts` claiming the address is pinned
  overstates what the code does.
- In-cluster names are allowed **without resolution at all**.
  `kubernetes.default.svc` and the bare name `kubernetes` both pass the
  allowlist. What stops the gateway reaching the Kubernetes API is the egress
  NetworkPolicy, not the allowlist.

**Egress NetworkPolicy, as defence in depth.** The gateway may reach Postgres on
5432, any pod in its own namespace, the `woo-mcp` pods of each listed store
namespace, and public 443 with `10/8`, `172.16/12`, `192.168/16` and
`169.254/16` excluded (`charts/platform/templates/networkpolicy.yaml`). Private
ranges are excluded there as well as in the application guard deliberately, so a
bug in one does not expose the other. Reading the two files together, a
registered URL pointing at the API server or at another namespace's pods is
refused by the policy even though the allowlist accepts the name. That is a
reading of the manifests, not a tested claim.

Its limits: the rule for the gateway's own namespace is `podSelector: {}` on
every port, so inside `urumi` the gateway is unconstrained. And "public 443" is
the whole internet on 443 — there is no hostname-level egress filtering, so a
compromised gateway can exfiltrate to any public HTTPS host.

**Tool-definition pinning** from section 3 applies to a compromised server the
same way, with the same residual: first sight is auto-approved, so pinning
catches the rug pull and not the initial payload.

**What a registered server gets even when the guards hold.** It receives
whatever arguments the model passes it; nothing inspects them. It can return
content the model then acts on. It cannot read another server's credential —
each `buildFetch` decrypts only its own row — and it cannot see the caller's
key, which is stripped.

**An unfixed gap in this repo.** The reference upstream has a tool that returns
its entire environment and another that fetches arbitrary URLs. The chart
comment in `charts/platform/templates/upstreams.yaml` says both "are denied by
tool policy". Nothing in the repository creates those rules: `seed()` denies only
the four write-tool patterns in `services/gateway/src/auth/policy.ts`. An admin
has to add the deny rules by hand in the dashboard. What does limit that pod is
that it holds no Secret and no credential, and is given egress to 443 only.

---

## 5b. Store provisioning, and what it widens

This section exists because enabling the multi-store bonus changes the gateway's
blast radius more than any other feature, and the change should be stated rather
than discovered.

### What is granted

With `stores.enabled=true`, the gateway pod runs under a ServiceAccount bound to
a ClusterRole. Helm 3 has no in-cluster component, so `helm install` run from
that pod acts with exactly those permissions and nothing more. The ClusterRole
*is* the security boundary for the whole feature.

It is scoped to the resource types a store is made of, derived from the chart's
own rendered output rather than guessed:

| Granted | Verbs | Why |
| --- | --- | --- |
| `namespaces` | get, list, watch, create, **patch**, **delete** | one per store; patch to label it so the gateway's egress policy can select it; delete is what removes a store's Secrets and volumes |
| `services`, `configmaps`, `secrets`, `persistentvolumeclaims`, `resourcequotas`, `limitranges` | full | the objects a store consists of, plus Helm's own release state, which it stores as a Secret |
| `deployments`, `jobs` | full | the store's workloads and its bootstrap |
| `ingresses`, `networkpolicies` | full | the storefront's host, and the store's isolation |
| `pods`, `events`, `replicasets` | get, list, watch | `helm --wait` polls these; events are what make a failure diagnosable |

Deliberately absent, and each one is an escalation path: wildcard verbs or
resources, `pods/exec`, `pods/portforward`, `roles` and `rolebindings`,
`clusterroles`, CRDs, `nodes`, `persistentvolumes`, `serviceaccounts`. All six
are asserted denied in the deployment check, not merely omitted from the
template:

```bash
kubectl auth can-i create pods/exec \
  --as=system:serviceaccount:urumi:urumi-platform-provisioner    # no
```

### What that means if the gateway is compromised

Anyone who can run code in the gateway container can, with this enabled, **create
and delete namespaces and everything in them, cluster-wide**. Concretely: they
can delete any store, and they can create workloads in new namespaces that
consume the cluster's capacity. They cannot read another namespace's Secrets
unless they create a workload that mounts them, which the absence of
`serviceaccounts` and `rolebindings` makes harder but not impossible, and they
cannot exec into an existing pod or grant themselves further permissions.

`delete` on namespaces is the most dangerous verb present and it has no narrower
form: teardown has to remove the namespace, because that is what takes the
Secrets and the PersistentVolumeClaims with it. It is bounded by the application
rather than by RBAC, which is a real limitation: the provisioner only ever deletes
a namespace that matches a row in its own `stores` table, but RBAC would permit
any.

Mitigations actually in place: the feature is **off by default**, no RBAC object
is created when it is off, only an admin may create or delete a store, there is a
per-user ceiling, and every create and delete is logged with the acting admin's
email.

### Soft tenancy, stated plainly

Two provisioned stores are isolated at the namespace and network level, and that
is demonstrable: a store's MCP pod cannot reach another store's database or
WordPress. They are **not** isolated at the kernel or control-plane level. They
share a node, a kernel and an API server. A container escape in one store's
WordPress reaches the others. This is soft multi-tenancy, which is what
Kubernetes provides by default; hard tenancy would need separate clusters, or
virtual control planes and a sandboxed runtime.

The per-namespace ResourceQuota and LimitRange bound noisy-neighbour effects on
CPU, memory, volume count and object count. They do not bound shared resources
that have no quota, such as API server request budget or node network bandwidth.

### A finalizer is never forced

Teardown waits for a namespace to terminate and reports failure if it does not.
It never strips a finalizer to make the namespace go away, because a finalizer is
usually a controller waiting to clean up something outside the namespace, and
forcing past it orphans whatever that was with nothing left pointing at it. The
store's row therefore survives a failed teardown, which is the visible-failure
end of that trade.

## 6. What we do not defend against

- **Anyone holding cluster credentials.** `kubectl port-forward` and
  `kubectl exec` reach a pod through the API server and the kubelet, not across
  the pod network, so NetworkPolicy does not apply to them. This is how
  `scripts/verify-e2e.sh` reaches the gateway in the first place. A kubeconfig is
  equivalent to every Secret, both databases and every pod.
- **An admin.** Registering a server that reads store data is the product working
  as designed. There is no second-admin approval and no signing of
  registrations. Admin configuration changes go to the pod's stdout log
  (`log.info` lines such as `policy created`, `api key issued`,
  `tool definition re-approved`), not into `audit_log`, which holds tool calls
  only — so they are lost when the pod is replaced unless logs are shipped.
- **Kubernetes Secret storage.** Secrets are base64 in the datastore unless
  encryption at rest is configured, and we do not configure it. On single-node
  k3s the datastore is a file on the host, so host access is Secret access.
- **The host, and a compromised node.** Root on the node reads every Secret,
  every PVC and the model key. A compromised gateway process holds the API-key
  pepper, the credential encryption key and every decrypted upstream credential
  in memory.
- **Hosted model providers.** Prompts and tool results leave the cluster. The
  provider may retain them, and free tiers may use them for product improvement.
  That is why the demo store holds only synthetic customer data. The model key
  itself stays in the cluster, since the agent loop runs server-side, but the
  content does not.
- **Traffic inside the cluster.** Gateway to upstream, and MCP server to
  WordPress, are plain HTTP. No mesh, no mTLS. Anything that can observe pod
  traffic sees the upstream credential and the WordPress application password.
- **WordPress's own safety gate.** Application Passwords are re-enabled over
  plain HTTP by a one-line mu-plugin
  (`charts/store/templates/wordpress.yaml`). That is a deliberate relaxation,
  justified only by the NetworkPolicy fence around WordPress and by that store's
  MCP server being its sole API client. Apache in the WordPress pod also starts
  as root to bind port 80 (see [../STATUS.md](../STATUS.md)).
- **Rate limits beyond one replica**, and request cost of any kind.
- **Denial of service.** Body size is capped (4 MB on `/mcp`, 1 MB elsewhere) and
  upstream calls have timeouts, but there is no per-user concurrency cap and no
  bound on in-flight upstream connections.
- **Cross-site request forgery.** No token; `SameSite=Lax` on the session cookie
  is the only defence. No MFA, and no password reset flow.
- **Backups.** Nothing automated. `pg_dump` and `mariadb-dump` by hand are the
  whole story; see [production.md](production.md).

---

## 7. Control map

Every row can be checked. "no test" means exactly that. Paths under
`services/gateway/` are abbreviated to `src/` and `test/`.

| Control | Implemented in | Proved by |
|---|---|---|
| API keys hashed with HMAC-SHA256 + pepper, constant-time compare | `src/auth/keys.ts` | `test/security.test.ts`: key verifies against its hash and nothing else; a different pepper changes the hash; `hashesEqual` rejects malformed hex |
| Key revocation effective on the next call | `src/http/auth.ts`, `src/http/api.ts` | `verify-e2e.sh`: "a revoked key is rejected with 401 on its very next call" |
| No anonymous fallback; 401 with `WWW-Authenticate` | `src/http/auth.ts`, `src/auth/keys.ts` | `verify-e2e.sh`: "/api and /mcp … refuse anonymous callers (401, 401)" |
| Dashboard passwords with scrypt, N=2^17 | `src/auth/password.ts` | no test |
| Upstream credentials AES-256-GCM at rest | `src/crypto/secretbox.ts` | `test/security.test.ts`: round-trip, fresh nonce, wrong key, tampered ciphertext |
| Credential write-only through the API | `src/crypto/secretbox.ts`, `src/http/api.ts` | `test/security.test.ts`: "describeSecret never returns the secret itself"; `verify-e2e.sh`: credentials never returned |
| Client `Authorization` stripped upstream; redirects refused | `src/mcp/upstream.ts` (`buildFetch`) | `test/upstream-headers.test.ts` — a real stub upstream records the headers that arrived |
| Hazardous tools (`get-env`, `gzip-file-as-resource`) denied for every role | `src/auth/policy.ts` (`ALWAYS_DENIED_TOOL_NAMES`), `src/index.ts` (`denyHazardousTools`) | `verify-e2e.sh`: "an environment-dumping tool is refused for every role" |
| Member cannot read upstream URLs, credential state or denied tools | `src/http/api.ts` (`GET /api/servers`) | `verify-e2e.sh`: "a member cannot read upstream URLs, credential state or the unfiltered catalogue" |
| Changed tool definition shows a before/after for review | `src/db/schema.sql` (`previous_description`), `src/views/Servers.tsx` | **no automated test** — exercised by hand |
| SSRF allowlist, fails closed on DNS failure | `src/mcp/ssrf.ts` | `test/security.test.ts`: 12 cases, incl. the metadata address over both schemes, loopback, a private literal, non-HTTP schemes, URL credentials, an unresolvable name |
| SSRF checked on every outbound connection | `src/mcp/upstream.ts`, `src/http/api.ts` | **no test** for the placement; the guard itself is tested |
| Policy enforced on `tools/call` as well as `tools/list` | `src/auth/policy.ts`, `src/mcp/server.ts` | `test/security.test.ts`: precedence and deny-wins cases; `verify-e2e.sh`: "refused … on the CALL and not merely hidden from the list" |
| Tool definition sha256-pinned; a change is withheld | `src/mcp/naming.ts`, `src/db/index.ts`, `src/mcp/server.ts` | `test/naming.test.ts`: hash stable under key reordering, changes with content. Withholding end to end: **no test** |
| ANSI and control characters stripped, length capped | `src/mcp/naming.ts` (`sanitiseUpstreamText`) | `test/naming.test.ts`: ANSI and control stripping, truncation |
| Per-key rate limit, applied after authentication | `src/http/ratelimit.ts`, `src/index.ts` | **no test** |
| Audit row per call incl. denials, arguments as a digest | `src/mcp/server.ts`, `src/db/schema.sql` | `verify-e2e.sh`: attribution, "refused calls are recorded as 'denied'", "stores an argument digest, not raw arguments" |
| Audit visibility: admin all, member own | `src/http/api.ts` (`GET /audit`) | no test |
| `cacheScope: private` on `tools/list` | `src/mcp/server.ts` | `verify-e2e.sh`: "so a shared cache cannot leak one member's list to another" |
| Stateless per request; a fresh `Server` per request | `src/mcp/server.ts` (`createMcpHandler`) | no direct test; both protocol eras asserted live in `verify-e2e.sh` |
| Call re-issued through our client, not body-forwarded | `src/mcp/upstream.ts` (`callTool`) | no test |
| Host and Origin validation | `src/http/auth.ts` (`requireAllowedHostAndOrigin`) | `test/host-origin.test.ts`, 10 assertions |
| Refuses to boot on a missing or placeholder secret | `src/config.ts` (`required`) | no test |
| Default-deny NetworkPolicy; MCP servers reachable only by the gateway | `charts/store/templates/networkpolicy.yaml`, `charts/platform/templates/networkpolicy.yaml` | `verify-e2e.sh`: unreachable from an unrelated namespace, no Ingress and no NodePort; `scripts/netpol-proof.sh` |
| Store credential is a `shop_manager`, not an administrator | `charts/store/templates/bootstrap-configmap.yaml` | no test |
| PII masked for non-admin callers | `services/woo-mcp/src/tools/index.ts` | exercised by hand against the live store; **no automated assertion** |
| Agent action attributed in WooCommerce as an order note | `services/woo-mcp/src/tools/index.ts` | exercised by hand against the live store; **no automated assertion** |
