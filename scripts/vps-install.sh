#!/usr/bin/env bash
#
# Prepare a fresh VPS to run this project: install k3s, wait for Traefik, and
# optionally install cert-manager.
#
# Run this ON the VPS, as a user with sudo. It installs no application: the Helm
# commands it prints at the end do that, using the same charts as local.
#
# Idempotent. Re-running it on a prepared host checks and reports rather than
# reinstalling.
#
# Usage:
#   scripts/vps-install.sh <public-ip-or-hostname> [--with-cert-manager]
#
# It contains no secret and never will. Secrets live in
# deploy/values-secrets.yaml, which is gitignored and which this script refuses
# to proceed without, because an install that gets that far and then fails on a
# missing Secret wastes the slowest part.

set -euo pipefail

K3S_VERSION="${K3S_VERSION:-v1.37.1+k3s1}"
CERT_MANAGER_VERSION="${CERT_MANAGER_VERSION:-v1.21.2}"

HOST="${1:-}"
WITH_CERT_MANAGER=false
for arg in "${@:2}"; do
  [[ "$arg" == "--with-cert-manager" ]] && WITH_CERT_MANAGER=true
done

if [[ -z "$HOST" ]]; then
  sed -n '2,24p' "$0"
  exit 2
fi

say() { printf '\n==> %s\n' "$1"; }
warn() { printf '    WARNING: %s\n' "$1" >&2; }

# ---------------------------------------------------------------- pre-flight

say "pre-flight"

if [[ ! -f deploy/values-secrets.yaml ]]; then
  cat >&2 <<'TEXT'
    deploy/values-secrets.yaml is missing.

    Run `make bootstrap` first (on this host or locally, then copy the file
    over). Installing k3s takes a few minutes and it would be wasted if the
    Helm step then failed on a missing Secret.
TEXT
  exit 1
fi

# Anything already bound to 80 or 443 silently breaks Traefik, because k3s's
# ServiceLB publishes it on host ports. A stray nginx or Apache from the VPS
# image is the usual culprit, and the symptom is an Ingress that never answers.
for port in 80 443; do
  if command -v ss >/dev/null 2>&1 && ss -tlnp 2>/dev/null | grep -qE ":${port}\s"; then
    warn "something is already listening on port ${port}:"
    ss -tlnp 2>/dev/null | grep -E ":${port}\s" | sed 's/^/      /' >&2
    warn "k3s ServiceLB needs it. Stop that service or Traefik will not serve."
  fi
done

MEM_MB="$(free -m 2>/dev/null | awk '/^Mem:/ {print $2}' || echo 0)"
if [[ "$MEM_MB" -gt 0 && "$MEM_MB" -lt 3500 ]]; then
  warn "this host has ${MEM_MB} MB of RAM. The whole stack wants about 4 GB."
fi

# ---------------------------------------------------------------------- k3s

if command -v k3s >/dev/null 2>&1; then
  say "k3s already installed: $(k3s --version | head -1)"
else
  say "installing k3s ${K3S_VERSION}"
  # Pinned to the SAME version the local k3d cluster runs, so "it worked
  # locally" means something.
  #
  # Traefik and ServiceLB are deliberately KEPT. ServiceLB is what binds
  # Traefik to host ports 80 and 443 without a cloud load balancer, and keeping
  # the bundled Traefik is what makes the project's plain Ingress manifests work
  # identically here and on k3d. Disabling either would require a different
  # ingress story for production, which is exactly what the brief asks us to
  # avoid.
  #
  # --write-kubeconfig-mode 0644 so a non-root user can use kubectl.
  # --tls-san so the API server certificate is valid for the public address,
  # which is required if you ever copy the kubeconfig off the host.
  curl -sfL https://get.k3s.io \
    | INSTALL_K3S_VERSION="${K3S_VERSION}" \
      INSTALL_K3S_EXEC="server --write-kubeconfig-mode 0644 --tls-san ${HOST}" \
      sh -
fi

export KUBECONFIG=/etc/rancher/k3s/k3s.yaml

say "waiting for the node to be Ready"
for _ in $(seq 1 60); do
  if kubectl get nodes --no-headers 2>/dev/null | grep -q ' Ready '; then break; fi
  sleep 5
done
kubectl get nodes -o wide

say "waiting for Traefik"
# Traefik is installed by k3s through a HelmChart resource, so it appears a
# little after the node goes Ready.
for _ in $(seq 1 60); do
  if [[ "$(kubectl -n kube-system get deploy traefik -o jsonpath='{.status.readyReplicas}' 2>/dev/null || echo 0)" -ge 1 ]]; then
    break
  fi
  sleep 5
done
kubectl -n kube-system get deploy traefik 2>/dev/null || warn "Traefik is not ready yet"
kubectl get ingressclass

# -------------------------------------------------------------- cert-manager

if [[ "$WITH_CERT_MANAGER" == true ]]; then
  if kubectl get ns cert-manager >/dev/null 2>&1; then
    say "cert-manager already installed"
  else
    say "installing cert-manager ${CERT_MANAGER_VERSION}"
    # The manifest includes its own CRDs, so no separate CRD step.
    kubectl apply -f "https://github.com/cert-manager/cert-manager/releases/download/${CERT_MANAGER_VERSION}/cert-manager.yaml"
    kubectl -n cert-manager rollout status deploy/cert-manager --timeout=180s
    kubectl -n cert-manager rollout status deploy/cert-manager-webhook --timeout=180s
  fi
  echo
  echo "    Next: edit the email in deploy/cert-manager-issuer.yaml, then:"
  echo "      kubectl apply -f deploy/cert-manager-issuer.yaml"
  echo "    Prove the flow with letsencrypt-staging before switching to prod:"
  echo "    its certificate is untrusted by browsers, which is the point."
fi

# ------------------------------------------------------------------ helm

if ! command -v helm >/dev/null 2>&1; then
  say "installing helm"
  curl -sfL https://raw.githubusercontent.com/helm/helm/main/scripts/get-helm-3 | bash
fi
helm version --short

# ------------------------------------------------------------------- next

say "the host is ready. Install the application with:"
cat <<TEXT

  # A store. Repeat with a different release name, namespace and host per store.
  helm upgrade --install store-a charts/store \\
    -n store-a --create-namespace \\
    -f deploy/values-prod.yaml -f deploy/values-secrets.yaml \\
    --set store.host=shop.${HOST}.sslip.io \\
    --wait --timeout 12m

  # The platform.
  helm upgrade --install urumi charts/platform \\
    -n urumi --create-namespace \\
    -f deploy/values-platform-prod.yaml -f deploy/values-secrets.yaml \\
    --set host=app.${HOST}.sslip.io \\
    --wait --timeout 10m

Notes:
  - sslip.io resolves <anything>.<dashed-or-dotted-ip>.sslip.io to that IP, so
    it needs no DNS of your own. Replace with a real hostname when you have one.
  - The production values reference images under ghcr.io/OWNER. Push yours and
    change the registry, or override with --set image.gateway.repository=...
  - TLS is on in the production values, so apply the ClusterIssuer first or the
    Ingress will serve a self-signed certificate until cert-manager catches up.
TEXT
