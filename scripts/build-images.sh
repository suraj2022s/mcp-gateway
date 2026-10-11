#!/usr/bin/env bash
#
# Build every image and import it into the local k3d cluster.
#
# `k3d image import` is used rather than a registry because it avoids standing
# up and authenticating a local registry for a single-node dev cluster. The
# consequence, stated plainly: images must be re-imported after every rebuild,
# which is why this script exists instead of a bare `docker build`.
#
# In production these come from a registry by digest; see values-prod.

set -euo pipefail

CLUSTER="${CLUSTER:-urumi}"
TAG="${TAG:-dev}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# name:context pairs. The WordPress image is slow to build (it downloads
# WooCommerce), so it is skipped unless asked for.
IMAGES=(
  "urumi/gateway:services/gateway"
  "urumi/woo-mcp:services/woo-mcp"
  "urumi/fx-mcp:services/fx-mcp"
)

if [[ "${WITH_WORDPRESS:-false}" == "true" ]]; then
  IMAGES+=("urumi/wordpress:services/wordpress")
fi
if [[ -d "${ROOT}/services/dashboard" && -f "${ROOT}/services/dashboard/Dockerfile" ]]; then
  IMAGES+=("urumi/dashboard:services/dashboard")
fi

built=()
for entry in "${IMAGES[@]}"; do
  name="${entry%%:*}"
  context="${entry#*:}"
  echo "==> building ${name}:${TAG} from ${context}"
  docker build -t "${name}:${TAG}" "${ROOT}/${context}"
  built+=("${name}:${TAG}")
done

echo "==> importing into k3d cluster '${CLUSTER}'"
# One import call for all of them: each invocation spins up a helper node, so
# batching is markedly faster than importing one at a time.
k3d image import "${built[@]}" -c "${CLUSTER}"

echo "==> done"
printf '    %s\n' "${built[@]}"
