# The dashboard: built to static files and served by nginx.
#
# Static rather than a Node server because it has no server-side work to do.
# Every dynamic call goes to /api on the gateway, which the Ingress routes
# separately, so this pod holds no secret and sits outside the security surface
# entirely.
#
# The runtime image carries no nginx config of its own: the Helm chart mounts
# one, which listens on 8080 as uid 101 and serves /healthz. Baking a competing
# server block here would silently shadow it.

FROM node:22.19-alpine AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json vite.config.ts index.html ./
COPY src ./src
# public/ holds files Vite copies to the root of dist verbatim -- currently the
# favicon. It is listed explicitly because this stage copies named paths rather
# than the whole context, which keeps the build cache tight and means a new
# top-level directory is invisible until someone adds it here. The favicon was:
# it built locally, the image did not contain it, and nginx answered
# /favicon.svg with index.html through the SPA rewrite -- a 200 that looks like
# success and serves the wrong content type.
COPY public ./public
# tsc first, so a type error fails the image build rather than shipping.
RUN npx tsc --noEmit && npx vite build

FROM nginx:1.27-alpine AS runtime
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 8080
