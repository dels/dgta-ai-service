# DGTA AI Assistant

A chat application that lets DGTA members talk to configured AI assistants through a streamed,
ChatGPT-style interface. Members authenticate via magic link or, where configured, via OIDC/SSO;
every message is streamed over SSE, budgeted and rate-limited server-side, and backed by Postgres
for durable history. This is a pnpm monorepo: `apps/api` (Express/Prisma/Postgres), `apps/web`
(React/Vite SPA), `packages/shared` (Zod schemas + the SSE wire protocol shared by both).

Full architecture/security/privacy/operations docs are Plan 3's job; this README is a quick-start
only. See `docs/decisions.md` for recorded architecture decisions and `docs/follow-ups.md` for
known, deliberately-deferred gaps.

## Prerequisites

- Docker (for local Postgres + Mailpit)
- Node.js, version pinned in `.nvmrc` (currently `26.15.0`) — `nvm use`
- pnpm (`corepack enable` is enough on a Node install with Corepack)

## Quick start

```sh
bin/init-env                                                  # generate .env (prompts for INITIAL_ADMIN_EMAIL / SMTP_FROM)
pnpm install                                                   # before bin/dev-up: its test-DB migration step needs apps/api/node_modules populated
bin/dev-up                                                     # docker compose up -d postgres mailpit, create+migrate the test DB
pnpm --filter @dgta/shared build                                # apps/api and apps/web both import @dgta/shared's built dist/, not its source
pnpm --filter @dgta/api exec prisma migrate deploy             # apply migrations to the main dev database
pnpm --filter @dgta/api exec tsx prisma/seed.ts                 # seed an initial admin + a published mock assistant
pnpm dev                                                        # runs apps/api, apps/web, and packages/shared's build watch together
```

The web app is then at `http://localhost:5173`, the API at `http://localhost:3000`, and Mailpit's
web UI (to read magic-link emails in dev, instead of a real inbox) at `http://localhost:8025`.

`bin/init-env` and `bin/dev-up` both support `--help`/`-h` for the exact details of what each one
does.

## Running the tests

```sh
bin/run-tests                                                   # unit/integration tests across every package
bin/run-e2e                                                     # Playwright end-to-end suite
```

Both scripts handle every precondition automatically: starting/validating Postgres + Mailpit
(`bin/dev-up`), checking `DATABASE_URL_TEST` is set in `.env`, and building `packages/shared`
(`apps/api`/`apps/web` resolve `@dgta/shared` from its gitignored `dist/`, not from source — this
isn't rebuilt automatically by `pnpm -r test`/`typecheck` on their own). `bin/run-e2e` additionally
migrates and seeds the **main** dev database (`DATABASE_URL`, not `DATABASE_URL_TEST`) — the e2e
suite drives the real API dev server, which expects the seeded `dgta-assistant`. Both support
`--help` for the exact details, and `-- <args>` to forward extra arguments (e.g. a single test file,
or `--headed` for Playwright).

Equivalently, by hand:

```sh
pnpm --filter @dgta/shared build
pnpm -r test
pnpm -r typecheck
pnpm -r lint
pnpm --filter @dgta/web exec playwright install chromium        # one-time: the matching browser binary isn't installed with the package
pnpm --filter @dgta/web test:e2e
```

Re-run `pnpm --filter @dgta/shared build` any time you change something under
`packages/shared/src` and only then run `apps/api`/`apps/web`'s tests directly (rather than
through `pnpm dev`, which keeps it rebuilt automatically via its own watch mode).

`bin/run-tests.test.sh` and `bin/run-e2e.test.sh` are these two scripts' own automated tests (fully
mocked — no real Docker/Postgres/browser involved), run via `pnpm test:scripts` alongside
`bin/init-env`'s and `bin/dev-up`'s.

### End-to-end tests

`bin/run-e2e` starts its own `apps/api`/`apps/web` dev servers against the same Postgres/Mailpit
containers `bin/dev-up` starts, so those must already be running first (it runs `bin/dev-up`
itself, so this is automatic).

**Caveat:** `POST /api/auth/magic-link` is rate-limited to 5 requests per 15 minutes per IP, and
every local test run shares `127.0.0.1`. Running this e2e suite repeatedly in a short window — or
running it right before/after manual testing against the same local dev stack — can exhaust that
limit and turn a real rate-limit rejection into a confusing failure. If you hit this, wait for the
window to clear (up to ~15 minutes) or inspect `AuditLog` directly to see how much budget is left.

## Production images

`apps/api/Dockerfile` and `apps/web/Dockerfile` build this app's two production images. Both use
the **repo root** as their build context (not their own `apps/*` directory) — they need
`packages/shared`'s source and the workspace lockfile:

```sh
docker build -f apps/api/Dockerfile -t dgta-api:local --build-arg GIT_HASH="$(git rev-parse HEAD)" .
docker build -f apps/web/Dockerfile -t dgta-web:local --build-arg GIT_HASH="$(git rev-parse HEAD)" .
```

`bin/build-images` builds both with the current commit's hash and smoke-tests them together
(api's health endpoints, web's SPA + its `/api/*` reverse proxy to api, and that web's
`version.json` carries the exact hash just built):

```sh
bin/build-images                # builds + smoke-tests both images, tagged :local
bin/build-images --tag v123     # same, with a custom tag
bin/build-images --help
```

This is the first of four planned deployment phases (containerize → app readiness → blue-green
deploy → monitoring) — see
`docs/superpowers/specs/2026-12-15-blue-green-deploy-and-monitoring-design.md` for the full design,
and `docs/superpowers/plans/` for each phase's own plan doc.

## Deploying to production

`compose.production.yaml` + `bin/deploy`/`bin/deploy-remote` implement true zero-downtime
blue-green deploys: `bin/deploy` runs locally (tests, pushes `.env.<env>` to the host, SSHes in),
`bin/deploy-remote` runs on the deploy host and does the actual build/health-check/cutover.

```sh
cp .env.prod.example .env.prod   # fill in every value — see that file's own comments
bin/deploy prod                  # or: bin/deploy prod <branch> [--omit-tests] [--auto-push]
bin/deploy --help
bin/deploy-remote --help
```

Host nginx (TLS termination on the shared host this deploys onto) is wired by hand, once, from
`infra/host-nginx-reference/dgta.location.conf.example` — never automated, since host nginx is
shared infrastructure for other projects on the same host.

`bin/check-env-completeness` (part of `pnpm test:scripts`) asserts every `.env.prod.example` key
actually reaches `api`'s `environment:` block in `compose.production.yaml` — the exact class of bug
("a var is in `.env.<env>` but Compose never passes it into the container") that caused a real
incident in a sibling project's history.

`bin/deploy-remote.test.sh` is a scripted integration test suite for the blue-green mechanism
itself (first deploy, a cutover under live load with a zero-downtime assertion, a forced
health-check failure's rollback, and always-on-service config-drift detection), run against real
local Docker — confirmed passing, including a real 113-request/0-failure cutover measurement. It
is **not** part of `pnpm test:scripts` (it builds real images and takes real time) — run it
explicitly: `bin/deploy-remote.test.sh`.

See `docs/superpowers/plans/2026-12-15-phase-2-blue-green-deploy.md` for the full design reasoning,
every gotcha found while building this, and exactly what has been executed and verified (the
blue-green mechanism itself, end-to-end) versus what hasn't (`bin/deploy`'s SSH half — no real
remote host was available to test against).

## Monitoring

`infra/monitoring/` is a standalone Prometheus/Alertmanager/Grafana/blackbox-exporter stack,
meant to run on a **separate host** from the app host, reached over a WireGuard tunnel (same
pattern as intern.logenhelfer.de's documented tunnel setup):

```sh
cd infra/monitoring
cp .env.monitoring.example .env.monitoring   # fill in every value
# Also edit (one-time, by hand — see each file's own comment):
#   prometheus/prometheus.yml      — replace every <APP_HOST_TUNNEL_IP>
#   alertmanager/alertmanager.yml  — replace <ALERT_RECEIVER_WEBHOOK_URL>
docker compose --env-file .env.monitoring up -d
```

`compose.monitoring-agents.yaml` (repo root) adds the app-host-side exporters
(node_exporter/cadvisor/postgres_exporter) this stack scrapes — enable it per environment by
adding `COMPOSE_EXTRA_FILES=compose.monitoring-agents.yaml` to that environment's `.env.<env>`,
then start them once by hand (they're not part of the ordinary blue-green deploy):

```sh
docker compose -f compose.production.yaml -f compose.monitoring-agents.yaml \
  --env-file .env.<env> -p <project> up -d node-exporter cadvisor postgres-exporter
```

`bin/check-monitoring-config` (part of `pnpm test:scripts`) validates every config file here with
the real tools (`promtool`, `amtool`, `docker compose config`).

See `docs/superpowers/plans/2026-12-15-phase-3-monitoring.md` for the full design, every real bug
found while building this (two wrong image version pins, a Grafana mount conflict), and exactly
what was verified end-to-end versus what couldn't be (cAdvisor's container-name labeling on this
sandbox, and the real cross-host tunnel — no second host was available to test against).
