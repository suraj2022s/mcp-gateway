# Status

Honest state of the build. Updated 2026-10-11.

Nothing is marked done unless it was verified against the live cluster. Where a
thing is unproven, it says so.

## One command proves most of it

```
make verify          # scripts/verify-e2e.sh
```

Latest run: **21 passed, 0 failed** against a live k3d cluster running the same
k3s version as the VPS target (v1.37.1).

| Area | Assertions that pass |
|---|---|
| Store | storefront public to a logged-out visitor, products rendered, real Cash-on-Delivery order created through the Store API |
| Gateway | 4 upstreams registered and Connected; both protocol eras negotiated from one codebase; identical tool names coexist; credentials never returned by the API |
| External client | user B sees 31 tools from 4 servers with one URL and one key; `cacheScope: private`; today's orders correct in the store timezone; a second upstream answers in the same session |
| Team and control | member refused a write tool on the call; revoked key rejected 401 on the next call; disabling a server removes its tools and refuses calls to them; deleting one upstream pod leaves other servers working |
| Isolation | the store's MCP server is unreachable from an unrelated namespace, and has no Ingress and no NodePort |
| Audit | calls attributed to the right user; denials recorded, not just successes; argument digest stored rather than raw arguments |

Unit tests: **60 passing**, 15 on timezone arithmetic and 45 on naming,
policy, SSRF, credential encryption and key hashing. Both services typecheck
clean.

## Built and verified

- **Store layer.** WordPress, WooCommerce 11.2.1, MariaDB, persistent storage,
  automated idempotent bootstrap that proves its own REST credential before
  exiting.
- **WooCommerce MCP server.** Five tools over Streamable HTTP, both protocol
  eras, PII masked for non-admins, no-op status changes rejected, order notes
  attributing agent actions back into WooCommerce.
- **Gateway.** Tool aggregation and routing, per-user hashed API keys, two
  roles plus per-tool policy, audit log, upstream health with three-strike
  thresholds, per-key rate limiting, SSRF guard, encrypted upstream
  credentials.
- **Two extra upstreams.** A self-written currency server that requires a
  bearer token, and the official reference server run twice to demonstrate the
  collision scheme.
- **Kubernetes.** Two Helm charts, probes and resource limits on every
  workload, default-deny NetworkPolicies, no hardcoded secrets.

## Not built yet

- **React dashboard.** The API it talks to is complete and exercised, but there
  is no UI. Every admin and member user story is currently satisfied through
  the REST API rather than a browser. This is the largest remaining gap.
- **Chat agent, end to end.** The tool loop is written and the agent connects
  to the gateway's own endpoint as the logged-in user, but it has not been run
  against a real model: `secrets.llmApiKey` is empty. Nothing about the loop is
  verified yet.
- **VPS deployment.** `values-prod.yaml`, the k3s install and cert-manager TLS
  are not written.
- **Documents.** README, system design and tradeoffs, threat model, runbook,
  requirements traceability. The reasoning exists in code comments and commit
  messages but has not been collected into the deliverables the brief names.
- **Multi-store bonus.** Not started, and gated behind the above.

## Known issues and accepted limitations

- **Outbound email fails in the store pod** (`Could not instantiate mail
  function`), because there is no sendmail in the container. WooCommerce records
  the failure in the order notes. Harmless for the demo; Mailpit would make the
  emails visible and is a small change.
- **WordPress serves as uid 33 but Apache starts as root** to bind port 80.
  Moving it to 8080 to run fully non-root is possible and not done, so this is a
  documented exception rather than a silent one.
- **Rate limiting is per replica, not cluster-wide.** With N gateway replicas
  the effective limit is N times the configured one. A shared Redis bucket would
  fix it; the honest statement is here rather than a pretence otherwise.
- **`kubectl port-forward` bypasses NetworkPolicy**, because it goes through the
  API server to the kubelet rather than across the pod network. That is how the
  verification script reaches the gateway. NetworkPolicy constrains the network,
  not someone holding cluster credentials.
- **The reference upstream is fetched with npx at container start**, so its pod
  needs egress on first boot. It is granted only 443, holds no Secret, and its
  environment-dumping and URL-fetching tools are denied by policy.
- **WSL tears down its distro when the last process exits**, stopping Docker and
  the cluster with it, so a keepalive process is required locally. Kernel
  `uptime` does not reveal this because WSL2 shares one VM kernel across distros.
- **The WSL clock can jump** after the host sleeps, which made Kubernetes object
  ages read hours wrong during development. It resynced on its own. Relevant
  because OAuth 1.0a would have been sensitive to it, which is one more reason
  the store auth does not use it.
