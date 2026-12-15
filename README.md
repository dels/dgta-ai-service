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

`packages/shared` must be built at least once before `apps/api`/`apps/web`'s own tests or
typecheck can resolve `@dgta/shared` (both depend on its `dist/`, which is gitignored and not
rebuilt automatically by `pnpm -r test`/`typecheck` on their own):

```sh
pnpm --filter @dgta/shared build
pnpm -r test                                                    # unit/integration tests across every package
pnpm -r typecheck
pnpm -r lint
```

Re-run `pnpm --filter @dgta/shared build` any time you change something under
`packages/shared/src` and only then run `apps/api`/`apps/web`'s tests directly (rather than
through `pnpm dev`, which keeps it rebuilt automatically via its own watch mode).

### End-to-end tests

```sh
pnpm --filter @dgta/web exec playwright install chromium        # one-time: the matching browser binary isn't installed with the package
pnpm --filter @dgta/web test:e2e
```

This starts its own `apps/api`/`apps/web` dev servers against the same Postgres/Mailpit containers
`bin/dev-up` starts, so those must already be running first.

**Caveat:** `POST /api/auth/magic-link` is rate-limited to 5 requests per 15 minutes per IP, and
every local test run shares `127.0.0.1`. Running this e2e suite repeatedly in a short window — or
running it right before/after manual testing against the same local dev stack — can exhaust that
limit and turn a real rate-limit rejection into a confusing failure. If you hit this, wait for the
window to clear (up to ~15 minutes) or inspect `AuditLog` directly to see how much budget is left.
