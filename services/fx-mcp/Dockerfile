# WooCommerce MCP server.
#
# Multi-stage so the runtime image carries no TypeScript toolchain and no dev
# dependencies. npm ci runs inside the build, so no host Node is needed and the
# lockfile is the single source of truth.

FROM node:22.19-alpine AS build
WORKDIR /app

# Copy manifests first so the dependency layer caches independently of source.
COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npx tsc -p tsconfig.json

# Drop dev dependencies for the runtime stage.
RUN npm ci --omit=dev

FROM node:22.19-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production
# The chart mounts an emptyDir at /tmp because the root filesystem is read-only.
ENV NPM_CONFIG_CACHE=/tmp/.npm

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./

# node:alpine already provides uid/gid 1000 as `node`. Running as a known
# non-root user lets the chart set runAsNonRoot with a matching runAsUser.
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

EXPOSE 3000

# No shell form: PID 1 is node itself, so SIGTERM reaches the process and the
# graceful shutdown in src/index.ts actually runs.
CMD ["node", "dist/index.js"]
