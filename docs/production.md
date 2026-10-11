# Production on a VPS

The requirement is that the **same Helm charts** deploy to a production-like VPS
with configuration changes only. This document is what changes, and why.

**Verified:** both charts render cleanly with the production values
(`helm template` against `values-prod.yaml` and `values-platform-prod.yaml`).
**Not verified:** nothing in this document has been run on an actual VPS. There
isn't one yet. Where something is reasoned rather than observed, it says so.

---

## What actually changes

Every key below is the complete set of differences between local and
production. Nothing structural differs: no template is conditional on the
environment beyond these values, which is what makes the claim checkable rather
than a slogan.

| Key | Local | Production | Why |
|---|---|---|---|
| `store.host` / `host` | `*.localtest.me` | real domain or `*.sslip.io` | the only genuinely per-environment fact |
| `store.externalPort` / `externalPort` | `"8080"` | `""` | k3d maps host 8080 to Traefik; on k3s, ServiceLB binds Traefik to 80 and 443 directly |
| `store.scheme` / `scheme` | `http` | `https` | drives `WP_HOME`, so WordPress builds correct URLs |
| `ingress.tls.enabled` | `false` | `true` | adds the cert-manager annotation and the TLS block |
| `gateway.allowedHosts` | `[]` | the real host | Host-header pinning against DNS rebinding |
| `gateway.logLevel` | `debug` | `info` | debug logs every upstream request |
| `gateway.replicas`, `dashboard.replicas` | 1 | 2 | exercises the stateless design |
| `mcp.replicas` | 1 | 2 | the MCP server holds no state either |
| `image.*.repository` | `urumi/*` loaded into k3d | `ghcr.io/OWNER/*` | `k3d image import` has no equivalent on a real cluster |
| `resources.*`, `persistence.size` | tuned for 8 GB | larger | a VPS is not a laptop |
| `resourceQuota.enabled`, `limitRange.enabled` | `false` | `true` | a ceiling per store namespace |
| `COOKIE_SECURE` (from `ingress.tls.enabled`) | `false` | `true` | a Secure cookie is not sent over plain HTTP, so it cannot be on locally |
| `WP_ENVIRONMENT_TYPE` | — | `production` | WordPress's own environment hint |

Two of these are easy to get wrong:

- **`externalPort` must be empty in production.** WordPress stores the full
  origin in `WP_HOME`. Leave `:8080` in it and every request redirects to a port
  nothing is listening on.
- **`COOKIE_SECURE` cannot be on locally.** A `Secure` cookie is not sent over
  plain HTTP, so the dashboard would appear to log in and then immediately look
  logged out. It is derived from `ingress.tls.enabled` rather than set
  separately, so the two cannot disagree.

---

## Install

### 1. The host

```bash
# On the VPS, as a user with sudo:
scripts/vps-install.sh <public-ip-or-hostname> --with-cert-manager
```

It installs k3s pinned to **v1.37.1+k3s1**, the same version the local k3d
cluster runs, so "it worked locally" means something. Then it waits for the node
and for Traefik, and prints the Helm commands.

It is idempotent, and it refuses to run if `deploy/values-secrets.yaml` is
missing, because installing k3s takes minutes and it would be wasted if the Helm
step then failed on an absent Secret.

**Traefik and ServiceLB are kept deliberately.** ServiceLB is what binds Traefik
to host ports 80 and 443 with no cloud load balancer, and keeping the bundled
Traefik is the reason one set of plain `Ingress` manifests serves both
environments. Disabling either would mean a different ingress story for
production, which is exactly what the brief asks us to avoid.

**Watch for port 80.** k3s publishes Traefik on host ports, so anything already
listening there silently breaks it. A stray nginx or Apache from the VPS image is
the usual culprit, and the symptom is an Ingress that never answers. The script
warns about this.

### 2. TLS

```bash
# Edit the email first, then:
kubectl apply -f deploy/cert-manager-issuer.yaml
```

Prove the flow with `letsencrypt-staging` before switching to `letsencrypt-prod`.
Its certificate is untrusted by browsers, which is the point: Let's Encrypt rate
limits are per registered domain and are low enough to lock you out for a week.

Three traps, each producing a certificate that never issues:

1. **`ingressClassName` belongs in the solver spec**, not in the deprecated
   `class:` field and not in an annotation. A widely copied k3s example gets this
   wrong. The symptom is a Challenge stuck pending with no useful event.
2. **An HTTP-to-HTTPS redirect middleware on the same Ingress blocks the
   challenge**, because the ACME server fetches the token over plain HTTP and
   gets a 308. Neither chart adds one; if you do, exclude
   `/.well-known/acme-challenge`.
3. The real reason always lives in the Challenge, not the Certificate:
   ```bash
   kubectl -n <ns> describe challenge
   ```

### 3. The application

```bash
helm upgrade --install store-a charts/store \
  -n store-a --create-namespace \
  -f deploy/values-prod.yaml -f deploy/values-secrets.yaml \
  --set store.host=shop.example.com \
  --wait --timeout 12m

helm upgrade --install urumi charts/platform \
  -n urumi --create-namespace \
  -f deploy/values-platform-prod.yaml -f deploy/values-secrets.yaml \
  --set host=app.example.com \
  --wait --timeout 10m
```

Then `make verify` with `TRAEFIK=https://app.example.com` to run the same 26
assertions against production.

---

## DNS when you only have an IP

`sslip.io` resolves `<anything>.<ip>.sslip.io` to that address, with the IP
written either dotted or dashed:

```
shop.203-0-113-7.sslip.io
app.203-0-113-7.sslip.io
```

No DNS of your own, and it works with Let's Encrypt HTTP-01 because the name
resolves publicly. `nip.io` does the same thing. Replace with a real hostname
when you have one; it is a one-value change.

---

## Images

Locally, images are built and loaded straight into the cluster with
`k3d image import`, which avoids standing up a registry for a single-node dev
cluster. There is no equivalent on a real cluster, so production pulls from a
registry:

```bash
# Build, tag, push.
for svc in gateway woo-mcp fx-mcp dashboard; do
  docker build -t "ghcr.io/OWNER/urumi-${svc}:0.1.0" "services/${svc}"
  docker push "ghcr.io/OWNER/urumi-${svc}:0.1.0"
done
docker build -t ghcr.io/OWNER/urumi-wordpress:0.1.0 services/wordpress
docker push ghcr.io/OWNER/urumi-wordpress:0.1.0
```

**Prefer a digest to a tag** once you care about rollback. A tag can be moved;
a digest cannot. Pinning by digest is what makes `helm rollback` return to the
same bytes rather than to whatever that tag points at today:

```yaml
image:
  gateway:
    repository: ghcr.io/OWNER/urumi-gateway
    tag: "sha256:abc123…"
```

For a private registry, create a pull secret and reference it; the charts do not
set `imagePullSecrets` because the demo images are public.

---

## Upgrade and rollback

```bash
# Upgrade: change the tag and apply.
helm upgrade store-a charts/store -n store-a \
  -f deploy/values-prod.yaml -f deploy/values-secrets.yaml \
  --set image.wordpress.tag=0.2.0 --wait --timeout 12m

helm history store-a -n store-a
helm rollback store-a 1 -n store-a --wait
```

### Helm 4 renamed two flags

If you are on Helm 4, `--atomic` is now `--rollback-on-failure` and `--force` is
`--force-replace`. The charts themselves target Helm 3.12+ syntax and install on
either, so only your command line changes.

### What a rollback does and does not restore

A rollback restores **manifests**, not **data**. It will:

- put back the previous image tags, resource values and configuration
- re-run the bootstrap Job, which is idempotent and converges

It will **not**:

- undo a database schema migration
- undo WooCommerce's own database changes from a plugin upgrade
- restore deleted rows

So the real recovery path for the store is the PVC plus a database dump taken
**before** the upgrade:

```bash
kubectl -n store-a exec deploy/store-a-store-mariadb -- \
  sh -c 'exec mariadb-dump --all-databases -p"$MARIADB_ROOT_PASSWORD"' > store-a-$(date +%F).sql

kubectl -n urumi exec deploy/urumi-platform-postgres -- \
  pg_dump -U urumi urumi > urumi-$(date +%F).sql
```

Both PVCs and both Secrets carry `helm.sh/resource-policy: keep`, so
`helm uninstall` does not delete them. That is intentional: an accidental
uninstall should not destroy a store. The consequence is that genuinely removing
a store means deleting the namespace, which the bonus teardown does.

One Helm-specific note: the bootstrap Job is annotated
`hook-delete-policy: before-hook-creation`, which is what makes it re-runnable.
Job specs are effectively immutable, so without that annotation the second
`helm upgrade` fails with "field is immutable" rather than running the Job again.

---

## Choosing a VPS

Roughly **4 GB of RAM** runs the whole stack: WordPress, MariaDB, Postgres, the
gateway, the dashboard and four MCP servers. The local budget is about 1 GB of
requests and 2.5 GB of limits per store, plus the platform.

**arm64 is fine.** Every pinned image is multi-arch: `wordpress`, `mariadb`,
`postgres`, `node` and `nginx` all publish arm64, which matters because the
cheapest instances are arm.

Rough options at the time of writing, which you should check rather than trust:

| | Notes |
|---|---|
| Hetzner CAX21 | 4 vCPU / 8 GB arm64, around €10/month plus an IPv4 charge. Cheapest adequate option. Check availability in the console; Hetzner has had capacity notices. |
| Hetzner CX32 | amd64 equivalent, slightly more. |
| Oracle Always Free (Ampere A1) | free, but the allowance was reduced and "out of capacity" is common. Fine if you get one. |
| DigitalOcean / Vultr | 4 GB around $24/month. More expensive, more reliable provisioning. |

A 2 GB instance will technically start the stack and then OOM under the
WordPress bootstrap, which is the memory spike. Do not try to save money there.

---

## Multiple stores

The store chart is installed once per store, which is what makes the bonus
section a configuration exercise rather than a rewrite:

```bash
helm upgrade --install store-b charts/store \
  -n store-b --create-namespace \
  -f deploy/values-prod.yaml -f deploy/values-secrets.yaml \
  --set store.host=shop-b.example.com
```

Everything that differs between stores is the release name, the namespace and
the host. No template hardcodes a namespace; `-n` decides. Each store gets its
own database, PVCs, Secrets, Ingress host and NetworkPolicies, and its MCP
server is registered in the gateway under its own slug so tool names say which
store they act on.

Add each new namespace to `networkPolicy.storeNamespaces` in the platform values
so the gateway is allowed to reach its MCP server.

---

## Operational notes

**Secrets.** Generated once by `make bootstrap` into the gitignored
`deploy/values-secrets.yaml`, with a committed `.example` documenting every key
and the consequence of rotating it. Deliberately not the common
`lookup | randAlphaNum` pattern: `lookup` returns empty under `helm template`
and `--dry-run`, so that pattern silently regenerates every password on those
paths, which would rotate the database password and the WordPress salts and log
you out mid-demo.

Rotating `apiKeyPepper` invalidates every issued API key. Rotating
`credentialEncryptionKey` makes every stored upstream credential undecryptable.
Both are the right response to a Secret compromise and a bad accident otherwise.

**Kubernetes Secrets are base64 in etcd** unless the cluster has encryption at
rest configured. On single-node k3s, etcd is a file on the host, so host access
is Secret access. The threat model says so rather than implying otherwise.

**Backups.** Nothing automated. The `pg_dump` and `mariadb-dump` commands above
are the manual path, and a real deployment would schedule them as CronJobs with
off-host storage. Not done, and listed as a limitation rather than omitted.

**Monitoring.** The gateway exposes `/healthz` and `/readyz`, and the structured
JSON logs carry per-upstream latency and error classes. There is no metrics
endpoint yet; the OpenTelemetry MCP semantic conventions are the obvious target
and are noted in the design document as the next step.
