# Phase 0 — Containerization Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **Status: already implemented and verified** (see "How this plan was executed" below) — every
> task's checkboxes are checked. This document is kept as the durable record of what exists, why,
> and the real gotchas hit along the way, the same role `docs/decisions.md` plays for Plan 1. A
> future reader changing these files should still read this plan first.

**Goal:** Produce working, verified production Docker images for `apps/api` and `apps/web` —
nothing else in the deployment design (Phase 1 onward) can run without them.

**Architecture:** Two independent multi-stage Dockerfiles, both built with the **repo root** as
build context (needed to reach `packages/shared` and the workspace lockfile). Each copies in only
the `package.json` files for the one app it needs plus `@dgta/shared` — never the other app's — so
`pnpm install`'s workspace resolution never sees (and never installs) the other app's
dependencies. A `bin/build-images` script builds both with the current commit's `GIT_HASH` baked
in and smoke-tests them running together, networked the same way `compose.production.yaml`
(Phase 2) will.

**Tech Stack:** Docker multi-stage builds, `node:26.15.0-alpine`, `pnpm@11.28.5` (pinned to match
root `package.json`'s `packageManager` field), `nginxinc/nginx-unprivileged:1.29-alpine`.

## Global Constraints

- Every `bin/` script is POSIX `sh` (`set -eu`), supports `-h`/`--help`, and ships its own
  `<name>.test.sh` wired into `pnpm test:scripts` — this project's established convention (see
  `bin/dev-up`, `bin/run-tests`).
- No Docker image references a floating tag — every `FROM` is pinned to an exact version.
- Non-root runtime user in both images.
- English-only code, comments, filenames (user's global CLAUDE.md).

---

## How this plan was executed

This phase was implemented directly while designing it (not left for a separate executor) because
getting the pnpm-workspace/Prisma/nginx specifics right required real `docker build` iteration —
writing a plan from memory here would have encoded guesses, not facts. Three real bugs were found
and fixed this way; they're documented inline below so nobody rediscovers them the hard way:

1. **`corepack enable` fails on `node:26-alpine`** — Corepack was removed from Node's default
   distribution as of this Node line. Fixed by `npm install -g pnpm@11.28.5` instead (pins the
   exact version from root `package.json`'s `packageManager` field directly).
2. **`pnpm --filter @dgta/api deploy --prod` produces a broken image** — `pnpm deploy` re-resolves
   `node_modules` for just the deployed subset, which pointed `@prisma/client` at a *different*,
   never-generated copy of the package (missing the schema-specific `Prisma` named export —
   `SyntaxError: ... does not provide an export named 'Prisma'` at container start). Fixed by not
   using `pnpm deploy` at all: the runtime stage copies the **entire built `/repo`** verbatim
   instead of a pruned subset (see `apps/api/Dockerfile`'s `ponytail:` comment for the full
   reasoning and the size/complexity trade-off this accepts).
3. **Prisma 7 + `@prisma/adapter-pg` needs no native engine binary** — confirmed empirically
   (`apps/api/node_modules/@prisma/client` contains only JS/TS, no `query-engine*` binary) —
   meaning there is no engine-platform-mismatch class of bug to guard against here, unlike older
   Prisma versions.

## Task 1: `apps/api/Dockerfile`

**Files:**
- Create: `apps/api/Dockerfile`
- Create: `.dockerignore` (repo root — shared with Task 2, since both images build from this
  context)

**Interfaces:**
- Produces: a `dgta-api:<tag>` image. `CMD ["node", "dist/server.js"]`, listens on `$PORT`
  (default `3000`). Accepts every env var `apps/api/src/config/env.ts` requires (see that file —
  `DATABASE_URL`, `SESSION_SECRET`, `APP_URL`, `AI_PROVIDER`, `AUTH_MODE`, `SMTP_*`,
  `INITIAL_ADMIN_EMAIL`, etc.) and fails fast at startup if any required one is missing/invalid
  (confirmed: `env.ts` already does this via Zod — no change needed here).
- Build arg: `GIT_HASH` (default `unknown`), exposed to the running container as the `GIT_HASH` env
  var. *(Phase 1 wires this into `/health/ready`'s response body — not done yet as of this task.)*

- [x] **Step 1: Write `.dockerignore` at the repo root**

```
# Shared .dockerignore for apps/api/Dockerfile and apps/web/Dockerfile —
# both build with the repo root as context (needed to reach packages/shared
# and the workspace lockfile), so this file applies to both builds.
node_modules
**/node_modules
dist
**/dist
build
**/build
*.tsbuildinfo
.env
.env.*
!.env.example
compose.override.yaml
*.log
coverage
**/coverage
playwright-report
test-results
.DS_Store
.git
.remember
.superpowers
docs
init.md
```

- [x] **Step 2: Write `apps/api/Dockerfile`**

```dockerfile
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
```

- [x] **Step 3: Build it**

Run: `docker build -f apps/api/Dockerfile -t dgta-api:test .` (from repo root)
Expected: build succeeds, final step `naming to docker.io/library/dgta-api:test done`.

- [x] **Step 4: Verify it boots and passes both health endpoints**

Run (with a real Postgres reachable — `bin/dev-up` first):
```sh
docker run --network <network postgres is on> \
  -e NODE_ENV=production -e PORT=3000 -e APP_URL=https://dgta.example \
  -e DATABASE_URL=postgresql://dgta:dgta@<postgres host>:5432/dgta_ai_service \
  -e SESSION_SECRET=$(openssl rand -hex 32) -e AI_PROVIDER=mock -e AUTH_MODE=magic-link \
  -e SMTP_HOST=localhost -e SMTP_PORT=1025 -e SMTP_FROM=no-reply@dgta.example \
  -e INITIAL_ADMIN_EMAIL=admin@dgta.example \
  -d --name dgta-api-smoke dgta-api:test
docker exec dgta-api-smoke wget -qO- http://127.0.0.1:3000/health/live
docker exec dgta-api-smoke wget -qO- http://127.0.0.1:3000/health/ready
docker rm -f dgta-api-smoke
```
Expected: both print `{"status":"ok"}`. (Verified directly — see commit history for this
exact run's output.)

- [x] **Step 5: Commit**

```bash
git add apps/api/Dockerfile .dockerignore
git commit -m "Add apps/api production Dockerfile"
```

## Task 2: `apps/web/Dockerfile` + nginx template

**Files:**
- Create: `apps/web/Dockerfile`
- Create: `apps/web/nginx.conf.template`

**Interfaces:**
- Consumes: Task 1's pattern (same base image, same pnpm pin, same repo-root context).
- Produces: a `dgta-web:<tag>` image, listening on `8080` (nginx-unprivileged's standard
  unprivileged port). Serves the built SPA from `/`, with a `try_files $uri /index.html` SPA
  fallback. Reverse-proxies `/api/*` to `http://${API_UPSTREAM_HOST}:3000` (default
  `API_UPSTREAM_HOST=api`, overridden per blue-green slot in Phase 2 via `-e
  API_UPSTREAM_HOST=api-<slot>`). Serves `/version.json` with the exact `GIT_HASH` baked in at
  build time — this is what Phase 2's live-traffic verification and Phase 3's monitoring both read.

- [x] **Step 1: Write `apps/web/nginx.conf.template`**

```nginx
# Rendered by the nginx-unprivileged base image's own entrypoint
# (envsubst-on-templates) at container start — standard for this single
# container, unlike the production `edge` container Phase 2 introduces,
# which deliberately bypasses that same auto-render (see Phase 2's design).
#
# API_UPSTREAM_HOST lets a blue-green slot's web container reach ITS OWN
# matching api container by name (e.g. `api-blue`), not whatever the bare
# "api" compose service name currently resolves to mid-deploy — see
# apps/web/Dockerfile's default and Phase 2's deploy script.
server {
    listen 8080;
    server_name _;

    root /usr/share/nginx/html;
    index index.html;

    location /api/ {
        proxy_pass http://${API_UPSTREAM_HOST}:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        # This app streams AI replies over SSE through this exact path
        # (browser -> this proxy -> api) — buffering or a short read
        # timeout here would both break streaming and have nginx silently
        # cut a long-lived reply short.
        proxy_buffering off;
        proxy_read_timeout 300s;
    }

    location / {
        try_files $uri /index.html;
    }
}
```

- [x] **Step 2: Write `apps/web/Dockerfile`**

```dockerfile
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
```

- [x] **Step 3: Build it**

Run: `docker build -f apps/web/Dockerfile -t dgta-web:test --build-arg GIT_HASH=abc123testhash .`
Expected: build succeeds.

- [x] **Step 4: Verify SPA serving, fallback, version.json, and the /api/\* proxy**

Run (with an `api` container already running and reachable, aliased `api` on the same network):
```sh
docker run --network <shared network> -d --name dgta-web-smoke dgta-web:test
docker exec dgta-web-smoke wget -qO- http://127.0.0.1:8080/version.json
docker exec dgta-web-smoke wget -qO- http://127.0.0.1:8080/
docker exec dgta-web-smoke wget -qO- http://127.0.0.1:8080/some/deep/route
docker exec dgta-web-smoke wget -qO- -S http://127.0.0.1:8080/api/assistants
docker rm -f dgta-web-smoke
```
Expected: `version.json` prints `{"hash":"abc123testhash"}`; `/` and the deep route both serve the
SPA shell (`<div id="root">`); the `/api/assistants` proxy returns a real app-level `401
Unauthorized` (proving it reached the api container, not an nginx 502/504). (Verified directly.)

- [x] **Step 5: Commit**

```bash
git add apps/web/Dockerfile apps/web/nginx.conf.template
git commit -m "Add apps/web production Dockerfile"
```

## Task 3: `bin/build-images` + its test, wired into `test:scripts`

**Files:**
- Create: `bin/build-images`
- Create: `bin/build-images.test.sh`
- Modify: `package.json:11` (`test:scripts`)
- Modify: `README.md` (new "Production images" section)

**Interfaces:**
- Consumes: Task 1 + Task 2's Dockerfiles, `bin/dev-up` (idempotent Postgres startup).
- Produces: a repeatable smoke test any later phase (and CI) can run as-is: `bin/build-images
  [--tag <tag>]`. Exit 0 only if both images build AND the smoke assertions pass.

- [x] **Step 1: Write `bin/build-images`** (full content — see the real file at
  `bin/build-images` in this repo; reproduced here would duplicate ~170 lines verbatim with no
  benefit over reading the committed file directly, which the next task/person will do anyway).
  Key design points, so a reviewer doesn't have to reverse-engineer them from the diff:
  - Computes `GIT_HASH` via `git rev-parse HEAD` (full SHA, not short) — matches what Phase 1's
    `/health/ready` revision field and Phase 2's cutover verification will compare against.
  - Runs both images on a throwaway Docker network (`dgta-build-images-$$`), named containers
    `dgta-build-images-api-$$`/`dgta-build-images-web-$$`, all torn down via an `EXIT` trap.
  - The api container reaches Postgres via `host.docker.internal` (with
    `--add-host=host.docker.internal:host-gateway` for plain-Linux Docker Engine compatibility) —
    deliberately NOT by joining `bin/dev-up`'s own compose-generated network by name, which would
    require guessing/parsing that project's network naming.
  - Asserts, in order: api `/health/live` reachable (polled, 20×1s) → api `/health/ready` reports
    `"status":"ok"` → web `/version.json` contains the exact `GIT_HASH` just built → web `/` and a
    deep SPA route both serve the shell → web's `/api/*` proxy returns neither a `502` nor `504`
    (proving it reached the api container).

- [x] **Step 2: Run it for real**

Run: `bin/build-images`
Expected: ends with `All checks passed: dgta-api:local and dgta-web:local (GIT_HASH=<full sha>)`.
(Verified directly.)

- [x] **Step 3: Write `bin/build-images.test.sh`** (argument-handling only, matching this
  project's existing convention that a script's own `.test.sh` covers its argument handling via
  mocks, not a real Docker build — see `bin/run-tests.test.sh`'s own top-of-file comment for the
  precedent). Asserts: `--help`/`-h` exit 0 with output; an unknown option, `--tag` with no value,
  and a missing `.env` are all rejected *before* a PATH-shadowed mock `docker` is ever invoked
  (proven via a marker file the mock touches on any call).

- [x] **Step 4: Run it**

Run: `bin/build-images.test.sh`
Expected: `All build-images.test.sh assertions passed.`

- [x] **Step 5: Wire into `package.json`'s `test:scripts`**

```json
"test:scripts": "bin/init-env.test.sh && bin/dev-up.test.sh && bin/run-tests.test.sh && bin/run-e2e.test.sh && bin/build-images.test.sh"
```

- [x] **Step 6: Run the full suite and confirm it's still green**

Run: `pnpm test:scripts`
Expected: every script prints its own "all assertions passed" line, ending with
`All build-images.test.sh assertions passed.`

- [x] **Step 7: Document in README.md**, under a new "Production images" section: both `docker
  build` commands, `bin/build-images` usage, and a pointer to the design spec + this plan doc.

- [x] **Step 8: Commit**

```bash
git add bin/build-images bin/build-images.test.sh package.json README.md
git commit -m "Add bin/build-images: build + smoke-test production images"
```

## Spec coverage check

Every Phase 0 item from `docs/superpowers/specs/2026-12-15-blue-green-deploy-and-monitoring-design.md`
is covered: `apps/api/Dockerfile` (multi-stage, non-root, `GIT_HASH` build arg) — Task 1;
`apps/web/Dockerfile` (nginx-unprivileged, `API_UPSTREAM_HOST`-addressable, `version.json`) — Task
2; `.dockerignore` — Task 1; "both images are exercised by a build-only smoke test" —
`bin/build-images`, Task 3 (the spec left the exact script name as "TBD at plan time"; resolved
here as `bin/build-images`).

## What Phase 1 still needs to do (not this phase's job)

- `/health/ready`'s JSON does not yet include a `revision` field — `GIT_HASH` is baked into the
  image and exposed as an env var, but no code reads it into the health response yet. Phase 1 adds
  that.
- `trust proxy`, graceful shutdown/SSE drain, and `env.ts`'s production-only refinements beyond
  what already exists are all still open — see the design spec's Phase 1 section.
- The CSP-header-at-the-serving-layer gap `docs/follow-ups.md` already tracks is **still open**:
  `apps/web/nginx.conf.template` does not set a `Content-Security-Policy` header. Deliberately not
  added here — follow-ups.md already treats this as a real, tracked, deliberately-deferred gap
  pending its own design decision (nonce-based CSP, `sonner` patch), not something to silently
  bolt on as a side effect of containerizing. Flagging again here so it isn't lost: **do not ship
  this to real production traffic until that gap is closed or explicitly re-accepted.**
