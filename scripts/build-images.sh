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
#
# The gateway is the exception: its context is the repository ROOT, because the
# image carries charts/store so the provisioner installs new stores from the same
# chart that installs the first one. Docker cannot reach outside its build
# context, so services/gateway as the context would fail on that COPY.
IMAGES=(
  "urumi/gateway:.:services/gateway/Dockerfile"
  "urumi/woo-mcp:services/woo-mcp"
  "urumi/fx-mcp:services/fx-mcp"
)

if [[ "${WITH_WORDPRESS:-false}" == "true" ]]; then
  IMAGES+=("urumi/wordpress:services/wordpress")
fi
if [[ -d "${ROOT}/services/dashboard" && -f "${ROOT}/services/dashboard/Dockerfile" ]]; then
  IMAGES+=("urumi/dashboard:services/dashboard")
fi

# Entries are name:context or name:context:dockerfile. The third field exists
# only for the gateway, whose Dockerfile does not sit at the root of its context.
built=()
for entry in "${IMAGES[@]}"; do
  name="${entry%%:*}"
  rest="${entry#*:}"
  context="${rest%%:*}"
  dockerfile=""
  if [[ "$rest" == *:* ]]; then
    dockerfile="${rest#*:}"
  fi

  if [[ -n "$dockerfile" ]]; then
    echo "==> building ${name}:${TAG} from ${context} using ${dockerfile}"
    docker build -t "${name}:${TAG}" -f "${ROOT}/${dockerfile}" "${ROOT}/${context}"
  else
    echo "==> building ${name}:${TAG} from ${context}"
    docker build -t "${name}:${TAG}" "${ROOT}/${context}"
  fi
  built+=("${name}:${TAG}")
done

echo "==> importing into k3d cluster '${CLUSTER}'"
# One import call for all of them: each invocation spins up a helper node, so
# batching is markedly faster than importing one at a time.
k3d image import "${built[@]}" -c "${CLUSTER}"

echo "==> done"
printf '    %s\n' "${built[@]}"
