# Build context is the REPO ROOT (not apps/api/) — this image needs
# packages/shared's source and the workspace lockfile. Build with:
#   docker build -f apps/api/Dockerfile -t dgta-api:test .
# from the repo root.

FROM node:26.15.0-alpine AS base
# Node 26's alpine image no longer bundles Corepack (removed from the
# default distribution) — install the exact pnpm version pinned in
# package.json's "packageManager" field directly instead.
RUN npm install -g pnpm@11.28.5
WORKDIR /repo

# --- deps: install only @dgta/api + its workspace dependency (@dgta/shared) ---
# Only these two package.json files (plus the workspace manifest/lockfile)
# are copied in, so pnpm's workspace resolution never sees apps/web at all —
# apps/web's devDependencies (Playwright + a Chromium download) never get
# installed for this image.
FROM base AS deps
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/package.json
COPY apps/api/package.json apps/api/package.json
# apps/api's postinstall runs `prisma generate`, which reads this schema —
# must be present before `pnpm install` runs below.
COPY apps/api/prisma apps/api/prisma
RUN pnpm install --frozen-lockfile

# --- build: compile @dgta/shared then @dgta/api ---
FROM deps AS build
COPY packages/shared packages/shared
COPY apps/api apps/api
RUN pnpm --filter @dgta/shared build
RUN pnpm --filter @dgta/api build

# --- runtime: non-root, ships the whole built workspace rather than a
# `pnpm deploy`-pruned subset ---
#
# ponytail: `pnpm --filter @dgta/api deploy --prod` looked like the "right"
# way to get a minimal, workspace-free bundle, but it re-resolves
# node_modules for just the deployed subset — which pointed @prisma/client
# at a *different*, never-generated copy (missing the schema-specific
# `Prisma` named export: `SyntaxError: ... does not provide an export named
# 'Prisma'` at runtime), not the one `prisma generate` actually wrote during
# `pnpm install` above. Copying the whole built /repo verbatim sidesteps
# that re-resolution entirely — guaranteed to be the exact bytes that were
# just verified to build and generate correctly — at the cost of a larger
# image (full devDependencies, apps/api's source left alongside dist/).
# Revisit with a real `pnpm deploy` (or manual `pnpm prune --prod`) if image
# size ever becomes a real problem; also keeps the `prisma` CLI itself
# available in this same image for `prisma migrate deploy` at deploy time
# (Phase 2), which a `--prod`-pruned image would have stripped out.
FROM node:26.15.0-alpine AS runtime
ARG GIT_HASH=unknown
ENV NODE_ENV=production
ENV GIT_HASH=${GIT_HASH}
ENV PORT=3000
COPY --from=build /repo /repo
WORKDIR /repo/apps/api
USER node
EXPOSE 3000
CMD ["node", "dist/server.js"]
