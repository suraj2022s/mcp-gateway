# MCP gateway.
#
# Multi-stage: the runtime image carries no TypeScript toolchain and no dev
# dependencies. npm ci runs inside the build, so the lockfile is the single
# source of truth and no host Node is required.

FROM node:22.19-alpine AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npx tsc -p tsconfig.json

RUN npm ci --omit=dev

FROM node:22.19-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV NPM_CONFIG_CACHE=/tmp/.npm

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
# schema.sql is data, not code, so tsc does not emit it. The migrate step reads
# it at boot, and it must sit next to the compiled db module.
COPY src/db/schema.sql ./dist/db/schema.sql

USER 1000:1000

EXPOSE 8080

# Exec form, so PID 1 is node and SIGTERM reaches it: the graceful shutdown in
# src/index.ts closes upstream connections and drains the pool.
CMD ["node", "dist/index.js"]
