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
USER 1000:1000

EXPOSE 3000

# No shell form: PID 1 is node itself, so SIGTERM reaches the process and the
# graceful shutdown in src/index.ts actually runs.
CMD ["node", "dist/index.js"]
