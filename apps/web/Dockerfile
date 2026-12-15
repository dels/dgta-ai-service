# Build context is the REPO ROOT (not apps/web/) — this image needs
# packages/shared's source and the workspace lockfile. Build with:
#   docker build -f apps/web/Dockerfile -t dgta-web:test .
# from the repo root.

FROM node:26.15.0-alpine AS base
# Node 26's alpine image no longer bundles Corepack (removed from the
# default distribution) — install the exact pnpm version pinned in
# package.json's "packageManager" field directly instead.
RUN npm install -g pnpm@11.28.5
WORKDIR /repo

# --- deps: install only @dgta/web + its workspace dependency (@dgta/shared) ---
# Only these two package.json files (plus the workspace manifest/lockfile)
# are copied in, so pnpm's workspace resolution never sees apps/api at all.
FROM base AS deps
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/package.json
COPY apps/web/package.json apps/web/package.json
RUN pnpm install --frozen-lockfile

# --- build: compile @dgta/shared, then build the SPA, then bake GIT_HASH
# into a version.json the live deploy verification (Phase 2) and
# Prometheus's build_info metric (Phase 3) both read ---
FROM deps AS build
ARG GIT_HASH=unknown
COPY packages/shared packages/shared
COPY apps/web apps/web
RUN pnpm --filter @dgta/shared build
RUN pnpm --filter @dgta/web build
RUN printf '{"hash":"%s"}' "$GIT_HASH" > apps/web/dist/version.json

# --- runtime: nginx-unprivileged, already non-root (uid 101) ---
FROM nginxinc/nginx-unprivileged:1.29-alpine
COPY --from=build /repo/apps/web/dist /usr/share/nginx/html
COPY apps/web/nginx.conf.template /etc/nginx/templates/default.conf.template
ENV API_UPSTREAM_HOST=api
EXPOSE 8080
