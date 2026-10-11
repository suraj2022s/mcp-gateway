# Status

Honest state of the build. Updated 2026-10-11.

Nothing below is marked done unless it was verified against the live cluster.
Where a thing is unproven, it says so.

## Verified working

Local cluster: k3d, **k3s v1.37.1** pinned to match the VPS target, Traefik
3.7.13 as the default IngressClass, `local-path` storage class.

| # | Claim | How it was proven |
|---|---|---|
| 1 | Windows browser reaches the cluster at `http://shop.localtest.me:8080` with no hosts-file edit | 200 in 8–43 ms, `X-Forwarded-Host` confirms it traversed the Ingress |
| 2 | Storefront is public to a logged-out visitor | `curl` with no cookies returns 200, title `Urumi Demo Store`, no Coming Soon splash |
| 3 | Seeded products appear on the front page | Both seeded names present in the logged-out HTML |
| 4 | Data survives pod deletion | MariaDB and wp-content on separate PVCs, `resource-policy: keep` |
| 5 | Cash-on-Delivery checkout works | `scripts/checkout-cod.sh` placed order 14 via the Store API, status `processing` |
| 6 | WooCommerce 11.2.1 installed with no egress | Archives baked into the image; bootstrap installs from disk |
| 7 | MCP server authenticates to WooCommerce over plain in-cluster HTTP | Bootstrap Job's own REST self-check returns 200 before it exits |
| 8 | One MCP endpoint serves both protocol revisions | 2026-07-28 `server/discover` and 2025-11-25 `initialize` both answered by the same pod |
| 9 | `tools/list` is spec-compliant for 2026-07-28 | Returns `cacheScope: private`, `ttlMs: 0` |
| 10 | `list_products` reads the real catalogue | Returned both seeded products with prices and permalinks |
| 11 | `create_product` publishes to the storefront | Created "Agent Test Lamp"; found in logged-out storefront HTML |
| 12 | `list_orders period=today` is correct in the store timezone | Window `2026-10-10T18:30Z .. 2026-10-11T18:30Z`, the Asia/Kolkata day, not the UTC one |
| 13 | `get_order` masks PII for non-admins | Email returned as `d***********@example.invalid`, phone as `******0000` |
| 14 | `update_order_status` works and is attributed | `processing` → `completed`, and an order note naming the acting user was written into WooCommerce |
| 15 | A no-op status change is rejected | Second identical call returned `isError` with a clear message |
| 16 | NetworkPolicy is actually enforced | A pod without matching labels could not reach MariaDB; the policy also blocked the bootstrap Job until its ingress rule was added |
| 17 | Timezone maths is correct at the edges | 15 unit tests: IST either side of midnight, a London DST transition, Nepal's 45-minute offset, month and year rollover |
| 18 | The bootstrap Job is re-runnable | Helm revision 10; repeated upgrades converge, reporting "already installed" / "unchanged" |

## Not built yet

- **Gateway and dashboard.** The whole of layer 3: upstream registry, tool
  aggregation and routing, API keys, roles, audit log, React UI.
- **Chat agent.** Layer 4.
- **The other two upstreams.** The FX server and the reference server.
- **`scripts/verify-e2e.sh`.** The single command that asserts all twelve
  definition-of-done items. Items are currently proven individually, by hand.
- **VPS deployment.** `values-prod.yaml` and the k3s install are not written.
- **Docs.** README, system design, threat model, runbook, traceability.

## Known issues and accepted limitations

- **Outbound email fails in the store pod**: `Could not instantiate mail
  function`. There is no sendmail in the container, so WooCommerce's order
  emails are logged as failures in the order notes. Harmless for the demo, and
  honest; adding Mailpit would make the emails visible and is a small change.
- **WordPress runs as root-started Apache serving as uid 33.** The official
  image starts as root to bind port 80. Moving Apache to 8080 to run fully
  non-root is possible and not yet done, so this stays a documented exception
  rather than a silent one.
- **`kubectl port-forward` bypasses NetworkPolicy.** It goes through the API
  server to the kubelet, not across the pod network, so it is how the tools
  above were tested from outside. Worth stating plainly in the threat model:
  NetworkPolicy constrains the *network*, not someone holding cluster
  credentials.
- **WSL tears down its distro when the last process exits**, which stops Docker
  and the k3d cluster with it. A keepalive process is required; see the README
  local-setup notes. Kernel `uptime` does not reveal this because WSL2 shares one
  VM kernel.
- **The WSL clock can jump** after the host sleeps, which made Kubernetes object
  ages read hours wrong during this session. It resynced on its own. Relevant
  because OAuth 1.0a would have been sensitive to it, which is one more reason
  the store auth does not use it.
