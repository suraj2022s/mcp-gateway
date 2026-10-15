# MCP gateway.
#
# Multi-stage: the runtime image carries no TypeScript toolchain and no dev
# dependencies. npm ci runs inside the build, so the lockfile is the single
# source of truth and no host Node is required.
#
# BUILD CONTEXT
#
# This image is built from the REPOSITORY ROOT, not from services/gateway, so it
# can carry charts/store for the multi-store provisioner. Build it with:
#
#   docker build -f services/gateway/Dockerfile -t urumi/gateway:dev .
#
# scripts/build-images.sh does that. Building with services/gateway as the
# context fails on the chart COPY, which is the correct way for it to fail
# rather than silently producing an image that cannot provision.

FROM node:22.19-alpine AS build
WORKDIR /app

COPY services/gateway/package.json services/gateway/package-lock.json ./
RUN npm ci

COPY services/gateway/tsconfig.json ./
COPY services/gateway/src ./src
RUN npx tsc -p tsconfig.json

RUN npm ci --omit=dev

# -------------------------------------------------------------------- helm
#
# Pinned and checksum-verified, in its own stage so neither curl nor the tarball
# reaches the runtime image.
#
# The version matches the one used locally (helm 3.22.0). Helm's release
# metadata format is tied to its major version, so a pod running helm 4 against
# releases created by a local helm 3 would be reading a format it does not own.
#
# The checksum is the one published at get.helm.sh/<file>.sha256sum. Verifying it
# matters even with a pinned version: the version pin says WHICH artifact, the
# checksum says the bytes actually arrived unmodified, and the CDN is part of the
# supply chain either way. A mismatch fails the build.
FROM alpine:3.22 AS helm
ARG HELM_VERSION=3.22.0
ARG TARGETARCH=amd64
# pipefail before any RUN containing a pipe. The checksum below happens to be
# safe without it -- `echo ... | sha256sum -c -` ends in the verifier, so the
# pipeline carries the verifier's status -- but that is a property of the
# command order, and a later edit that puts the verifier anywhere but last
# would silently stop checking anything. Cheaper to make the shell strict.
SHELL ["/bin/ash", "-o", "pipefail", "-c"]
RUN apk add --no-cache curl tar
WORKDIR /tmp
RUN set -eux; \
    case "${TARGETARCH}" in \
      amd64) sha="1e4ab49e429626cf6c6958d914248b78c9730803c2751b87627e171dc800e7bb" ;; \
      arm64) sha="f14e804dfee240f55525b667488fe9adca349e63e00c9af634c0beb1421ac310" ;; \
      *) echo "no pinned checksum for arch ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    file="helm-v${HELM_VERSION}-linux-${TARGETARCH}.tar.gz"; \
    curl -fsSL -o "${file}" "https://get.helm.sh/${file}"; \
    echo "${sha}  ${file}" | sha256sum -c -; \
    tar -xzf "${file}"; \
    install -m 0755 "linux-${TARGETARCH}/helm" /usr/local/bin/helm; \
    helm version --short

FROM node:22.19-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV NPM_CONFIG_CACHE=/tmp/.npm
# Helm writes cache, config and data under $HOME by default, and this container
# runs as a uid with no home directory. Pointed at /tmp, which is writable, so
# helm does not fail on its first run trying to create ~/.cache/helm.
ENV HELM_CACHE_HOME=/tmp/.helm
ENV HELM_CONFIG_HOME=/tmp/.helm
ENV HELM_DATA_HOME=/tmp/.helm

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY services/gateway/package.json ./
# schema.sql is data, not code, so tsc does not emit it. The migrate step reads
# it at boot, and it must sit next to the compiled db module.
COPY services/gateway/src/db/schema.sql ./dist/db/schema.sql

COPY --from=helm /usr/local/bin/helm /usr/local/bin/helm

# The store chart, so provisioning a store runs the SAME templates that install
# the first one. Copied rather than fetched from a chart repository on purpose:
# the image and the chart version it provisions ship together, so a store created
# a month from now is the store this image was tested with.
COPY charts/store /charts/store

# The chart for a server run from an admin-supplied image. Same reasoning as
# above: the image and the chart it installs ship together.
COPY charts/hosted-mcp /charts/hosted-mcp

# The npm CLI is removed from the RUNTIME image.
#
# The base image ships npm, and npm bundles its own copies of tar, pacote,
# sigstore, minimatch, brace-expansion and others. Trivy attributes 3 CRITICAL
# and 39 HIGH advisories to them -- none of which are this service's
# dependencies: our own package-lock.json comes back with zero findings at
# MEDIUM and above. They are shipped, scanned, and reported, in an image whose
# only command is `node dist/index.js`.
#
# npm runs in the BUILD stage, which does not ship. Nothing in the running
# container installs packages, so removing it costs nothing: the gateway image
# goes from 5 CRITICAL / 62 HIGH to 2 CRITICAL / 23 HIGH, and a container that
# cannot install a package is one fewer way for something that gets a shell to
# fetch its next stage.
#
# WHAT THIS DOES NOT DO is make the image smaller. A `RUN rm -rf` adds a layer
# that deletes, and the bytes stay in the layers underneath -- measured, and the
# image is the same 374 MB either way. So the files remain extractable from the
# image history by anyone who pulls it; they are gone from the final filesystem,
# which is what the running container sees and what a scanner reads. Getting
# them out of the artifact entirely would mean a different base image, which is
# a larger change than this one.
RUN rm -rf /usr/local/lib/node_modules/npm            /usr/local/lib/node_modules/corepack            /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn-*

USER 1000:1000

EXPOSE 8080

# Exec form, so PID 1 is node and SIGTERM reaches it: the graceful shutdown in
# src/index.ts closes upstream connections and drains the pool.
CMD ["node", "dist/index.js"]
