# DGTA AI Assistant — Foundation & Vertical Slice (Plan 1 of 3) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **Commit once per task, on this worktree branch only.** The user authorized branch commits by explicitly choosing the isolated-worktree + PR workflow for executing this plan; that does not authorize touching `main` or pushing anywhere — only the human merges, after the final whole-branch review. Each task's implementer commits its own work in the worktree before handing off to review. Skip any "Step N: Commit" pattern that asks for a commit per TDD red/green microcycle — one commit per task (or a small handful for a large task) is enough.
>
> **Full spec:** `init.md` at repo root (German). This plan implements spec sections 1–7, 10 (schema), 11 (budget/rate-limiting core), 14 (security baseline), 17 (config), plus the Phase 2/3 slices of section 20. Sections 8/9/12 (assistant admin UI, RAG, dashboards) are **Plan 2**. Sections 13/16/18/19 full depth (privacy UX, deploy docs, CI, full test matrix) are **Plan 3**. Do not implement Plan 2/3 scope early except where a Plan 1 task explicitly says to lay groundwork for it.

**Goal:** A member can open the app, log in via a magic-link email (or, where configured, via OIDC), start a conversation with the one seeded "DGTA" assistant, and watch a streamed reply arrive token-by-token, with the full request transactionally budget-checked, rate-limited, and persisted (or, for temporary chats, deliberately *not* persisted) — all runnable locally with `docker compose` and one seed command, with automated tests proving it.

**Architecture:** pnpm monorepo. `packages/shared` holds Zod schemas, shared TS types, and the SSE wire protocol + parser, imported by both apps. `apps/api` is a modular-monolith Express app (`src/modules/<domain>`), each module owning its routes, service functions, and Prisma access; cross-cutting concerns (config, logger, clock, errors, db) live in `src/lib`. `apps/web` is a Vite + React SPA that talks only to `apps/api`, never directly to OpenAI. All server-side state that must survive a restart or be shared across instances (sessions, rate-limit counters, budget reservations, background jobs) lives in PostgreSQL — nothing load-bearing sits in process memory, so the API can run as more than one instance later.

**Tech Stack:** TypeScript 6.0.3 (strict) — **not 7.0.2**; Task 1 found and empirically confirmed that no stable `@typescript-eslint` release supports TS 7 yet (it throws at `require()` time), so every package pins `typescript` to `6.0.3`, the highest stable version within `@typescript-eslint@8.75.0`'s declared peer range (`>=4.8.4 <6.1.0`) — re-check this pairing if a later task updates `@typescript-eslint`. Node.js 26.15.0 LTS ("Lithium"), pnpm workspaces, Express 5.3.0, Prisma 7.10.1 + `@prisma/client` 7.10.1, PostgreSQL 17 (Docker image `postgres:17-alpine` — verify this is still a maintained tag at execution time and pin whatever current major is current-stable, keeping the `-alpine` minor float), Zod 4.6.7, Pino 10.4.0 / pino-http 11.0.0, Helmet 9.0.0, official `openai` SDK 7.74.0, `openid-client` 6.9.1, `oidc-provider` 9.16.1 (test-only, in-process mock IdP), React 19.3.1, `react-dom` 19.3.1, `react-router` 8.5.4, Vite 8.4.2 + `@vitejs/plugin-react` 6.3.1, Tailwind CSS 4.3.5 + `@tailwindcss/vite` 4.3.5, shadcn CLI 4.24.1 (component generator, not a runtime dependency — generated components are vendored into the repo), `lucide-react` 1.91.0, `@tanstack/react-query` 5.108.7, `react-hook-form` 7.93.0 + `@hookform/resolvers` 7.0.16, `react-markdown` 10.1.0 + `remark-gfm` 4.0.1 + `rehype-sanitize` 6.0.0, Vitest 5.1.2, Supertest 7.3.2, `@playwright/test` 1.66.0, ESLint 10.17.0 + `@typescript-eslint` 8.75.0, Prettier 3.10.2, `tsx` 4.23.15 (dev-time TS execution for `apps/api`'s dev server and the seed script — Task 1 confirmed Node 26's native `--experimental-strip-types` can't resolve this codebase's NodeNext-style `./x.js`→`.ts` import specifiers and rejects constructor parameter properties, so `tsx` is the real mechanism, not a fallback; pinned one patch behind the nominal `4.23.16` solely because pnpm's `minimumReleaseAge` supply-chain gate rejected that one-day-old release — bump it once it ages past the gate if preferred), `concurrently` 10.1.0 (root `dev` script only).

All versions above were looked up live on 2026-12-13 via `npm view <pkg> version` / `nodejs.org/dist/index.json` — do not substitute versions from training data. `prisma`'s own `latest` npm dist-tag currently points at an `8.0.0-rc` pre-release; deliberately pin `7.10.1` (the `prev` tag) for both `prisma` and `@prisma/client` instead — a release candidate has no place in a budget-critical production app. If, by the time this plan is executed, meaningfully newer *stable* versions exist, re-run the lookups and use those instead; re-verify this specific Prisma rc-vs-stable situation first since it may have resolved.

## Global Constraints

These apply to every task below; re-check them whenever a step seems to conflict.

- **No real clock reads anywhere in business logic.** Inject a `Clock` (Task 4) into every service that computes a TTL, a time window, a "now", or a retention cutoff: magic-link expiry, session expiry/rotation, rate-limit windows, monthly budget periods, 90-day retention, SSE heartbeats. Tests use a fake/manual clock — never `setTimeout`-based real-time waits for correctness assertions (`vi.useFakeTimers()` is fine for timer-driven code, but the "current time" value itself must come from the injected `Clock`, not `Date.now()`/`new Date()` called directly in src code outside `lib/clock.ts`).
- **No process-local load-bearing state.** Sessions, rate-limit counters, budget reservations, idempotency state, and background jobs all live in Postgres, read/written inside transactions where concurrency matters. Nothing is cached in a module-level `Map`/`Set` as the source of truth (an in-memory read cache that's safe to lose is fine; a counter that would silently reset to zero on restart or diverge across instances is not).
- **Never trust client input for identity, role, model name, system prompt, or limits.** Every one derived server-side from the authenticated session / DB state, validated with Zod at the HTTP boundary.
- **Monetary values are integers.** All costs/budgets/limits in the schema are `BigInt` "micros" (1 EUR = 1_000_000 micros). Never use `Float`/`Decimal` JS arithmetic on money; never store money as a JS `number`.
- **UTC everywhere.** All `DateTime` columns are stored and reasoned about in UTC; the one exception is the UI layer formatting a date for display, which must use `Intl.DateTimeFormat` with explicit `timeZone` where it matters, not implicit locale TZ.
- **English identifiers, German UI copy.** Variable/function/file/table/column names, comments, commit-adjacent docs: English. Any string literal a member or admin reads in the browser: German.
- **No placeholder UI.** Don't ship a button, tab, or menu item that doesn't do what it visibly claims. If a Plan-1 task deliberately stops short of full functionality (e.g., OIDC admin configuration screen is Plan 2), the corresponding UI entry point simply doesn't exist yet in Plan 1 — don't render a disabled stub.
- **Every `bin/` shell script gets an accompanying automated test, not just manual verification.** (Task 2's review caught this gap after the fact — bin/init-env and bin/dev-up shipped with only hand-run verification.) Don't add a new shell-testing framework/dependency for this (no `bats`) — write a plain POSIX-`sh` test script (e.g. `bin/init-env.test.sh`) that runs the real script against a scratch directory with assertions (`[ "$actual" = "$expected" ] || { echo "FAIL: ..."; exit 1; }`) and a nonzero exit on any failure, covering at minimum: `--help`/`-h` exits 0 and prints something, the script's core success path, and its main documented failure mode (e.g. refusing to overwrite without `--force`). This applies to `bin/db-migrate` and `bin/db-seed` too once Task 3 creates them.
- **Placeholder system prompt is explicitly marked.** Until the real CustomGPT prompt is supplied, the seed/migration data uses the literal string `[PLACEHOLDER: Original-Systemprompt noch nicht eingefügt — ersetzen vor Produktivbetrieb]` as the `systemPrompt` value, never silently invented wording.
- **No paid API calls.** Nothing in this plan calls OpenAI with a real key. `OpenAIProvider` is implemented and unit-tested against a stubbed HTTP layer (`undici`'s `MockAgent`, or an injected fetch); it is never exercised end-to-end against the real API in this plan. Default `.env` / test config is `AI_PROVIDER=mock`.
- **`store: false` is not a privacy guarantee by itself** — note this in code comments near the OpenAI provider and revisit in Plan 3's privacy docs; Plan 1 just needs to set it and reason about context correctly for reasoning-model response-item passthrough.

---

## File Structure

```
dgta-ai-service/
├── package.json                     # root workspace scripts (dev, build, test, lint, typecheck)
├── pnpm-workspace.yaml
├── tsconfig.base.json                # strict shared compiler options
├── .eslintrc.cjs (or eslint.config.js — check current ESLint 10 flat-config requirement)
├── .prettierrc.json
├── .gitignore
├── .env.example
├── .nvmrc                            # "26.15.0"
├── compose.yaml
├── compose.override.yaml.example
├── bin/
│   ├── init-env                     # generates .env with random secrets, prompts for mandatory values
│   ├── dev-up                       # docker compose up -d postgres mailpit; pnpm install; prisma migrate deploy; seed
│   ├── db-migrate                   # wraps `pnpm --filter api exec prisma migrate <args>`
│   └── db-seed                      # wraps `pnpm --filter api exec tsx prisma/seed.ts`
├── packages/
│   └── shared/
│       ├── package.json
│       ├── src/
│       │   ├── index.ts
│       │   ├── sse/
│       │   │   ├── events.ts        # SSE event union + Zod schemas
│       │   │   └── parser.ts        # fragment-safe SSE parser
│       │   ├── schemas/
│       │   │   ├── auth.ts
│       │   │   ├── assistant.ts
│       │   │   ├── conversation.ts
│       │   │   └── errors.ts        # RFC 9457 problem-details Zod schema
│       │   └── clock.ts             # Clock interface (shared type only; impls live per-app)
│       └── vitest.config.ts
├── apps/
│   ├── api/
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   ├── vitest.config.ts
│   │   ├── prisma/
│   │   │   ├── schema.prisma
│   │   │   ├── migrations/
│   │   │   └── seed.ts
│   │   └── src/
│   │       ├── server.ts            # process entrypoint: listen + graceful shutdown wiring
│   │       ├── app.ts                # createApp(): Express app factory (no listen) — what tests import
│   │       ├── config/
│   │       │   ├── env.ts            # Zod-validated env schema + loader
│   │       │   └── settings.ts       # loads AppSettings row, typed accessors
│   │       ├── lib/
│   │       │   ├── clock.ts          # SystemClock, ManualClock
│   │       │   ├── db.ts             # PrismaClient singleton
│   │       │   ├── logger.ts         # pino instance + redaction config
│   │       │   ├── errors.ts         # ProblemDetailsError + Express error middleware
│   │       │   ├── crypto.ts         # token generation/hashing helpers
│   │       │   └── csrf.ts           # synchronizer-token CSRF helpers
│   │       ├── middleware/
│   │       │   ├── session.ts        # loads session from cookie, attaches req.user
│   │       │   ├── requireAuth.ts
│   │       │   └── requireRole.ts
│   │       ├── modules/
│   │       │   ├── health/
│   │       │   │   └── routes.ts
│   │       │   ├── auth/
│   │       │   │   ├── authStrategy.ts        # AuthStrategy interface
│   │       │   │   ├── magicLinkStrategy.ts
│   │       │   │   ├── oidcStrategy.ts
│   │       │   │   ├── sessionService.ts
│   │       │   │   ├── mailer.ts               # SMTP mailer interface + nodemailer impl
│   │       │   │   └── routes.ts
│   │       │   ├── assistants/
│   │       │   │   ├── service.ts
│   │       │   │   └── routes.ts
│   │       │   ├── conversations/
│   │       │   │   ├── service.ts
│   │       │   │   └── routes.ts
│   │       │   ├── ai/
│   │       │   │   ├── aiProvider.ts           # AIProvider interface + shared types
│   │       │   │   ├── mockAiProvider.ts
│   │       │   │   └── openAiProvider.ts
│   │       │   └── usage/
│   │       │       ├── budgetService.ts        # reserve/settle/release
│   │       │       └── rateLimitService.ts
│   │       └── jobs/
│   │           └── runner.ts                   # polling claim loop (FOR UPDATE SKIP LOCKED) — scaffold only, no jobs enqueued yet in Plan 1
│   └── web/
│       ├── package.json
│       ├── tsconfig.json
│       ├── vite.config.ts
│       ├── index.html
│       ├── playwright.config.ts
│       ├── e2e/
│       │   └── chat.spec.ts
│       └── src/
│           ├── main.tsx
│           ├── App.tsx
│           ├── lib/
│           │   ├── api.ts            # typed fetch client
│           │   └── sse.ts            # client-side consumption of the shared SSE parser
│           ├── hooks/
│           │   └── useStreamingMessage.ts
│           ├── pages/
│           │   ├── LoginPage.tsx
│           │   └── AssistantPage.tsx
│           ├── features/
│           │   └── chat/
│           │       ├── ChatLayout.tsx
│           │       ├── ConversationSidebar.tsx
│           │       ├── MessageList.tsx
│           │       └── MessageComposer.tsx
│           └── components/ui/        # shadcn-generated primitives
└── docs/
    └── superpowers/plans/2026-12-13-foundation-and-vertical-slice.md   # this file
```

Decisions worth recording in `docs/decisions.md` once Plan 3 creates it (note them now, write them up then): repo root is `dgta-ai-service` (not a nested `dgta-ai-assistant/`, matching the actual git repo); Prisma pinned to the last stable major instead of the `latest`-tagged RC; no `dotenv` dependency — Node 26 loads `.env` natively via `process.loadEnvFile`, called explicitly from each entrypoint that needs the repo-root `.env` (`apps/api/prisma.config.ts`, `apps/api/prisma/seed.ts`, `apps/api/src/server.ts`) rather than via a `--env-file` CLI flag (that flag resolves relative to cwd, which for a `pnpm --filter` script is the package directory, not the repo root where `.env` actually lives — confirmed in Task 4 that the flag form hard-fails rather than silently falling through); no Redis — all shared state is Postgres per the Global Constraints; CSRF is hand-rolled (synchronizer token stored alongside the session row) rather than via the unmaintained `csurf` package.

---

## Task 1: Workspace scaffold, TypeScript, lint, test runners

**Files:**
- Create: `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `.gitignore`, `.nvmrc`, `eslint.config.js`, `.prettierrc.json`
- Create: `packages/shared/package.json`, `packages/shared/tsconfig.json`, `packages/shared/vitest.config.ts`, `packages/shared/src/index.ts`
- Create: `apps/api/package.json`, `apps/api/tsconfig.json`, `apps/api/vitest.config.ts`
- Create: `apps/web/package.json`, `apps/web/tsconfig.json`

**Interfaces:**
- Produces: a working `pnpm install`, `pnpm -r typecheck`, `pnpm -r lint`, `pnpm -r test` from repo root. Every later task assumes these commands exist and pass.

- [ ] **Step 1: Confirm tool versions are still current**

Run:
```sh
node -v
curl -fsSL https://nodejs.org/dist/index.json | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(d.find(r=>r.lts!==false).version)"
```
If the LTS version differs from `v26.15.0`, use the actual current value everywhere this plan says `26.15.0`, and record the discrepancy in your task notes.

- [ ] **Step 2: Root workspace files**

`pnpm-workspace.yaml`:
```yaml
packages:
  - apps/*
  - packages/*
```

`package.json`:
```json
{
  "name": "dgta-ai-service",
  "private": true,
  "engines": { "node": ">=26.15.0" },
  "packageManager": "pnpm@10.0.0",
  "scripts": {
    "dev": "concurrently -n api,web -c blue,green \"pnpm --filter @dgta/api dev\" \"pnpm --filter @dgta/web dev\"",
    "build": "pnpm -r build",
    "typecheck": "pnpm -r typecheck",
    "lint": "pnpm -r lint",
    "test": "pnpm -r test",
    "test:e2e": "pnpm --filter @dgta/web test:e2e"
  },
  "devDependencies": {
    "concurrently": "10.1.0",
    "typescript": "6.0.3",
    "eslint": "10.17.0",
    "@typescript-eslint/parser": "8.75.0",
    "@typescript-eslint/eslint-plugin": "8.75.0",
    "prettier": "3.10.2"
  }
}
```
Check `pnpm --version` locally and set `packageManager` to the actually-installed pnpm major instead of guessing `10.0.0` if it differs — `corepack` will refuse a mismatch.

`.nvmrc`: `26.15.0`

`tsconfig.base.json`:
```json
{
  "compilerOptions": {
    "target": "ES2023",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "forceConsistentCasingInFileNames": true,
    "resolveJsonModule": true,
    "isolatedModules": true,
    "declaration": true,
    "declarationMap": true
  }
}
```

`.gitignore`:
```
node_modules/
dist/
build/
.env
.env.local
*.log
coverage/
playwright-report/
test-results/
.DS_Store
```

- [ ] **Step 3: ESLint flat config**

Check `eslint.config.js` syntax against the ESLint 10 docs (flat config has been default since ESLint 9; confirm nothing changed for v10) before writing it. At minimum it must: apply `@typescript-eslint` recommended + type-checked rules to `apps/**/src/**/*.ts(x)` and `packages/**/src/**/*.ts`, ignore `dist`, `node_modules`, `.prisma`, and set `languageOptions.parserOptions.project` per-package so type-aware linting works across the monorepo.

- [ ] **Step 4: `packages/shared` skeleton**

`packages/shared/package.json` — **`main`/`types` point at built `dist` output, never at raw `.ts` source.** This matters: `apps/api`'s production build (`tsc` + `node dist/server.js`) resolves `@dgta/shared` through Node's real module resolution, which cannot execute a `.ts` file — only `apps/api`'s own dev-time TS runner (`tsx`/native strip-types, from Task 1 Step 5) can. If `main` pointed at `./src/index.ts`, `pnpm -r build` would type-check fine (TS project references/`paths` can resolve source directly) but `node dist/server.js` would then crash trying to `require`/`import` a `.ts` file at runtime. So: `packages/shared` is a real buildable library.
```json
{
  "name": "@dgta/shared",
  "version": "0.0.0",
  "type": "module",
  "main": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "scripts": {
    "build": "tsc -p tsconfig.json",
    "dev": "tsc -w -p tsconfig.json",
    "typecheck": "tsc --noEmit",
    "lint": "eslint .",
    "test": "vitest run"
  },
  "dependencies": {
    "zod": "4.6.7"
  },
  "devDependencies": {
    "typescript": "6.0.3",
    "vitest": "5.1.2"
  }
}
```
`packages/shared/tsconfig.json` extends `../../tsconfig.base.json`, `rootDir: "src"`, `outDir: "dist"`, `declaration: true` (already in the base config).
`packages/shared/src/index.ts`: `export const SHARED_PACKAGE_NAME = '@dgta/shared';` (real content arrives in Task 5; this makes the package importable now).
Root `package.json`'s `dev` script (Step 2, below) needs a third `concurrently` entry running `pnpm --filter @dgta/shared dev` (its `tsc -w` watch build) alongside the api/web dev servers, so edits to shared code during development get picked up without a manual rebuild — add it now while writing that script.
Root `package.json`'s `build` script (`pnpm -r build`) relies on pnpm's recursive command respecting the workspace dependency graph (building `@dgta/shared` before `@dgta/api`/`@dgta/web`, which depend on it) — confirm this is still pnpm's default recursive-build ordering behavior for the installed pnpm version before relying on it; if it isn't, make the dependency explicit (e.g. a `"build": "pnpm --filter @dgta/shared build && pnpm --filter @dgta/api build && pnpm --filter @dgta/web build"` in the root script, or a `pnpm -r --workspace-concurrency=1` topological run).
**Resolved (confirmed during Task 1, not speculative anymore):** `typescript@7.0.2` exposes almost no JS API (the new native/Go compiler) and `@typescript-eslint/eslint-plugin@8.75.0` throws at `require()` time against it — no stable `@typescript-eslint` release supports TS 7 yet. `typescript` is pinned to `6.0.3` (the highest stable release within `@typescript-eslint@8.75.0`'s declared peer range `>=4.8.4 <6.1.0`) in every package.json in this monorepo, confirmed via a floating-promise ESLint canary in each package that type-aware linting still genuinely fires (not silently falls back to non-type-aware checking). If a later task bumps `@typescript-eslint`, re-check this pairing before assuming it still holds.

- [ ] **Step 5: `apps/api` and `apps/web` skeleton `package.json`/`tsconfig.json`**

`apps/api/package.json` scripts: `"dev": "tsx watch src/server.ts"` — **confirmed in Task 1**, not just a fallback guess: Node 26's native `--experimental-strip-types` can't rewrite this codebase's NodeNext-style `./x.js` import specifiers to resolve sibling `.ts` files, and rejects constructor parameter properties outright, so `tsx` (added as a devDependency, pinned per the Tech Stack note above) is the real mechanism. `"build": "tsc -p tsconfig.json"`, `"start": "node dist/server.js"`, `"typecheck": "tsc --noEmit"`, `"lint": "eslint ."`, `"test": "vitest run"`. (Neither script carries `--env-file=.env` — **updated in Task 4**: that flag resolves relative to cwd, not the repo root where `.env` lives, and hard-fails rather than silently skipping; `apps/api/src/server.ts` loads the repo-root `.env` itself instead, see the Decisions note above.)
`apps/web/package.json` scripts: `"dev": "vite"`, `"build": "tsc -b && vite build"`, `"typecheck": "tsc --noEmit"`, `"lint": "eslint ."`, `"test": "vitest run"`, `"test:e2e": "playwright test"`.

- [ ] **Step 6: Verify the empty workspace builds**

Run: `pnpm install && pnpm -r typecheck && pnpm -r lint && pnpm -r test`
Expected: all succeed (trivially, since there's almost no code yet) with zero errors/warnings in the output, not just exit code 0 — read the actual console output.

---

## Task 2: Docker Compose, env schema, init-env script

**Files:**
- Create: `compose.yaml`, `compose.override.yaml.example`, `.env.example`, `bin/init-env`, `bin/dev-up`
- Create: `apps/api/src/config/env.ts`
- Test: `apps/api/src/config/env.test.ts`

**Interfaces:**
- Produces: `loadEnv(rawEnv: NodeJS.ProcessEnv): AppEnv` — a Zod-parsed, typed config object every later module imports instead of touching `process.env` directly. Throws `EnvValidationError` (extends `Error`, has `.issues: z.ZodIssue[]`) on invalid/missing config. In `NODE_ENV=production`, additionally throws if `SESSION_SECRET` is unset/short, `OPENAI_STORE` is not `false`, or `AUTH_MODE=oidc` is selected without `OIDC_ISSUER`/`OIDC_CLIENT_ID`/`OIDC_CLIENT_SECRET` all set.

- [ ] **Step 1: `.env.example`**

```dotenv
# --- Runtime ---
NODE_ENV=development
PORT=3000
# Public origin the SPA is served from; used for cookie Domain, CORS allow-list, and magic-link URLs.
APP_URL=http://localhost:5173

# --- Database ---
# Standard libpq connection string. Dev default below matches compose.yaml's random-ish local-only port.
DATABASE_URL=postgresql://dgta:dgta@localhost:55432/dgta_ai_service

# --- Sessions / CSRF ---
# 64+ hex chars. Generate with: openssl rand -hex 32
SESSION_SECRET=

# --- AI Provider ---
# "mock" (default, no external calls, deterministic canned responses) or "openai"
AI_PROVIDER=mock
OPENAI_API_KEY=
OPENAI_MODEL=
# Must stay "false" until Plan 3's documented zero-data-retention review is complete.
OPENAI_STORE=false

# --- Auth ---
# "magic-link" (default, no external IdP needed) or "oidc"
AUTH_MODE=magic-link

OIDC_ISSUER=
OIDC_CLIENT_ID=
OIDC_CLIENT_SECRET=

# --- Outbound email (magic links) ---
# Point at Mailpit in local dev (see compose.yaml); real SMTP in production.
SMTP_HOST=localhost
SMTP_PORT=1025
SMTP_USER=
SMTP_PASSWORD=
SMTP_FROM=no-reply@dgta.example

# --- Bootstrap ---
# Seed script grants this address an ADMIN role on first run.
INITIAL_ADMIN_EMAIL=admin@dgta.example

LOG_LEVEL=info
```
Every variable above needs a one-line comment explaining it (already included); do not add variables this plan doesn't use yet (e.g., no `REDIS_URL` — there is no Redis).

- [ ] **Step 2: `bin/init-env`**

POSIX `sh`, executable, handles `--help`/`-h`, refuses to overwrite an existing `.env` without `--force`. It copies `.env.example`, fills `SESSION_SECRET` with `openssl rand -hex 32`, and interactively prompts (with the `.env.example` default shown) for `INITIAL_ADMIN_EMAIL` and `SMTP_FROM`, leaving everything else as the documented example value. Help text must explain: what the script does, that it writes `.env` in the repo root, which values it fills automatically vs. asks for, and a usage example.

- [ ] **Step 3: `compose.yaml`**

```yaml
services:
  postgres:
    image: postgres:17-alpine   # verify 17 is still the current stable major at execution time
    environment:
      POSTGRES_USER: dgta
      POSTGRES_PASSWORD: dgta
      POSTGRES_DB: dgta_ai_service
    ports:
      - "127.0.0.1:${DB_PORT:-55432}:5432"
    volumes:
      - dgta_ai_service_postgres_data:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U dgta -d dgta_ai_service"]
      interval: 5s
      timeout: 3s
      retries: 10

  mailpit:
    image: axllent/mailpit:v1.21   # verify current stable tag
    ports:
      - "127.0.0.1:${MAILPIT_SMTP_PORT:-1025}:1025"
      - "127.0.0.1:${MAILPIT_UI_PORT:-8025}:8025"

volumes:
  dgta_ai_service_postgres_data:
```
**Every port mapping is prefixed `127.0.0.1:`, deliberately — never leave a bare `host:container` mapping on this project.** Without the host-IP prefix, Docker publishes the port on all interfaces (`0.0.0.0`), not just localhost; on a machine where Docker's host networking is LAN-reachable (the default on native Linux Docker, and configurable on Docker Desktop), that would expose the dev Postgres (trivial `dgta`/`dgta` credentials) and Mailpit's inbox — which holds every member's magic-link login email — to other devices on the same network, directly contradicting `.env.example`'s own "local-only" framing of these ports. This applies to every compose file and every future port mapping in this plan (Plan 2/3 included), not just this one.
This is the **development** compose file (per CLAUDE.md: `compose.yaml` + a `compose.override.yaml.example`, not `docker-compose.yml`). `DB_PORT` defaults to the uncommon `55432` rather than `5432` specifically to avoid colliding with a developer's own local Postgres (overridable, since a different port every single run would be worse for repeated local dev than a fixed-but-unusual one). **Deliberately no `container_name:` on either service** — this repo does its own development in git worktrees (see `superpowers:using-git-worktrees`), and Compose derives its project name from the compose file's containing directory by default, which is different for every worktree; an explicit fixed `container_name` would collide the moment two worktrees both bring this stack up, exactly the collision CLAUDE.md's "random port and container name" rule exists to prevent. Letting Compose auto-name containers (`<project>-postgres-1` etc.) achieves that without needing true per-run randomization — confirm with `docker compose config` that the derived `name:` differs per checkout before relying on this. `bin/dev-up` already polls by service name (`docker compose ps --format ... postgres`), never by a hardcoded container name, so it isn't affected by this. Document this reading of the rule in `docs/decisions.md` in Plan 3.

`compose.override.yaml.example`: a copyable example showing how to override, e.g., `DB_PORT` or add a pgAdmin service — copy to `compose.override.yaml` (gitignored) to customize.

Add `compose.override.yaml` to `.gitignore` (Task 1's file — append this line now).

- [ ] **Step 4: `bin/dev-up`**

POSIX `sh`, `--help`/`-h` supported. Does, in order: `docker compose up -d postgres mailpit`, wait for the postgres healthcheck via `docker compose ps --format` polling (no fixed `sleep`; poll with a short interval and a timeout, print a clear timeout error if the db never becomes healthy), then print the next manual steps (`pnpm install`, `pnpm --filter @dgta/api exec prisma migrate deploy`, `pnpm --filter @dgta/api exec tsx prisma/seed.ts`) rather than running them itself, since those commands don't exist until Task 3.

- [ ] **Step 5: `apps/api/src/config/env.ts` — write the failing test first**

`apps/api/src/config/env.test.ts`:
```typescript
import { describe, expect, it } from 'vitest';
import { loadEnv, EnvValidationError } from './env.js';

const baseEnv = {
  NODE_ENV: 'development',
  PORT: '3000',
  APP_URL: 'http://localhost:5173',
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  SESSION_SECRET: 'a'.repeat(64),
  AI_PROVIDER: 'mock',
  OPENAI_STORE: 'false',
  AUTH_MODE: 'magic-link',
  SMTP_HOST: 'localhost',
  SMTP_PORT: '1025',
  SMTP_FROM: 'no-reply@dgta.example',
  INITIAL_ADMIN_EMAIL: 'admin@dgta.example',
  LOG_LEVEL: 'info',
};

describe('loadEnv', () => {
  it('parses a valid development env', () => {
    const env = loadEnv(baseEnv);
    expect(env.port).toBe(3000);
    expect(env.aiProvider).toBe('mock');
  });

  it('rejects a missing SESSION_SECRET', () => {
    const { SESSION_SECRET, ...rest } = baseEnv;
    expect(() => loadEnv(rest)).toThrow(EnvValidationError);
  });

  it('rejects AUTH_MODE=oidc without OIDC_ISSUER in production', () => {
    expect(() =>
      loadEnv({ ...baseEnv, NODE_ENV: 'production', AUTH_MODE: 'oidc' }),
    ).toThrow(EnvValidationError);
  });

  it('rejects OPENAI_STORE=true in production', () => {
    expect(() =>
      loadEnv({ ...baseEnv, NODE_ENV: 'production', OPENAI_STORE: 'true' }),
    ).toThrow(EnvValidationError);
  });

  it('accepts a complete production env', () => {
    const env = loadEnv({
      ...baseEnv,
      NODE_ENV: 'production',
      APP_URL: 'https://ki.dgta.example',
      SESSION_SECRET: 'b'.repeat(64),
    });
    expect(env.nodeEnv).toBe('production');
  });
});
```
Add further cases the same way for: invalid `APP_URL` (not a URL), invalid `AI_PROVIDER` value, `AUTH_MODE=oidc` missing only `OIDC_CLIENT_SECRET`, `PORT` not numeric, `SMTP_PORT` not numeric — one `it(...)` per case, each asserting either a specific parsed field or `.toThrow(EnvValidationError)`.

- [ ] **Step 2: Run test, verify it fails**

Run: `pnpm --filter @dgta/api test -- env.test.ts`
Expected: FAIL — `./env.js` has no exports yet.

- [ ] **Step 3: Implement `env.ts`**

Build the Zod schema from the `.env.example` variable list. Key shape decisions: `port`/`smtpPort` are `z.coerce.number().int().positive()`; `aiProvider` is `z.enum(['mock', 'openai'])`; `authMode` is `z.enum(['magic-link', 'oidc'])`; `openaiStore` is `z.coerce.boolean()` but **then** re-asserted via `.refine` to equal `false` whenever `nodeEnv === 'production'`. Use `.superRefine` on the whole object for the cross-field production checks (session secret length ≥ 64, OIDC completeness, store-false). On `safeParse` failure, throw `new EnvValidationError(result.error.issues)`. Export a type `AppEnv = ReturnType<typeof loadEnv>`.

- [ ] **Step 4: Run test, verify it passes**

Run: `pnpm --filter @dgta/api test -- env.test.ts`
Expected: PASS, all cases.

---

## Task 3: Prisma schema, raw-SQL constraints, synthetic seed

**Files:**
- Create: `apps/api/prisma/schema.prisma`
- Create: `apps/api/prisma/migrations/0001_init/migration.sql` (generated, then hand-edited)
- Create: `apps/api/prisma/seed.ts`
- Test: `apps/api/prisma/seed.test.ts` (runs seed against a disposable test database, asserts row counts/invariants)

**Interfaces:**
- Produces: every Prisma model name and field used by every later task. Treat the schema below as the single source of truth; later tasks must not invent fields it doesn't have.

- [ ] **Step 1: Confirm Prisma 7 driver/config setup against current docs**

Prisma's config file location and driver-adapter requirements have changed across recent majors. Before scaffolding, check the Prisma 7 docs for: whether a `prisma.config.ts` is required (replacing `schema.prisma`'s `generator`/`datasource` blocks for CLI config), whether a driver adapter (e.g. `@prisma/adapter-pg`) is mandatory or still optional with the default `node-postgres` engine, and the current `prisma init`/`prisma migrate dev` invocation. Adjust the steps below to match if they've changed; note the discrepancy.

- [ ] **Step 2: `apps/api/prisma/schema.prisma`**

```prisma
generator client {
  provider = "prisma-client-js"
}

datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}

enum UserRole {
  MEMBER
  ADMIN
}

enum UserStatus {
  PENDING
  ACTIVE
  DISABLED
}

enum ConversationStatus {
  ACTIVE
  DELETED
}

enum MessageRole {
  USER
  ASSISTANT
  SYSTEM
}

enum MessageStatus {
  COMPLETED
  CANCELLED
}

enum GenerationStatus {
  RESERVED
  RUNNING
  COMPLETED
  CANCELLED
  FAILED
}

enum AssistantVersionStatus {
  DRAFT
  PUBLISHED
  ARCHIVED
}

enum KnowledgeDocumentStatus {
  PENDING
  INDEXING
  READY
  FAILED
  DELETED
}

enum JobStatus {
  PENDING
  RUNNING
  COMPLETED
  FAILED
}

enum JobType {
  INDEX_KNOWLEDGE_DOCUMENT
  DELETE_PROVIDER_FILE
  DELETE_VECTOR_STORE
  PURGE_EXPIRED_CONVERSATIONS
}

enum BudgetScope {
  GLOBAL
  MEMBER
}

enum ReservationStatus {
  OPEN
  RELEASED
}

model User {
  id            String    @id @default(uuid())
  email         String    @unique
  role          UserRole  @default(MEMBER)
  status        UserStatus @default(PENDING)
  createdAt     DateTime  @default(now())
  updatedAt     DateTime  @updatedAt
  lastLoginAt   DateTime?

  membership    Membership?
  sessions      Session[]
  magicLinkTokens MagicLinkToken[]
  conversations Conversation[]
  generations   Generation[]
  usageRecords  UsageRecord[]
  usageReservations UsageReservation[]
  usageBudget   UsageBudget?
  auditLogEntries AuditLog[] @relation("AuditActor")

  @@index([role, status])
}

model Membership {
  id           String   @id @default(uuid())
  userId       String   @unique
  user         User     @relation(fields: [userId], references: [id], onDelete: Cascade)
  memberNumber String?  @unique
  provider     String?
  externalId   String?
  createdAt    DateTime @default(now())
  updatedAt    DateTime @updatedAt

  @@unique([provider, externalId])
}

model Session {
  id           String    @id @default(uuid())
  userId       String
  user         User      @relation(fields: [userId], references: [id], onDelete: Cascade)
  tokenHash    String    @unique
  csrfSecret   String
  userAgent    String?
  ipHash       String?
  createdAt    DateTime  @default(now())
  expiresAt    DateTime
  revokedAt    DateTime?
  lastSeenAt   DateTime  @default(now())

  @@index([userId])
}

model MagicLinkToken {
  id              String    @id @default(uuid())
  userId          String
  user            User      @relation(fields: [userId], references: [id], onDelete: Cascade)
  tokenHash       String    @unique
  createdAt       DateTime  @default(now())
  expiresAt       DateTime
  consumedAt      DateTime?
  requestedIpHash String?

  @@index([userId])
}

model Assistant {
  id                        String   @id @default(uuid())
  slug                      String   @unique
  name                      String
  description               String
  createdAt                 DateTime @default(now())
  updatedAt                 DateTime @updatedAt

  versions                  AssistantVersion[] @relation("AssistantVersions")
  currentPublishedVersionId String?  @unique
  currentPublishedVersion   AssistantVersion? @relation("PublishedVersion", fields: [currentPublishedVersionId], references: [id])
  conversations             Conversation[]
}

model AssistantVersion {
  id                   String                 @id @default(uuid())
  assistantId          String
  assistant            Assistant              @relation("AssistantVersions", fields: [assistantId], references: [id], onDelete: Cascade)
  versionNumber        Int
  status               AssistantVersionStatus @default(DRAFT)
  systemPrompt         String
  welcomeMessage       String
  conversationStarters Json
  provider             String
  model                String
  modelParameters      Json
  maxOutputTokens      Int
  knowledgeBaseId      String?
  knowledgeBase        KnowledgeBase?         @relation(fields: [knowledgeBaseId], references: [id])
  publishedAt          DateTime?
  publishedByUserId    String?
  createdAt            DateTime               @default(now())
  updatedAt            DateTime               @updatedAt

  publishedFor         Assistant?             @relation("PublishedVersion")
  conversations        Conversation[]

  @@unique([assistantId, versionNumber])
}

model Conversation {
  id                  String             @id @default(uuid())
  userId              String
  user                User               @relation(fields: [userId], references: [id], onDelete: Cascade)
  assistantId         String
  assistant           Assistant          @relation(fields: [assistantId], references: [id])
  assistantVersionId  String
  assistantVersion    AssistantVersion   @relation(fields: [assistantVersionId], references: [id])
  title               String?
  isTemporary         Boolean            @default(false)
  status              ConversationStatus @default(ACTIVE)
  deletedAt           DateTime?
  createdAt           DateTime           @default(now())
  updatedAt           DateTime           @updatedAt

  messages            Message[]
  generations         Generation[]

  @@index([userId, status, createdAt])
}

model Message {
  id             String        @id @default(uuid())
  conversationId String
  conversation   Conversation  @relation(fields: [conversationId], references: [id], onDelete: Cascade)
  role           MessageRole
  content        String
  status         MessageStatus @default(COMPLETED)
  citations      Json?
  createdAt      DateTime      @default(now())

  @@index([conversationId, createdAt])
}

model Generation {
  id                   String           @id @default(uuid())
  userId               String
  user                 User             @relation(fields: [userId], references: [id])
  conversationId       String?
  conversation         Conversation?    @relation(fields: [conversationId], references: [id], onDelete: SetNull)
  assistantVersionId   String
  assistantVersion     AssistantVersion @relation(fields: [assistantVersionId], references: [id])
  idempotencyKey       String
  provider             String
  model                String
  status               GenerationStatus @default(RESERVED)
  inputTokens          Int?
  cachedInputTokens    Int?
  outputTokens         Int?
  estimatedCostMicros  BigInt?
  reservedAmountMicros BigInt
  currency             String           @default("EUR")
  providerRequestId    String?
  startedAt            DateTime?
  completedAt          DateTime?
  createdAt            DateTime         @default(now())

  usageRecord          UsageRecord?
  usageReservation     UsageReservation?

  // conversationId is nullable only so a Plan-3 retention purge can delete a Conversation's content
  // while keeping this row (and its linked UsageRecord) as a permanent financial/audit record — see
  // the onDelete: SetNull above. It is always set at creation time; idempotency replay only matters
  // while the conversation still exists, so Postgres treating NULL conversationId values as distinct
  // in this unique constraint is harmless (a purged conversation's generations can never collide here
  // again, because nothing can create a new Generation against a conversationId that no longer exists).
  @@unique([conversationId, idempotencyKey])
}

model KnowledgeBase {
  id            String   @id @default(uuid())
  name          String
  provider      String   @default("openai-file-search")
  vectorStoreId String?
  createdAt     DateTime @default(now())
  updatedAt     DateTime @updatedAt

  documents          KnowledgeDocument[]
  assistantVersions  AssistantVersion[]
}

model KnowledgeDocument {
  id               String                     @id @default(uuid())
  knowledgeBaseId  String
  knowledgeBase    KnowledgeBase              @relation(fields: [knowledgeBaseId], references: [id], onDelete: Cascade)
  filename         String
  mimeType         String
  sizeBytes        Int
  uploadedByUserId String
  deletedAt        DateTime?
  createdAt        DateTime                   @default(now())
  updatedAt        DateTime                   @updatedAt

  versions         KnowledgeDocumentVersion[] @relation("DocumentVersions")
  currentVersionId String?                    @unique
  currentVersion   KnowledgeDocumentVersion?  @relation("CurrentVersion", fields: [currentVersionId], references: [id])
}

model KnowledgeDocumentVersion {
  id              String                  @id @default(uuid())
  documentId      String
  document        KnowledgeDocument       @relation("DocumentVersions", fields: [documentId], references: [id], onDelete: Cascade)
  versionNumber   Int
  status          KnowledgeDocumentStatus @default(PENDING)
  providerFileId  String?
  errorMessage    String?
  checksumSha256  String
  createdAt       DateTime                @default(now())
  indexedAt       DateTime?

  forDocument     KnowledgeDocument?      @relation("CurrentVersion")

  @@unique([documentId, versionNumber])
}

model UsageRecord {
  id            String     @id @default(uuid())
  userId        String
  user          User       @relation(fields: [userId], references: [id], onDelete: Cascade)
  generationId  String     @unique
  generation    Generation @relation(fields: [generationId], references: [id])
  periodMonth   String
  inputTokens   Int
  outputTokens  Int
  costMicros    BigInt
  createdAt     DateTime   @default(now())

  @@index([userId, periodMonth])
}

model UsageBudget {
  id                 String      @id @default(uuid())
  scope              BudgetScope
  userId             String?     @unique
  user               User?       @relation(fields: [userId], references: [id], onDelete: Cascade)
  monthlyLimitMicros BigInt
  currency           String      @default("EUR")
  createdAt          DateTime    @default(now())
  updatedAt          DateTime    @updatedAt

  @@unique([scope, userId])
}

model UsageReservation {
  id                   String             @id @default(uuid())
  generationId         String             @unique
  generation           Generation         @relation(fields: [generationId], references: [id], onDelete: Cascade)
  userId               String
  user                 User               @relation(fields: [userId], references: [id], onDelete: Cascade)
  periodMonth          String
  reservedAmountMicros BigInt
  status               ReservationStatus  @default(OPEN)
  createdAt            DateTime           @default(now())
  releasedAt           DateTime?

  @@index([userId, periodMonth, status])
}

model ModelPrice {
  id                                  String    @id @default(uuid())
  provider                            String
  model                               String
  inputPricePerMillionMicros          BigInt
  cachedInputPricePerMillionMicros    BigInt?
  outputPricePerMillionMicros         BigInt
  currency                            String    @default("EUR")
  validFrom                           DateTime
  validTo                             DateTime?
  createdAt                           DateTime  @default(now())

  @@index([provider, model, validFrom])
}

model AuditLog {
  id            String   @id @default(uuid())
  actorUserId   String?
  actor         User?    @relation("AuditActor", fields: [actorUserId], references: [id])
  action        String
  targetType    String
  targetId      String?
  metadata      Json?
  createdAt     DateTime @default(now())

  @@index([actorUserId, createdAt])
  @@index([targetType, targetId])
}

model AppSettings {
  id               String   @id @default("singleton")
  branding         Json
  usageLimits      Json
  retentionDays    Int      @default(90)
  privacyNotices   Json
  maintenanceMode  Boolean  @default(false)
  enabledFeatures  Json
  updatedAt        DateTime @updatedAt
  updatedByUserId  String?
}

model BackgroundJob {
  id           String    @id @default(uuid())
  type         JobType
  payload      Json
  status       JobStatus @default(PENDING)
  attempts     Int       @default(0)
  maxAttempts  Int       @default(5)
  lastError    String?
  runAfter     DateTime  @default(now())
  lockedAt     DateTime?
  lockedBy     String?
  createdAt    DateTime  @default(now())
  updatedAt    DateTime  @updatedAt
  completedAt  DateTime?

  @@index([status, runAfter])
}
```

- [ ] **Step 3: Generate the migration, then hand-edit for constraints Prisma can't express**

Run: `pnpm --filter @dgta/api exec prisma migrate dev --name init --create-only`
This generates `prisma/migrations/0001_init/migration.sql` from the schema above. Open that file and append (Prisma won't regenerate these on future migrations as long as you don't touch the models they reference without also updating the SQL):
```sql
-- Only one open (RESERVED or RUNNING) generation per conversation at a time.
CREATE UNIQUE INDEX "generation_one_active_per_conversation"
  ON "Generation" ("conversationId")
  WHERE "status" IN ('RESERVED', 'RUNNING');

-- Only one GLOBAL usage budget row may ever exist. Postgres unique indexes treat NULL "userId"
-- values as distinct from each other, so the ordinary @@unique([scope, userId]) constraint alone
-- would silently allow a second GLOBAL row (userId IS NULL) — which would corrupt Task 11's budget
-- sums, since reserveBudget expects to lock exactly one GLOBAL row.
CREATE UNIQUE INDEX "usage_budget_one_global"
  ON "UsageBudget" ("scope")
  WHERE "userId" IS NULL;

-- Money and token columns are never negative.
ALTER TABLE "Generation" ADD CONSTRAINT "generation_reserved_amount_nonneg" CHECK ("reservedAmountMicros" >= 0);
ALTER TABLE "UsageBudget" ADD CONSTRAINT "usage_budget_limit_nonneg" CHECK ("monthlyLimitMicros" >= 0);
ALTER TABLE "UsageReservation" ADD CONSTRAINT "usage_reservation_amount_nonneg" CHECK ("reservedAmountMicros" >= 0);
ALTER TABLE "ModelPrice" ADD CONSTRAINT "model_price_input_nonneg" CHECK ("inputPricePerMillionMicros" >= 0);
ALTER TABLE "ModelPrice" ADD CONSTRAINT "model_price_output_nonneg" CHECK ("outputPricePerMillionMicros" >= 0);

-- AppSettings is a singleton row.
ALTER TABLE "AppSettings" ADD CONSTRAINT "app_settings_is_singleton" CHECK ("id" = 'singleton');
```
Then run: `pnpm --filter @dgta/api exec prisma migrate dev` (without `--create-only`) against the dev database from `compose.yaml` (start it first: `docker compose up -d postgres`, wait for healthy) to apply it and generate the Prisma client.

- [ ] **Step 4: Confirm the partial unique index actually blocks a second concurrent reservation**

Write a throwaway `psql` check (not a committed test — just confirm the migration SQL is correct before building on it): insert two `Generation` rows for the same `conversationId` both with `status = 'RESERVED'` and confirm the second `INSERT` fails with a unique-violation. Delete the rows afterward. This is a one-time sanity check for Step 3, not a permanent test artifact.

- [ ] **Step 5: `apps/api/prisma/seed.ts` — write the test first**

`apps/api/prisma/seed.test.ts`:
```typescript
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { runSeed } from './seed.js';

const prisma = new PrismaClient();

beforeAll(async () => {
  await runSeed(prisma, { adminEmail: 'admin@dgta.example' });
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe('seed', () => {
  it('creates exactly one admin user with the configured email', async () => {
    const admins = await prisma.user.findMany({ where: { role: 'ADMIN' } });
    expect(admins).toHaveLength(1);
    expect(admins[0].email).toBe('admin@dgta.example');
    expect(admins[0].status).toBe('ACTIVE');
  });

  it('creates one published assistant version with the placeholder prompt', async () => {
    const assistant = await prisma.assistant.findUnique({
      where: { slug: 'dgta-assistant' },
      include: { currentPublishedVersion: true },
    });
    expect(assistant?.currentPublishedVersion?.systemPrompt).toContain('PLACEHOLDER');
    expect(assistant?.currentPublishedVersion?.status).toBe('PUBLISHED');
  });

  it('creates a GLOBAL usage budget matching the spec default of 250 EUR', async () => {
    const budget = await prisma.usageBudget.findFirst({ where: { scope: 'GLOBAL' } });
    expect(budget?.monthlyLimitMicros).toBe(250_000_000n);
  });

  it('is idempotent: running twice does not duplicate the assistant or the GLOBAL budget', async () => {
    await runSeed(prisma, { adminEmail: 'admin@dgta.example' });
    const assistants = await prisma.assistant.count();
    expect(assistants).toBe(1);
    const globalBudgets = await prisma.usageBudget.count({ where: { scope: 'GLOBAL' } });
    expect(globalBudgets).toBe(1);
  });
});
```
This test needs a real Postgres, and it establishes the test-database convention every later DB-touching task in this plan reuses — get it right here:

- Add `DATABASE_URL_TEST` to `.env.example` (Task 2's file — go back and add it now), pointing at a **separate database** on the same dev Postgres instance: `postgresql://dgta:dgta@localhost:55432/dgta_ai_service_test`. Never run tests against the same database `DATABASE_URL` points at.
- Add `apps/api/src/test/testPrisma.ts`: `export function getTestPrisma(): PrismaClient` (a lazily-constructed singleton built from `DATABASE_URL_TEST`, not `DATABASE_URL`) and `export async function resetTestDb(): Promise<void>` — truncates every application table in one statement: `` await getTestPrisma().$executeRawUnsafe('TRUNCATE TABLE "Message","Generation","UsageRecord","UsageReservation","Conversation","AssistantVersion","Assistant","KnowledgeDocumentVersion","KnowledgeDocument","KnowledgeBase","MagicLinkToken","Session","Membership","User","UsageBudget","ModelPrice","AuditLog","AppSettings","BackgroundJob" CASCADE') `` (adjust the exact table list if the schema above changes before this runs; list every model, order doesn't matter with `CASCADE`). This is deliberately a full wipe, not scoped deletes — simpler and fast enough at this data volume — **provided** the isolation rule below is followed.
- Isolation rule (this matters — Vitest runs test files in parallel by default, and two files both calling `resetTestDb()` against the same database will stomp each other and produce intermittent, hard-to-explain failures): in `apps/api/vitest.config.ts`, disable cross-file parallelism for this package. Check Vitest 5.1.2's current config option for this (it has moved between `threads`/`fileParallelism`/`poolOptions` across majors — confirm the current one rather than assuming) and set it so all `apps/api` test files run sequentially in one worker. `packages/shared` and `apps/web` have no DB tests and don't need this.
- Add this `DATABASE_URL_TEST` database to whatever creates `DATABASE_URL`'s database — either a second `POSTGRES_DB`-equivalent init step for the `postgres` compose service, or a one-line addition to `bin/dev-up` that runs `createdb` (via `docker compose exec postgres createdb -U dgta dgta_ai_service_test`) if it doesn't already exist, then applies the same Prisma migrations to it. Document whichever you choose in a short comment in `bin/dev-up`.

- [ ] **Step 6: Run test, verify it fails** (module doesn't exist yet) — `pnpm --filter @dgta/api test -- seed.test.ts`.

- [ ] **Step 7: Implement `runSeed`**

`export async function runSeed(prisma: PrismaClient, opts: { adminEmail: string }): Promise<void>`. Use `upsert` (keyed on `email`/`slug`) throughout so re-runs are safe. Creates: the admin `User` (`role: ADMIN`, `status: ACTIVE`); one `Assistant` (`slug: 'dgta-assistant'`, German `name`/`description` placeholders clearly marked `[Platzhalter]`); one `AssistantVersion` (`versionNumber: 1`, `status: PUBLISHED`, `systemPrompt` using the exact placeholder string from Global Constraints, `provider: 'mock'`, `model: 'mock-default'`, `maxOutputTokens: 2048`, sensible empty `modelParameters: {}`, `conversationStarters` with 2–3 German example prompts), and wire `Assistant.currentPublishedVersionId`; one `UsageBudget` (`scope: GLOBAL`, `userId: null`, `monthlyLimitMicros: 250_000_000n`); one `AppSettings` row with `id: 'singleton'` and sensible default JSON for `branding`/`usageLimits`/`privacyNotices`/`enabledFeatures`. All data is synthetic — no real DGTA branding text, logo, or copy.
`seed.ts`'s module-level code (outside `runSeed`) only runs when executed directly (`if (import.meta.url === url.pathToFileURL(process.argv[1]).href)`), so the test can import `runSeed` without triggering a second `PrismaClient` connection cycle.

- [ ] **Step 8: Run test, verify it passes.**

---

## Task 4: Express skeleton — config, logging, errors, health, Clock, graceful shutdown

**Files:**
- Create: `apps/api/src/lib/clock.ts`, `apps/api/src/lib/logger.ts`, `apps/api/src/lib/errors.ts`, `apps/api/src/lib/db.ts`
- Create: `apps/api/src/modules/health/routes.ts`
- Create: `apps/api/src/app.ts`, `apps/api/src/server.ts`
- Test: `apps/api/src/lib/clock.test.ts`, `apps/api/src/lib/errors.test.ts`, `apps/api/src/modules/health/routes.test.ts`

**Interfaces:**
- Produces:
  - `interface Clock { now(): Date }`, `class SystemClock implements Clock`, `class ManualClock implements Clock { constructor(initial: Date); now(): Date; advance(ms: number): void; set(date: Date): void }`.
  - `class ProblemDetailsError extends Error { constructor(opts: { status: number; title: string; detail?: string; type?: string; instance?: string }) }` and `problemDetailsMiddleware(): ErrorRequestHandler` (RFC 9457 `application/problem+json` body: `{ type, title, status, detail?, instance? }`).
  - `createApp(deps: { env: AppEnv; clock: Clock; prisma: PrismaClient }): express.Express` — the thing every Supertest-based test in later tasks imports and calls directly (no `listen()`).
- Consumes: `AppEnv` from Task 2, `PrismaClient` generated in Task 3.

- [ ] **Step 1: `Clock` — write the failing test**

`apps/api/src/lib/clock.test.ts`:
```typescript
import { describe, expect, it } from 'vitest';
import { ManualClock } from './clock.js';

describe('ManualClock', () => {
  it('returns the initial time until advanced', () => {
    const clock = new ManualClock(new Date('2026-01-01T00:00:00Z'));
    expect(clock.now().toISOString()).toBe('2026-01-01T00:00:00.000Z');
  });

  it('advances by the given number of milliseconds', () => {
    const clock = new ManualClock(new Date('2026-01-01T00:00:00Z'));
    clock.advance(60_000);
    expect(clock.now().toISOString()).toBe('2026-01-01T00:01:00.000Z');
  });

  it('can be set to an absolute time', () => {
    const clock = new ManualClock(new Date('2026-01-01T00:00:00Z'));
    clock.set(new Date('2030-06-15T12:00:00Z'));
    expect(clock.now().toISOString()).toBe('2030-06-15T12:00:00.000Z');
  });
});
```

- [ ] **Step 2: Run, verify fail** — `pnpm --filter @dgta/api test -- clock.test.ts`.

- [ ] **Step 3: Implement `clock.ts`** per the interface above (`SystemClock.now()` returns `new Date()`; this is the *only* file in `apps/api/src` allowed to call `new Date()`/`Date.now()` for "current time" purposes — every other module takes a `Clock` parameter).

- [ ] **Step 4: Run, verify pass.**

- [ ] **Step 5: `errors.ts` — write the failing test**

`apps/api/src/lib/errors.test.ts`:
```typescript
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { ProblemDetailsError, problemDetailsMiddleware } from './errors.js';

function appWithRoute(handler: express.RequestHandler) {
  const app = express();
  app.get('/boom', handler);
  app.use(problemDetailsMiddleware());
  return app;
}

describe('problemDetailsMiddleware', () => {
  it('renders a thrown ProblemDetailsError as application/problem+json', async () => {
    const app = appWithRoute(() => {
      throw new ProblemDetailsError({ status: 404, title: 'Not Found', detail: 'no such thing' });
    });
    const res = await request(app).get('/boom');
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.body).toMatchObject({ title: 'Not Found', status: 404, detail: 'no such thing' });
  });

  it('renders an unexpected error as a generic 500 without leaking internals', async () => {
    const app = appWithRoute(() => {
      throw new Error('leaky stack trace detail');
    });
    const res = await request(app).get('/boom');
    expect(res.status).toBe(500);
    expect(res.body.detail).not.toContain('leaky stack trace detail');
  });
});
```

- [ ] **Step 6: Run, verify fail.**

- [ ] **Step 7: Implement `errors.ts`.** `ProblemDetailsError` carries `status`/`title`/`detail`/`type`/`instance`. The Express error-handling middleware (4-arg signature, registered last) checks `instanceof ProblemDetailsError` and renders its fields; otherwise logs the real error via the Task's logger at `error` level (with `err` serialized, not string-concatenated) and responds with a generic `{ type: 'about:blank', title: 'Internal Server Error', status: 500 }` — never the original message/stack in the response body.

- [ ] **Step 8: Run, verify pass.**

- [ ] **Step 9: `logger.ts`** (no test required — thin wrapper). `pino({ level: env.logLevel, redact: { paths: ['req.headers.cookie', 'req.headers.authorization', '*.password', '*.content', '*.systemPrompt', '*.email'], censor: '[redacted]' } })`. The `*.content`/`*.systemPrompt` redactions are the privacy-by-design control from spec section 13 ("keine Gesprächsinhalte in technischen Logs") applied at the logger level so no call site can accidentally leak a message body into a log line, plus `*.email` so member addresses don't end up in logs either. Export both the base logger and an `http pino-http` middleware factory that uses it.

- [ ] **Step 10: `db.ts`** (no test required). Exports a lazily-constructed `PrismaClient` singleton (`let client: PrismaClient | undefined; export function getPrisma(): PrismaClient`) so tests can instantiate their own and the server process constructs one on boot.

- [ ] **Step 11: Health routes — write the failing test**

`apps/api/src/modules/health/routes.test.ts`:
```typescript
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app.js';
import { ManualClock } from '../../lib/clock.js';

function fakePrisma(overrides: Partial<{ $queryRaw: () => Promise<unknown> }> = {}) {
  return { $queryRaw: overrides.$queryRaw ?? (() => Promise.resolve([{ ok: 1 }])) } as any;
}

describe('health routes', () => {
  it('GET /health/live always returns 200', async () => {
    const app = createApp({ env: testEnv(), clock: new ManualClock(new Date()), prisma: fakePrisma() });
    const res = await request(app).get('/health/live');
    expect(res.status).toBe(200);
  });

  it('GET /health/ready returns 200 when the database responds', async () => {
    const app = createApp({ env: testEnv(), clock: new ManualClock(new Date()), prisma: fakePrisma() });
    const res = await request(app).get('/health/ready');
    expect(res.status).toBe(200);
  });

  it('GET /health/ready returns 503 when the database is unreachable', async () => {
    const app = createApp({
      env: testEnv(),
      clock: new ManualClock(new Date()),
      prisma: fakePrisma({ $queryRaw: () => Promise.reject(new Error('connection refused')) }),
    });
    const res = await request(app).get('/health/ready');
    expect(res.status).toBe(503);
  });
});
```
Add a small shared `testEnv()` helper (e.g. `apps/api/src/test/testEnv.ts`) that returns a valid `AppEnv` via `loadEnv` with the same fixture values as Task 2's test, so every later test file can reuse it instead of repeating the object literal.

- [ ] **Step 12: Run, verify fail.**

- [ ] **Step 13: Implement health routes.** `/health/live`: synchronous 200, no dependencies — proves the process is up. `/health/ready`: `await prisma.$queryRaw\`SELECT 1\`` in a try/catch; 200 on success, 503 with a `ProblemDetailsError`-shaped body on failure.

- [ ] **Step 14: Run, verify pass.**

- [ ] **Step 15: `app.ts`** wires: `helmet()` with an explicit CSP (`default-src 'self'`, `connect-src 'self'`, `img-src 'self' data:`, `style-src 'self' 'unsafe-inline'` only if Tailwind's injected runtime styles need it — check whether the built Vite/Tailwind output needs this or can avoid inline styles entirely; prefer tightening it), `cors()` restricted to `env.appUrl` exactly (no wildcard), `express.json({ limit: '256kb' })`, the pino-http middleware, the health routes mounted with no auth, and the error middleware mounted **last**. Exclude the (not-yet-built) SSE route from any `compression()` middleware — there is no `compression()` yet in Plan 1 since nothing benefits from it besides the stream route it would break, so simply don't add it until something needs it.

- [ ] **Step 16: `server.ts`** — process entrypoint. Loads env via `loadEnv(process.env)`, builds a real `PrismaClient` and `SystemClock`, calls `createApp(...)`, `app.listen(env.port)`, and registers `SIGTERM`/`SIGINT` handlers that: stop accepting new connections (`server.close()`), await in-flight requests up to a timeout, `await prisma.$disconnect()`, then `process.exit(0)` — or `process.exit(1)` if the drain times out. No test required for this file (it's the un-mockable composition root); its correctness is exercised indirectly by every Supertest test importing `createApp` instead.

- [ ] **Step 17: Full task verification**

Run: `pnpm --filter @dgta/api test && pnpm --filter @dgta/api typecheck && pnpm --filter @dgta/api lint`
Expected: all green, and scan the actual test runner output for any unhandled-rejection or deprecation warning Vitest prints — not just the pass count.

---

## Task 5: Shared package — Zod DTOs, SSE event protocol, SSE parser

**Files:**
- Create: `packages/shared/src/schemas/errors.ts`, `packages/shared/src/schemas/auth.ts`, `packages/shared/src/schemas/assistant.ts`, `packages/shared/src/schemas/conversation.ts`
- Create: `packages/shared/src/sse/events.ts`, `packages/shared/src/sse/parser.ts`
- Test: `packages/shared/src/sse/parser.test.ts`, `packages/shared/src/sse/events.test.ts`

**Interfaces:**
- Produces:
  - `type SseEvent = { type: 'message.started'; data: { messageId: string } } | { type: 'message.delta'; data: { delta: string } } | { type: 'message.citation'; data: { citation: { title: string; url?: string; snippet?: string } } } | { type: 'message.completed'; data: { messageId: string; content: string } } | { type: 'message.cancelled'; data: { messageId: string } } | { type: 'usage.updated'; data: { inputTokens: number; outputTokens: number } } | { type: 'error'; data: { title: string; detail?: string } }`, plus `SseEventSchema: z.ZodType<SseEvent>` (discriminated union keyed on `type`).
  - `function encodeSseEvent(event: SseEvent): string` — renders one `event: <type>\ndata: <json>\n\n` frame.
  - `class SseStreamParser { push(chunk: string): SseEvent[]; }` — stateful, buffers partial frames across calls, returns zero or more fully-parsed, Zod-validated events per `push`, silently buffering (never throwing) on an incomplete trailing frame. Throws only if a *complete* frame fails schema validation.
- Consumes: nothing new (pure, provider-agnostic).

- [ ] **Step 1: `events.ts` — write the failing test**

`packages/shared/src/sse/events.test.ts`:
```typescript
import { describe, expect, it } from 'vitest';
import { encodeSseEvent, SseEventSchema } from './events.js';

describe('SSE event protocol', () => {
  it('round-trips a message.delta event through encode + schema parse', () => {
    const event = { type: 'message.delta' as const, data: { delta: 'Hallo' } };
    const frame = encodeSseEvent(event);
    expect(frame).toBe('event: message.delta\ndata: {"delta":"Hallo"}\n\n');
    const [, jsonLine] = frame.split('\n');
    const parsed = SseEventSchema.parse({ type: 'message.delta', data: JSON.parse(jsonLine.slice(6)) });
    expect(parsed).toEqual(event);
  });

  it('rejects an event with an unknown type', () => {
    expect(() => SseEventSchema.parse({ type: 'message.bogus', data: {} })).toThrow();
  });
});
```
Add one more `it` per remaining event type (`message.started`, `message.citation`, `message.completed`, `message.cancelled`, `usage.updated`, `error`) asserting `encodeSseEvent` produces the right `event:` line and that a hand-built matching payload parses.

- [ ] **Step 2: Run, verify fail** — `pnpm --filter @dgta/shared test -- events.test.ts`.

- [ ] **Step 3: Implement `events.ts`** using `z.discriminatedUnion('type', [...])` with one `z.object({ type: z.literal('message.started'), data: z.object({ messageId: z.string() }) })` per variant from the Interfaces block above, and `export type SseEvent = z.infer<typeof SseEventSchema>`.

- [ ] **Step 4: Run, verify pass.**

- [ ] **Step 5: `parser.ts` — write the failing test, including the byte-offset-split property test**

`packages/shared/src/sse/parser.test.ts`:
```typescript
import { describe, expect, it } from 'vitest';
import { encodeSseEvent } from './events.js';
import { SseStreamParser } from './parser.js';

describe('SseStreamParser', () => {
  it('parses a single complete frame delivered in one push', () => {
    const parser = new SseStreamParser();
    const events = parser.push(encodeSseEvent({ type: 'message.delta', data: { delta: 'a' } }));
    expect(events).toEqual([{ type: 'message.delta', data: { delta: 'a' } }]);
  });

  it('buffers a frame split across two pushes and emits it once complete', () => {
    const parser = new SseStreamParser();
    const frame = encodeSseEvent({ type: 'message.delta', data: { delta: 'ab' } });
    const mid = Math.floor(frame.length / 2);
    expect(parser.push(frame.slice(0, mid))).toEqual([]);
    expect(parser.push(frame.slice(mid))).toEqual([{ type: 'message.delta', data: { delta: 'ab' } }]);
  });

  it('parses correctly when the frame is split at every possible byte offset', () => {
    const events = [
      { type: 'message.started' as const, data: { messageId: 'm1' } },
      { type: 'message.delta' as const, data: { delta: 'Hallo Welt' } },
      { type: 'message.completed' as const, data: { messageId: 'm1', content: 'Hallo Welt' } },
    ];
    const fullStream = events.map(encodeSseEvent).join('');
    for (let offset = 0; offset <= fullStream.length; offset++) {
      const parser = new SseStreamParser();
      const first = parser.push(fullStream.slice(0, offset));
      const second = parser.push(fullStream.slice(offset));
      expect([...first, ...second]).toEqual(events);
    }
  });

  it('ignores heartbeat comment lines (": ping") without emitting an event', () => {
    const parser = new SseStreamParser();
    expect(parser.push(': ping\n\n')).toEqual([]);
  });

  it('throws on a complete frame whose data fails schema validation', () => {
    const parser = new SseStreamParser();
    expect(() => parser.push('event: message.delta\ndata: {"wrongField":1}\n\n')).toThrow();
  });
});
```

- [ ] **Step 6: Run, verify fail.**

- [ ] **Step 7: Implement `parser.ts`.** Maintain an internal string buffer; on each `push`, append the chunk, then repeatedly search for the frame terminator `\n\n`; for each complete frame found, split into lines, skip lines starting with `:` (comments/heartbeats), collect the `event:`/`data:` line pair, `JSON.parse` the data line's content, validate with `SseEventSchema.parse(...)`, push to the result array, and remove the consumed frame (including its trailing `\n\n`) from the buffer; stop when no more `\n\n` is found in the remaining buffer (leaving any trailing partial frame buffered for the next `push`).

- [ ] **Step 8: Run, verify pass — including the byte-offset property test, which is the one most likely to reveal an off-by-one in the buffering logic.**

- [ ] **Step 9: `schemas/errors.ts`, `schemas/auth.ts`, `schemas/assistant.ts`, `schemas/conversation.ts` — no dedicated tests here (they're exercised by the API route tests in later tasks that import them); define now so later tasks have a single source of truth:**
  - `errors.ts`: `ProblemDetailsSchema = z.object({ type: z.string(), title: z.string(), status: z.number(), detail: z.string().optional(), instance: z.string().optional() })`.
  - `auth.ts`: `RequestMagicLinkSchema = z.object({ email: z.string().email() })`; `MeResponseSchema = z.object({ id: z.string(), email: z.string().email(), role: z.enum(['MEMBER', 'ADMIN']) })`.
  - `assistant.ts`: `AssistantSummarySchema = z.object({ slug: z.string(), name: z.string(), description: z.string(), welcomeMessage: z.string(), conversationStarters: z.array(z.string()) })`.
  - `conversation.ts`: `CreateConversationSchema = z.object({ assistantSlug: z.string(), isTemporary: z.boolean().default(false) })`; `SendMessageSchema = z.object({ content: z.string().min(1).max(8000), idempotencyKey: z.string().uuid(), history: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.string() })).optional() })` (the optional `history` field is what a temporary conversation's client sends back each turn, since the server never stored it — see Task 9).

- [ ] **Step 10: Update `packages/shared/src/index.ts`** to re-export everything from `sse/events.ts`, `sse/parser.ts`, and all four schema files.

- [ ] **Step 11: Wire `@dgta/shared` as a workspace dependency of both apps.** Add `"@dgta/shared": "workspace:*"` to the `dependencies` of both `apps/api/package.json` and `apps/web/package.json` (every later task in both apps imports from it). Run `pnpm install` to link it, then `pnpm --filter @dgta/shared build` once so the `dist` output Task 1's fixed `main`/`types` fields point at actually exists — do this before any later task tries to import `@dgta/shared` from `apps/api` or `apps/web`.

- [ ] **Step 12: Full task verification** — `pnpm --filter @dgta/shared test && pnpm --filter @dgta/shared typecheck && pnpm --filter @dgta/shared lint`, all green.

---

## Task 6: DB-backed sessions, CSRF, magic-link authentication

**Files:**
- Create: `apps/api/src/lib/crypto.ts`, `apps/api/src/lib/csrf.ts`
- Create: `apps/api/src/modules/auth/authStrategy.ts`, `apps/api/src/modules/auth/sessionService.ts`, `apps/api/src/modules/auth/magicLinkStrategy.ts`, `apps/api/src/modules/auth/mailer.ts`, `apps/api/src/modules/auth/routes.ts`
- Create: `apps/api/src/middleware/session.ts`, `apps/api/src/middleware/requireAuth.ts`, `apps/api/src/middleware/requireRole.ts`
- Test: `apps/api/src/lib/csrf.test.ts`, `apps/api/src/modules/auth/sessionService.test.ts`, `apps/api/src/modules/auth/magicLinkStrategy.test.ts`, `apps/api/src/modules/auth/routes.test.ts`

**Interfaces:**
- Produces:
  - `interface AuthStrategy { readonly id: string; }` (narrow marker interface — concrete strategies expose their own methods; there is no single polymorphic "authenticate" call because magic-link is request/verify and OIDC is redirect/callback. The shared surface is the `SessionService` both land on.)
  - `class SessionService { constructor(prisma: PrismaClient, clock: Clock); create(userId: string, meta: { userAgent?: string; ip?: string }): Promise<{ sessionId: string; rawToken: string; csrfSecret: string; expiresAt: Date }>; verify(rawToken: string): Promise<{ userId: string; sessionId: string; csrfSecret: string } | null>; revoke(sessionId: string): Promise<void>; revokeAllForUser(userId: string): Promise<void>; }` — `rawToken` is what goes in the cookie; only `tokenHash = sha256(rawToken)` is ever persisted.
  - `class MagicLinkStrategy { constructor(prisma: PrismaClient, clock: Clock, mailer: Mailer, appUrl: string); requestLink(email: string): Promise<void>; verify(rawToken: string): Promise<{ userId: string } | null>; }` — `requestLink` never reveals whether the email exists (always resolves the same way; logs internally but responds identically either way).
  - `interface Mailer { send(msg: { to: string; subject: string; html: string; text: string }): Promise<void> }`, `class SmtpMailer implements Mailer` (nodemailer-backed), usable against Mailpit in dev.
  - `function issueCsrfToken(csrfSecret: string): string`, `function verifyCsrfToken(csrfSecret: string, submittedToken: string): boolean` — HMAC-based synchronizer token (`HMAC-SHA256(csrfSecret, 'csrf')`, timing-safe compare).
- Consumes: `Clock` (Task 4), Prisma models `User`/`Session`/`MagicLinkToken` (Task 3), `AppEnv` (Task 2).

- [ ] **Step 1: `crypto.ts` helpers — write the failing test**

`apps/api/src/lib/crypto.test.ts`:
```typescript
import { describe, expect, it } from 'vitest';
import { generateOpaqueToken, hashToken } from './crypto.js';

describe('token helpers', () => {
  it('generates a sufficiently long, URL-safe token', () => {
    const token = generateOpaqueToken();
    expect(token.length).toBeGreaterThanOrEqual(32);
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('generates distinct tokens on each call', () => {
    expect(generateOpaqueToken()).not.toBe(generateOpaqueToken());
  });

  it('hashes deterministically for the same input', () => {
    expect(hashToken('same-input')).toBe(hashToken('same-input'));
  });

  it('produces different hashes for different inputs', () => {
    expect(hashToken('a')).not.toBe(hashToken('b'));
  });
});
```
Implement with `crypto.randomBytes(32).toString('base64url')` and `crypto.createHash('sha256').update(input).digest('hex')`. Run → fail → implement → pass.

- [ ] **Step 2: `csrf.ts` — write the failing test**

`apps/api/src/lib/csrf.test.ts`:
```typescript
import { describe, expect, it } from 'vitest';
import { issueCsrfToken, verifyCsrfToken } from './csrf.js';

describe('CSRF synchronizer token', () => {
  it('a token issued for a secret verifies against that same secret', () => {
    const secret = 'session-csrf-secret';
    expect(verifyCsrfToken(secret, issueCsrfToken(secret))).toBe(true);
  });

  it('rejects a token issued for a different secret', () => {
    const token = issueCsrfToken('secret-a');
    expect(verifyCsrfToken('secret-b', token)).toBe(false);
  });

  it('rejects garbage input without throwing', () => {
    expect(verifyCsrfToken('secret', 'not-a-real-token')).toBe(false);
  });
});
```
Implement with `crypto.createHmac('sha256', secret).update('csrf').digest('base64url')` for issuance, and `crypto.timingSafeEqual` (on equal-length buffers; return `false` immediately on length mismatch rather than throwing) for verification. Run → fail → implement → pass.

- [ ] **Step 3: `sessionService.ts` — write the failing test (needs a real Postgres; use the same test-database convention as Task 3's seed test)**

`apps/api/src/modules/auth/sessionService.test.ts`:
```typescript
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { ManualClock } from '../../lib/clock.js';
import { SessionService } from './sessionService.js';

const prisma = new PrismaClient();
let clock: ManualClock;
let sessions: SessionService;
let userId: string;

beforeEach(async () => {
  clock = new ManualClock(new Date('2026-01-01T00:00:00Z'));
  sessions = new SessionService(prisma, clock);
  const user = await prisma.user.create({ data: { email: `u-${crypto.randomUUID()}@test.local`, role: 'MEMBER', status: 'ACTIVE' } });
  userId = user.id;
});

afterEach(async () => {
  await prisma.session.deleteMany({ where: { userId } });
  await prisma.user.delete({ where: { id: userId } });
});

describe('SessionService', () => {
  it('creates a session that verify() resolves back to the same user', async () => {
    const { rawToken } = await sessions.create(userId, {});
    const result = await sessions.verify(rawToken);
    expect(result?.userId).toBe(userId);
  });

  it('rejects an unknown token', async () => {
    expect(await sessions.verify('not-a-real-token')).toBeNull();
  });

  it('rejects a token after its session has expired', async () => {
    const { rawToken } = await sessions.create(userId, {});
    clock.advance(1000 * 60 * 60 * 24 * 31); // 31 days
    expect(await sessions.verify(rawToken)).toBeNull();
  });

  it('rejects a token after revoke()', async () => {
    const { rawToken, sessionId } = await sessions.create(userId, {});
    await sessions.revoke(sessionId);
    expect(await sessions.verify(rawToken)).toBeNull();
  });

  it('revokeAllForUser invalidates every session for that user', async () => {
    const a = await sessions.create(userId, {});
    const b = await sessions.create(userId, {});
    await sessions.revokeAllForUser(userId);
    expect(await sessions.verify(a.rawToken)).toBeNull();
    expect(await sessions.verify(b.rawToken)).toBeNull();
  });
});
```

- [ ] **Step 4: Run, verify fail.**

- [ ] **Step 5: Implement `sessionService.ts`.** Session lifetime: 30 days (document as configurable later; Plan 1 hardcodes a sane constant `SESSION_TTL_MS` with a comment pointing at `AppSettings` as the future home for this, per spec's eventual admin-configurable limits — don't build that admin UI now, just don't make the constant hostile to adding later). `create` generates `rawToken` + `csrfSecret` (both `generateOpaqueToken()`), stores `tokenHash: hashToken(rawToken)`, `expiresAt: clock.now() + TTL`. `verify` looks up by `tokenHash`, checks `revokedAt == null && expiresAt > clock.now()`, and updates `lastSeenAt`.

- [ ] **Step 6: Run, verify pass.**

- [ ] **Step 7: `magicLinkStrategy.ts` — write the failing test**

`apps/api/src/modules/auth/magicLinkStrategy.test.ts`:
```typescript
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { ManualClock } from '../../lib/clock.js';
import { MagicLinkStrategy } from './magicLinkStrategy.js';
import type { Mailer } from './mailer.js';

const prisma = new PrismaClient();
let clock: ManualClock;
let mailer: { send: ReturnType<typeof vi.fn> } & Mailer;
let strategy: MagicLinkStrategy;
let email: string;

beforeEach(async () => {
  clock = new ManualClock(new Date('2026-01-01T00:00:00Z'));
  mailer = { send: vi.fn().mockResolvedValue(undefined) };
  strategy = new MagicLinkStrategy(prisma, clock, mailer, 'http://localhost:5173');
  email = `u-${crypto.randomUUID()}@test.local`;
  await prisma.user.create({ data: { email, role: 'MEMBER', status: 'ACTIVE' } });
});

afterEach(async () => {
  await prisma.magicLinkToken.deleteMany({});
  await prisma.user.deleteMany({ where: { email } });
});

describe('MagicLinkStrategy', () => {
  it('sends an email containing a token link for an allow-listed, active user', async () => {
    await strategy.requestLink(email);
    expect(mailer.send).toHaveBeenCalledTimes(1);
    const [msg] = mailer.send.mock.calls[0];
    expect(msg.to).toBe(email);
    expect(msg.html).toContain('http://localhost:5173/auth/verify?token=');
  });

  it('does not send an email for an unknown address, but resolves without error', async () => {
    await expect(strategy.requestLink('nobody@test.local')).resolves.toBeUndefined();
    expect(mailer.send).not.toHaveBeenCalled();
  });

  it('does not send an email for a PENDING (not yet unlocked) user', async () => {
    const pendingEmail = `pending-${crypto.randomUUID()}@test.local`;
    await prisma.user.create({ data: { email: pendingEmail, role: 'MEMBER', status: 'PENDING' } });
    await strategy.requestLink(pendingEmail);
    expect(mailer.send).not.toHaveBeenCalled();
    await prisma.user.deleteMany({ where: { email: pendingEmail } });
  });

  it('verify() resolves the correct userId for a valid, unexpired, unconsumed token', async () => {
    await strategy.requestLink(email);
    const sentHtml = mailer.send.mock.calls[0][0].html as string;
    const token = new URL(sentHtml.match(/http:\/\/\S+/)![0]).searchParams.get('token')!;
    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    const result = await strategy.verify(token);
    expect(result?.userId).toBe(user.id);
  });

  it('verify() returns null for an already-consumed token', async () => {
    await strategy.requestLink(email);
    const sentHtml = mailer.send.mock.calls[0][0].html as string;
    const token = new URL(sentHtml.match(/http:\/\/\S+/)![0]).searchParams.get('token')!;
    await strategy.verify(token);
    expect(await strategy.verify(token)).toBeNull();
  });

  it('verify() returns null for an expired token', async () => {
    await strategy.requestLink(email);
    const sentHtml = mailer.send.mock.calls[0][0].html as string;
    const token = new URL(sentHtml.match(/http:\/\/\S+/)![0]).searchParams.get('token')!;
    clock.advance(1000 * 60 * 20); // 20 minutes
    expect(await strategy.verify(token)).toBeNull();
  });

  it('verify() returns null for a bogus token', async () => {
    expect(await strategy.verify('not-a-real-token')).toBeNull();
  });
});
```

- [ ] **Step 8: Run, verify fail.**

- [ ] **Step 9: Implement `mailer.ts` (`SmtpMailer` via `nodemailer` — check current `nodemailer` version with `npm view nodemailer version` before adding it as a dependency; it wasn't in this plan's earlier lookup pass) and `magicLinkStrategy.ts`.** Token TTL: 15 minutes (per spec "zeitlich begrenzt"; hardcode as a named constant with the same future-admin-config comment as the session TTL). `requestLink`: look up user by normalized (lowercased, trimmed) email; if not found or `status !== 'ACTIVE'`, return (no email, no error, same timing shape as the found case — don't make the found/not-found paths detectably different in latency if that's easy to avoid, e.g. by always doing one Prisma lookup regardless of outcome rather than short-circuiting before any DB call). If found: generate token, store `tokenHash`, send email with `${appUrl}/auth/verify?token=${rawToken}`. `verify`: look up by `tokenHash`, check `expiresAt > clock.now() && consumedAt == null`, mark `consumedAt = clock.now()` atomically (single `UPDATE ... WHERE id = ? AND consumedAt IS NULL` via `prisma.magicLinkToken.updateMany` checked for `count === 1`, to close the race between two concurrent verifies of the same token), return the `userId`.

- [ ] **Step 10: Run, verify pass.**

- [ ] **Step 11: Rate limit the magic-link request endpoint and wire routes — write the failing test**

`apps/api/src/modules/auth/routes.test.ts`:
```typescript
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app.js';
import { ManualClock } from '../../lib/clock.js';
import { testEnv } from '../../test/testEnv.js';
// (assume a test helper module providing a real PrismaClient pointed at the test DB, created in this step if it doesn't exist: apps/api/src/test/testPrisma.ts)
import { getTestPrisma, resetTestDb } from '../../test/testPrisma.js';

beforeEach(async () => {
  await resetTestDb();
});

describe('POST /api/auth/magic-link', () => {
  it('responds 202 regardless of whether the email exists (no user enumeration)', async () => {
    const app = createApp({ env: testEnv(), clock: new ManualClock(new Date()), prisma: getTestPrisma() });
    const known = await getTestPrisma().user.create({ data: { email: 'known@test.local', role: 'MEMBER', status: 'ACTIVE' } });
    const resKnown = await request(app).post('/api/auth/magic-link').send({ email: 'known@test.local' });
    const resUnknown = await request(app).post('/api/auth/magic-link').send({ email: 'unknown@test.local' });
    expect(resKnown.status).toBe(202);
    expect(resUnknown.status).toBe(202);
    expect(resKnown.body).toEqual(resUnknown.body);
  });

  it('rejects an invalid email with 400', async () => {
    const app = createApp({ env: testEnv(), clock: new ManualClock(new Date()), prisma: getTestPrisma() });
    const res = await request(app).post('/api/auth/magic-link').send({ email: 'not-an-email' });
    expect(res.status).toBe(400);
  });

  it('rate-limits repeated requests for the same email beyond the configured threshold', async () => {
    const app = createApp({ env: testEnv(), clock: new ManualClock(new Date()), prisma: getTestPrisma() });
    const email = 'ratelimited@test.local';
    const responses = await Promise.all(
      Array.from({ length: 10 }, () => request(app).post('/api/auth/magic-link').send({ email })),
    );
    expect(responses.some((r) => r.status === 429)).toBe(true);
  });
});

describe('GET /api/auth/me', () => {
  it('returns 401 when no session cookie is present', async () => {
    const app = createApp({ env: testEnv(), clock: new ManualClock(new Date()), prisma: getTestPrisma() });
    const res = await request(app).get('/api/auth/me');
    expect(res.status).toBe(401);
  });
});

describe('POST /api/auth/logout', () => {
  it('clears the session cookie and revokes the session', async () => {
    // Exercise the full request-link → verify → cookie-based /me → logout → /me-401 cycle.
    // Use Mailpit's HTTP API is NOT needed here since this is an API-level test with an injected Mailer;
    // instead, build the app with a real MagicLinkStrategy wired to a fake Mailer captured in-test,
    // extract the token the same way the magicLinkStrategy tests do, POST /api/auth/verify { token },
    // assert a Set-Cookie header is present, then send that cookie to /api/auth/me (expect 200 with the
    // right email) and finally POST /api/auth/logout followed by /api/auth/me again (expect 401).
  });
});
```
The last test's body is intentionally left as a precise instruction rather than literal code, because it depends on exactly how `createApp` is wired to accept an injected `Mailer` for tests (decide that wiring in Step 12, then come back and fill this test in with real assertions before moving on — do not leave it as a comment in the committed test file).

- [ ] **Step 12: Run, verify fail.**

- [ ] **Step 13: Implement `apps/api/src/modules/auth/routes.ts`, `middleware/session.ts`, `middleware/requireAuth.ts`, `middleware/requireRole.ts`, and wire into `app.ts`.**
  - `POST /api/auth/magic-link`: Zod-validate body with `RequestMagicLinkSchema` (400 on failure). Rate-limit keyed by normalized email **and** by IP, **DB-backed, not `express-rate-limit`'s default in-memory store** — an in-memory limiter is exactly the kind of process-local load-bearing state the Global Constraints forbid, since it silently resets on every restart/deploy and doesn't share state across more than one API instance. Implement with the existing `AuditLog` table rather than adding a new one: on every call to this route (regardless of whether `requestLink` ends up sending an email), write one `AuditLog` row — `action: 'auth.magic_link_requested'`, `targetType: 'email_hash'`, `targetId: hashToken(normalizedEmail)` (reuse Task 6's `hashToken` — never store the raw email as `targetId`), `metadata: { ipHash: hashToken(req.ip) }` — **before** checking the limit, so the attempt itself is always counted even if it's the one that trips the limit. Then, in the same request: count `AuditLog` rows with that `action`+`targetType`+`targetId` and `createdAt` within the configured window (uses the existing `@@index([targetType, targetId])` — efficient) for the email-based check, and count rows with that `action` and `metadata` matching the same `ipHash` (Prisma's JSON `path`/`equals` filter on `metadata`; this one has no supporting index — acceptable at this app's scale of ~2,000 members, revisit only if it becomes a measured bottleneck) for the IP-based check. 5 requests per 15 minutes is a reasonable starting constant for both (same future-admin-config comment pattern), computed via the injected `Clock`. If either count is already at/over the limit, respond 429 and do not call `requestLink`. Otherwise call `magicLinkStrategy.requestLink(email)`, always respond `202 { }` immediately after (don't await a slow mail send inline if that becomes a latency issue — fine to await it for Plan 1's scale).
  - `POST /api/auth/verify` (body: `{ token: string }`, **not** a `GET` — the email link points at an SPA page, not this endpoint directly, specifically so a corporate mail scanner's link-prefetching can't burn the one-time token before the member clicks it): calls `magicLinkStrategy.verify(token)`; on `null`, responds 401 `ProblemDetailsError`; on success, calls `sessionService.create(userId, { userAgent, ip })`, sets the session cookie (`httpOnly: true`, `sameSite: 'lax'`, `secure: env.nodeEnv === 'production'`, `path: '/'`, `maxAge` matching the session TTL) and a **non-httpOnly** CSRF cookie carrying `issueCsrfToken(csrfSecret)` (the client reads this to echo back as an `X-CSRF-Token` header on mutating requests — the secret itself never leaves the httpOnly session cookie's server-side record), and responds 200 with the `MeResponseSchema` body. The magic-link email itself (built in `magicLinkStrategy.ts`) still links to `${appUrl}/auth/verify?token=${rawToken}` — that URL is the **SPA's** verify page (built in Task 13), which reads `token` from the query string and calls this endpoint itself; it is deliberately not auto-submitted on page load (see Task 13) for the same prefetch-safety reason.
  - `middleware/session.ts`: reads the session cookie, calls `sessionService.verify`, attaches `req.user = { id, role }` (fetch role via a `User` lookup or store role redundantly on the session row — simplest: look up the `User` by `userId` each request and also check `status === 'ACTIVE'`, rejecting with cleared cookie if the user was disabled since the session was issued) or leaves `req.user` undefined; always runs (doesn't 401 by itself).
  - `requireAuth.ts`: 401 `ProblemDetailsError` if `req.user` is undefined.
  - `requireRole.ts`: `requireRole('ADMIN')` factory; 403 if `req.user.role` doesn't match.
  - `GET /api/auth/me`: behind `requireAuth`, returns `MeResponseSchema`-shaped JSON.
  - `POST /api/auth/logout`: behind `requireAuth`, calls `sessionService.revoke`, clears both cookies.
  - A CSRF-check middleware applied to all mutating methods (`POST`/`PATCH`/`DELETE`) under `/api` **except** `/api/auth/magic-link` and `/api/auth/verify` (pre-session): compares the `X-CSRF-Token` request header against `verifyCsrfToken(session.csrfSecret, header)`; 403 on mismatch/missing.

- [ ] **Step 14: Run, verify pass — fill in the `logout` test body for real now that the wiring exists, per Step 11's note.**

- [ ] **Step 15: Full task verification** — `pnpm --filter @dgta/api test && pnpm --filter @dgta/api typecheck && pnpm --filter @dgta/api lint`, all green, console output scanned for warnings.

---

## Task 7: OIDC authentication strategy, tested against a local mock IdP

**Files:**
- Create: `apps/api/src/modules/auth/oidcStrategy.ts`
- Create: `apps/api/src/test/mockOidcProvider.ts` (test-only in-process IdP using `oidc-provider`)
- Test: `apps/api/src/modules/auth/oidcStrategy.test.ts`

**Interfaces:**
- Produces: `class OidcStrategy { constructor(prisma: PrismaClient, clock: Clock, config: { issuer: string; clientId: string; clientSecret: string; redirectUri: string }); init(): Promise<void>; buildAuthorizationUrl(): Promise<{ url: string; state: string; nonce: string; codeVerifier: string }>; handleCallback(params: { code: string; state: string; expectedState: string; nonce: string; codeVerifier: string }): Promise<{ userId: string }>; }`. `init()` performs OIDC discovery (`/.well-known/openid-configuration`) once at startup; `buildAuthorizationUrl` generates PKCE (`code_verifier`/`code_challenge`, S256), `state`, and `nonce`; `handleCallback` exchanges the code, validates `iss`/`aud`/`nonce`/`exp`, upserts a `Membership` row keyed on `(provider, externalId)` mapped to a `User` (creating the `User` + `Membership` on first login for a never-seen `sub`, with `status: 'ACTIVE'` since OIDC implies the identity provider already vouches for them — document this as a deliberate, reversible choice distinct from magic-link's admin-allow-list model), and returns the local `userId`.
- Consumes: `openid-client` 6.9.1's current API — **read its current docs before writing this task**, since the library moved to a function-based (non-class) API in recent majors and this plan's method names above describe behavior, not `openid-client` call names to copy verbatim.

- [ ] **Step 1: Confirm `openid-client` v6's actual API shape**

Check the library's README/docs for: the discovery function name and signature, how PKCE values are generated (it likely provides a helper rather than requiring hand-rolled `crypto`), the authorization-code-grant exchange function, and how ID-token claims (`iss`, `aud`, `nonce`, `exp`) are validated (the library likely validates these itself as part of the grant call — confirm rather than re-implementing validation it already does).

- [ ] **Step 2: Stand up the mock IdP test fixture**

`apps/api/src/test/mockOidcProvider.ts`: using `oidc-provider` 9.16.1, configure a minimal in-process provider (one static test client with `client_id`/`client_secret`/`redirect_uris` matching what the test will use, `authorization_code` + `refresh_token` grant types, `pkce` required) and one static test "end user" whose claims (`sub`, `email`) the provider will issue in the ID token. Export a `startMockOidcProvider(): Promise<{ issuerUrl: string; clientId: string; clientSecret: string; stop(): Promise<void> }>` that boots it on an ephemeral `http.Server` port and a matching `loginAsTestUser(issuerUrl, authorizationUrl): Promise<string>` helper that drives the mock IdP's own (non-interactive, test-configured) login/consent skip so the test can complete a full authorization-code round trip without a real browser — check `oidc-provider`'s docs for how to configure a non-interactive test login (e.g., a custom `interactions` policy that auto-approves, or a seeded session) rather than guessing.

- [ ] **Step 3: Write the failing test**

`apps/api/src/modules/auth/oidcStrategy.test.ts`:
```typescript
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { ManualClock } from '../../lib/clock.js';
import { OidcStrategy } from './oidcStrategy.js';
import { startMockOidcProvider, loginAsTestUser } from '../../test/mockOidcProvider.js';

const prisma = new PrismaClient();
let mockIdp: Awaited<ReturnType<typeof startMockOidcProvider>>;
let strategy: OidcStrategy;

beforeAll(async () => {
  mockIdp = await startMockOidcProvider();
  strategy = new OidcStrategy(prisma, new ManualClock(new Date('2026-01-01T00:00:00Z')), {
    issuer: mockIdp.issuerUrl,
    clientId: mockIdp.clientId,
    clientSecret: mockIdp.clientSecret,
    redirectUri: 'http://localhost:3000/api/auth/oidc/callback',
  });
  await strategy.init();
});

afterAll(async () => {
  await mockIdp.stop();
  await prisma.$disconnect();
});

describe('OidcStrategy', () => {
  it('completes a full authorization-code + PKCE round trip and creates a local user', async () => {
    const { url, state, nonce, codeVerifier } = await strategy.buildAuthorizationUrl();
    const { code, returnedState } = await loginAsTestUser(mockIdp.issuerUrl, url);
    expect(returnedState).toBe(state);
    const { userId } = await strategy.handleCallback({ code, state: returnedState, expectedState: state, nonce, codeVerifier });
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(user.status).toBe('ACTIVE');
    const membership = await prisma.membership.findUniqueOrThrow({ where: { userId } });
    expect(membership.provider).toContain('oidc');
  });

  it('logging in twice with the same external identity reuses the same local user', async () => {
    const first = await strategy.buildAuthorizationUrl();
    const { code: code1 } = await loginAsTestUser(mockIdp.issuerUrl, first.url);
    const { userId: userId1 } = await strategy.handleCallback({ code: code1, state: first.state, expectedState: first.state, nonce: first.nonce, codeVerifier: first.codeVerifier });

    const second = await strategy.buildAuthorizationUrl();
    const { code: code2 } = await loginAsTestUser(mockIdp.issuerUrl, second.url);
    const { userId: userId2 } = await strategy.handleCallback({ code: code2, state: second.state, expectedState: second.state, nonce: second.nonce, codeVerifier: second.codeVerifier });

    expect(userId2).toBe(userId1);
  });

  it('rejects a callback whose state does not match the one issued for this flow', async () => {
    const { url, nonce, codeVerifier } = await strategy.buildAuthorizationUrl();
    const { code } = await loginAsTestUser(mockIdp.issuerUrl, url);
    await expect(
      strategy.handleCallback({ code, state: 'tampered-state', expectedState: 'original-state', nonce, codeVerifier }),
    ).rejects.toThrow();
  });
});
```

- [ ] **Step 4: Run, verify fail.**

- [ ] **Step 5: Implement `oidcStrategy.ts`** using whatever `openid-client` v6 actually exposes per Step 1's findings, plus the `Membership` upsert logic described in the Interfaces block.

- [ ] **Step 6: Run, verify pass.**

- [ ] **Step 7: Wire `GET /api/auth/oidc/login` and `GET /api/auth/oidc/callback` routes, only registered when `env.authMode === 'oidc'`** (when `authMode === 'magic-link'`, these routes 404 rather than existing-but-erroring — don't surface a dead-end UI button for a mode that isn't configured). `login`: stores `state`/`nonce`/`codeVerifier` in a short-lived, httpOnly, `sameSite: 'lax'` cookie (not the DB — this is pre-session, single-use, and expires in minutes) and redirects to the built authorization URL. `callback`: reads that cookie, calls `handleCallback`, then does the same `sessionService.create` + cookie-setting as the magic-link verify route.

- [ ] **Step 8: Add a route-level test** (`apps/api/src/modules/auth/routes.test.ts`, extend) asserting `GET /api/auth/oidc/login` returns 404 when `env.authMode === 'magic-link'` (the default), proving Plan 1's default config doesn't expose a non-functional login path.

- [ ] **Step 9: Full task verification** — `pnpm --filter @dgta/api test && pnpm --filter @dgta/api typecheck && pnpm --filter @dgta/api lint`, all green.

---

## Task 8: Assistants module (read-only in Plan 1 — admin CRUD is Plan 2)

**Files:**
- Create: `apps/api/src/modules/assistants/service.ts`, `apps/api/src/modules/assistants/routes.ts`
- Test: `apps/api/src/modules/assistants/routes.test.ts`

**Interfaces:**
- Produces: `async function getPublishedAssistantBySlug(prisma: PrismaClient, slug: string): Promise<{ assistant: Assistant; version: AssistantVersion } | null>`. `GET /api/assistants` (list, published only, `AssistantSummarySchema[]`), `GET /api/assistants/:slug` (single, 404 if unpublished/missing).
- Consumes: `Assistant`/`AssistantVersion` (Task 3), `AssistantSummarySchema` (Task 5), `requireAuth` (Task 6 — these endpoints require a logged-in member; the spec doesn't ask for a public marketing page in Plan 1 scope).

- [ ] **Step 1: Write the failing test**

```typescript
// apps/api/src/modules/assistants/routes.test.ts
describe('GET /api/assistants', () => {
  it('returns the seeded assistant for an authenticated member', async () => { /* log in via test helper from Task 6, then GET, expect 200 + one item with slug "dgta-assistant" */ });
  it('returns 401 when not authenticated', async () => { /* ... */ });
});

describe('GET /api/assistants/:slug', () => {
  it('returns the full assistant detail including welcomeMessage and conversationStarters', async () => { /* ... */ });
  it('returns 404 for an unknown slug', async () => { /* ... */ });
  it('returns 404 for an assistant with no published version', async () => {
    // create an Assistant with only a DRAFT AssistantVersion and no currentPublishedVersionId, assert 404
  });
});
```
Write these with full Supertest bodies following the exact pattern established in Task 6's `routes.test.ts` (reuse `testEnv()`, `getTestPrisma()`/`resetTestDb()`, and whatever login-helper function Task 6 ended up building for the logout test — extract it into `apps/api/src/test/authTestHelpers.ts` in this task if Task 6 left it inline, since this is the second place it's needed).

- [ ] **Step 2: Run, verify fail.**

- [ ] **Step 3: Implement.** `getPublishedAssistantBySlug` returns `null` when `assistant.currentPublishedVersionId` is null. Routes map that to 404 via `ProblemDetailsError`.

- [ ] **Step 4: Run, verify pass.**

- [ ] **Step 5: Full task verification.**

---

## Task 9: Conversations module, with IDOR tests

**Files:**
- Create: `apps/api/src/modules/conversations/service.ts`, `apps/api/src/modules/conversations/routes.ts`
- Test: `apps/api/src/modules/conversations/routes.test.ts`

**Interfaces:**
- Produces:
  - `async function createConversation(prisma: PrismaClient, params: { userId: string; assistantSlug: string; isTemporary: boolean }): Promise<Conversation>` — resolves the assistant's current published version, throws `ProblemDetailsError(404)` if none.
  - `async function listConversationsForUser(prisma: PrismaClient, userId: string, cursor?: string, limit?: number): Promise<{ items: Conversation[]; nextCursor: string | null }>` — cursor-based pagination ordered by `createdAt desc, id desc`.
  - `async function getConversationForUser(prisma: PrismaClient, userId: string, conversationId: string): Promise<Conversation | null>` — returns `null` (not throws) when the conversation exists but belongs to a different user, so routes can render a uniform 404 instead of leaking existence via a 403.
  - `async function renameConversation(...)`, `async function softDeleteConversation(...)` (`status: 'DELETED'`, `deletedAt: clock.now()` — never a hard delete here; hard-delete/purge is Plan 3's retention job).
  - Routes: `GET /api/conversations`, `POST /api/conversations`, `GET /api/conversations/:id`, `PATCH /api/conversations/:id` (title only), `DELETE /api/conversations/:id` — every one of the last three calls `getConversationForUser` first and 404s if it returns `null`, **before** doing anything else, so there is exactly one code path that can leak a conversation's existence, and it's been tested.
- Consumes: `Conversation`/`Message` (Task 3), `CreateConversationSchema` (Task 5), `getPublishedAssistantBySlug` (Task 8), `requireAuth` (Task 6).

- [ ] **Step 1: Write the failing test, including the IDOR case**

```typescript
// apps/api/src/modules/conversations/routes.test.ts
describe('conversation ownership', () => {
  it('a member cannot GET another member\'s conversation (404, not 403, to avoid existence leakage)', async () => {
    // log in as user A, create a conversation, capture its id
    // log in as user B (separate session/cookie jar), GET /api/conversations/:idFromA
    // expect 404
  });

  it('a member cannot PATCH another member\'s conversation title', async () => { /* same shape, PATCH, expect 404, then re-fetch as A and confirm title unchanged */ });

  it('a member cannot DELETE another member\'s conversation', async () => { /* same shape, DELETE, expect 404, then re-fetch as A and confirm status still ACTIVE */ });
});

describe('POST /api/conversations', () => {
  it('creates a conversation pinned to the assistant\'s currently published version', async () => { /* ... */ });
  it('returns 404 for an unknown assistantSlug', async () => { /* ... */ });
});

describe('GET /api/conversations', () => {
  it('paginates with a cursor and does not return another user\'s conversations', async () => { /* create 3 for user A, 2 for user B; GET as A with limit=2; assert 2 items + nextCursor; follow cursor; assert remaining 1 + null nextCursor; assert none belong to B */ });
});

describe('DELETE /api/conversations/:id', () => {
  it('soft-deletes: the conversation no longer appears in listConversationsForUser but the row still exists', async () => { /* ... */ });
});
```

- [ ] **Step 2: Run, verify fail.**

- [ ] **Step 3: Implement.** Cursor encoding: base64url of `${createdAt.toISOString()}_${id}`; decode and use as a compound `(createdAt, id)` keyset-pagination `WHERE` clause (strictly-less-than comparison on the tuple) rather than Prisma's `skip`, which doesn't scale and can skip/duplicate rows under concurrent inserts.

- [ ] **Step 4: Run, verify pass.**

- [ ] **Step 5: Full task verification.**

---

## Task 10: AI provider interface — Mock and OpenAI implementations

**Files:**
- Create: `apps/api/src/modules/ai/aiProvider.ts`, `apps/api/src/modules/ai/mockAiProvider.ts`, `apps/api/src/modules/ai/openAiProvider.ts`
- Test: `apps/api/src/modules/ai/mockAiProvider.test.ts`, `apps/api/src/modules/ai/openAiProvider.test.ts`

**Interfaces:**
- Produces:
```typescript
export type AIStreamEvent =
  | { type: 'started' }
  | { type: 'delta'; text: string }
  | { type: 'citation'; citation: { title: string; url?: string; snippet?: string } }
  | { type: 'completed'; content: string; usage: { inputTokens: number; cachedInputTokens: number; outputTokens: number }; providerRequestId?: string }
  | { type: 'error'; code: 'rate_limited' | 'timeout' | 'provider_error'; message: string };

export interface AIRequest {
  systemPrompt: string;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  model: string;
  modelParameters: Record<string, unknown>;
  maxOutputTokens: number;
  knowledgeVectorStoreId?: string;
}

export interface AIProvider {
  streamResponse(request: AIRequest, signal?: AbortSignal): AsyncIterable<AIStreamEvent>;
}
```
`class MockAIProvider implements AIProvider` — deterministic, configurable canned response (default: echoes a fixed German sentence word-by-word as separate `delta` events with a tiny artificial delay so streaming is visibly incremental in the UI; supports an injectable script of events for tests that need `error`/`citation` cases). `class OpenAIProvider implements AIProvider` — wraps the `openai` SDK's Responses API streaming, translating OpenAI's stream event types into `AIStreamEvent`.
- Consumes: nothing upstream; this is the floor of the `ai` module. Later tasks (budget service, streaming route) consume `AIProvider`/`AIStreamEvent`/`AIRequest`.

- [ ] **Step 1: `aiProvider.ts`** — just the types/interface above, no logic, no test needed (pure types).

- [ ] **Step 2: `mockAiProvider.ts` — write the failing test**

```typescript
// apps/api/src/modules/ai/mockAiProvider.test.ts
describe('MockAIProvider', () => {
  it('emits started, then one or more delta events, then completed with the full concatenated content', async () => {
    const provider = new MockAIProvider();
    const events: AIStreamEvent[] = [];
    for await (const event of provider.streamResponse({ systemPrompt: 'x', messages: [{ role: 'user', content: 'hi' }], model: 'mock-default', modelParameters: {}, maxOutputTokens: 100 })) {
      events.push(event);
    }
    expect(events[0]).toEqual({ type: 'started' });
    expect(events.at(-1)?.type).toBe('completed');
    const deltas = events.filter((e) => e.type === 'delta').map((e) => (e as any).text).join('');
    expect((events.at(-1) as any).content).toBe(deltas);
  });

  it('stops emitting further events once the AbortSignal fires', async () => {
    const provider = new MockAIProvider();
    const controller = new AbortController();
    const events: AIStreamEvent[] = [];
    const iterator = provider.streamResponse({ systemPrompt: 'x', messages: [{ role: 'user', content: 'hi' }], model: 'mock-default', modelParameters: {}, maxOutputTokens: 100 }, controller.signal)[Symbol.asyncIterator]();
    events.push((await iterator.next()).value); // 'started'
    controller.abort();
    const next = await iterator.next();
    expect(next.done).toBe(true); // the generator returns rather than yielding further deltas/completed
  });

  it('supports an injected canned event script for testing error handling downstream', async () => {
    const provider = new MockAIProvider({ script: [{ type: 'started' }, { type: 'error', code: 'rate_limited', message: 'slow down' }] });
    const events: AIStreamEvent[] = [];
    for await (const event of provider.streamResponse({ systemPrompt: 'x', messages: [], model: 'mock-default', modelParameters: {}, maxOutputTokens: 100 })) {
      events.push(event);
    }
    expect(events.at(-1)).toEqual({ type: 'error', code: 'rate_limited', message: 'slow down' });
  });
});
```

- [ ] **Step 3: Run, verify fail.**

- [ ] **Step 4: Implement `MockAIProvider`** as an `async *streamResponse(...)` generator; check `signal?.aborted` before each yield and `return` immediately if set (also register an `'abort'` listener so a signal that fires *during* an in-progress `await` delay is caught promptly, not just checked between yields).

- [ ] **Step 5: Run, verify pass.**

- [ ] **Step 6: `openAiProvider.ts` — read the current OpenAI docs first, then write the failing test**

Before writing any code: check the current OpenAI platform docs for (a) the Responses API's streaming event type names and shapes (`response.output_text.delta`, `response.completed`, etc. — confirm exact current names, they're easy to get subtly wrong), (b) whether/how `store: false` interacts with reasoning models and `include: ["reasoning.encrypted_content"]`, and (c) the `file_search` tool's citation annotation shape (needed so `AIStreamEvent`'s `citation` case maps correctly — even though knowledge-base wiring itself is Plan 2, don't bake in a wrong assumption about the shape now that Plan 2 has to undo).

```typescript
// apps/api/src/modules/ai/openAiProvider.test.ts
// Use undici's MockAgent (or OpenAI SDK's own documented fetch-injection point — check which the
// SDK version in use actually supports) to intercept the HTTP call; never a real network request.
describe('OpenAIProvider', () => {
  it('translates a streamed OpenAI Responses API event sequence into AIStreamEvent values', async () => { /* stub a realistic multi-chunk SSE response body matching the real event names found above; assert the mapped started/delta.../completed sequence, including usage token counts */ });
  it('maps a 429 response to an error event with code "rate_limited"', async () => { /* ... */ });
  it('maps a request that exceeds the configured timeout to an error event with code "timeout"', async () => { /* use a ManualClock-independent real short timeout constant for this one test, since it is testing a real async race against an AbortController, not business-logic time math */ });
  it('passes store: false on every request', async () => { /* assert on the captured outbound request body */ });
  it('aborts the underlying HTTP request when the passed-in AbortSignal fires', async () => { /* assert the mock HTTP interceptor observed the request being aborted */ });
});
```

- [ ] **Step 7: Run, verify fail.**

- [ ] **Step 8: Implement `OpenAIProvider`** per the confirmed-current API shape from Step 6. Retries: on a `rate_limited`/transient network error **before any `delta` has been yielded yet**, retry up to 2 times with exponential backoff (e.g. 500ms/1500ms, jittered); once a single `delta` has been emitted, never retry — surface the error instead (per spec: "Verwende begrenzte Retries ... ausschließlich vor Beginn einer sichtbaren Antwort").

- [ ] **Step 9: Run, verify pass.**

- [ ] **Step 10: Full task verification** — `pnpm --filter @dgta/api test && pnpm --filter @dgta/api typecheck && pnpm --filter @dgta/api lint`.

---

## Task 11: Budget reservations and rate limiting

**Files:**
- Create: `apps/api/src/modules/usage/budgetService.ts`, `apps/api/src/modules/usage/rateLimitService.ts`
- Test: `apps/api/src/modules/usage/budgetService.test.ts`, `apps/api/src/modules/usage/rateLimitService.test.ts`

**Interfaces:**
- Produces:
  - `async function reserveBudget(prisma: PrismaClient, clock: Clock, params: { userId: string; conversationId: string; idempotencyKey: string; assistantVersionId: string; provider: string; model: string; estimatedMaxCostMicros: bigint; maxConcurrentGenerationsPerMember: number }): Promise<{ generationId: string } | { rejected: true; reason: 'member_budget_exceeded' | 'global_budget_exceeded' | 'concurrent_generation' | 'member_concurrency_limit' }>` — single Prisma `$transaction`: locks the relevant `UsageBudget` row(s) (`SELECT ... FOR UPDATE` via `$queryRaw`, since Prisma's high-level API can't express row locking), sums `OPEN` `UsageReservation.reservedAmountMicros` plus the current month's `UsageRecord.costMicros` for both `GLOBAL` and the member's own scope, rejects if adding `estimatedMaxCostMicros` would exceed either limit. **Also**, still inside the same transaction (which is already serialized per-user by the member `UsageBudget` row lock acquired above — real concurrent calls for the same user queue on that lock, so this count is race-free without a separate lock), counts the member's own `Generation` rows with `status IN ('RESERVED', 'RUNNING')` and rejects with `{ rejected: true, reason: 'member_concurrency_limit' }` if that count is already `>= maxConcurrentGenerationsPerMember` (spec default: 1 — this is the "1 gleichzeitige Generierung pro Mitglied" limit, which is per-*member* across all of that member's conversations, distinct from the per-*conversation* guard below). Otherwise inserts a `Generation` (`status: RESERVED`) and a matching `UsageReservation` (`status: OPEN`) in the same transaction. Returns `{ rejected: true, reason: 'concurrent_generation' }` when the insert hits the partial-unique-index violation from Task 3 (catch the specific Postgres unique-violation error code `23505` on that constraint name and translate it, rather than treating it as a generic failure) — this is the narrower, always-on "one active generation per *conversation*" guard, which exists even when `maxConcurrentGenerationsPerMember` is configured above 1.
  - `async function settleGeneration(prisma: PrismaClient, clock: Clock, params: { generationId: string; status: 'COMPLETED' | 'CANCELLED' | 'FAILED'; actualInputTokens?: number; actualCachedInputTokens?: number; actualOutputTokens?: number; providerRequestId?: string }): Promise<void>` — single transaction: looks up current `ModelPrice` row valid for `(provider, model)` at `clock.now()`, computes the real cost from actual tokens (treat missing/unknown actual usage — e.g. the provider connection died before a usage event arrived — as costing the full `reservedAmountMicros`, per spec: "Behandle ... unbekannte Provider-Verbräuche konservativ"), updates the `Generation` row, creates a `UsageRecord` (skipped for `CANCELLED`/`FAILED` with zero actual usage — still create one if there's a conservative nonzero estimate being charged), and marks the `UsageReservation` `RELEASED`.
  - `async function checkRateLimit(prisma: PrismaClient, clock: Clock, params: { userId: string; perMinuteLimit: number; perDayLimit: number; perMonthLimit: number }): Promise<{ allowed: true } | { allowed: false; retryAfterSeconds?: number }>` — counts the user's `Generation` rows with `createdAt` in the last minute/day/month (UTC calendar day/month boundaries, computed from `clock.now()`), rejecting on whichever window is first exceeded.
- Consumes: `UsageBudget`/`UsageReservation`/`UsageRecord`/`Generation`/`ModelPrice` (Task 3), `Clock` (Task 4).

- [ ] **Step 1: Write the failing test for `reserveBudget`, including the concurrency case**

```typescript
// apps/api/src/modules/usage/budgetService.test.ts
describe('reserveBudget', () => {
  it('reserves successfully when both global and member budgets have headroom', async () => { /* seed a GLOBAL UsageBudget and a MEMBER UsageBudget with ample headroom; call reserveBudget; assert generationId returned and a Generation+UsageReservation row exist with status RESERVED/OPEN */ });

  it('rejects when the reservation would exceed the member budget', async () => { /* set the MEMBER budget's monthlyLimitMicros low; assert { rejected: true, reason: "member_budget_exceeded" } and that no Generation row was created */ });

  it('rejects when the reservation would exceed the global budget even if the member budget has headroom', async () => { /* ... */ });

  it('accounts for existing OPEN reservations from other in-flight generations, not just settled UsageRecord costs', async () => { /* create one OPEN UsageReservation consuming most of the budget directly via prisma, then call reserveBudget for a second generation that would push it over; assert rejection */ });

  it('two concurrent reservations for the same conversation: exactly one succeeds, the other gets reason "concurrent_generation"', async () => {
    // Promise.all two reserveBudget calls with the same conversationId but different idempotencyKey/generationId-to-be.
    // Assert one result has a generationId and the other is { rejected: true, reason: 'concurrent_generation' }.
  });

  it('a previously CANCELLED generation in the same conversation does not block a new reservation', async () => { /* seed a Generation with status CANCELLED for the conversation; assert a fresh reserveBudget call for that same conversation succeeds (proves the partial index's WHERE clause is scoped correctly to RESERVED/RUNNING only) */ });

  it('rejects with reason "member_concurrency_limit" when the member already has maxConcurrentGenerationsPerMember open generations in a DIFFERENT conversation', async () => {
    // Create two conversations for the same user. Call reserveBudget for conversation A with
    // maxConcurrentGenerationsPerMember: 1 — succeeds. Call reserveBudget again for conversation B
    // (different conversationId, so the per-conversation partial index does not fire) with the same
    // maxConcurrentGenerationsPerMember: 1 — assert { rejected: true, reason: 'member_concurrency_limit' }.
    // This is the case the per-conversation unique index alone cannot catch.
  });

  it('two concurrent reservations for the SAME member in two DIFFERENT conversations: exactly one succeeds when maxConcurrentGenerationsPerMember is 1', async () => {
    // Promise.all two reserveBudget calls for the same userId but different conversationId/idempotencyKey,
    // both with maxConcurrentGenerationsPerMember: 1. Assert exactly one succeeds and the other gets
    // reason 'member_concurrency_limit' — this is the real concurrency test for the new check; the single-
    // conversation concurrency test above only proves the unrelated partial-index guard.
  });
});
```

- [ ] **Step 2: Run, verify fail.**

- [ ] **Step 3: Implement `reserveBudget`.** Use `prisma.$transaction(async (tx) => { ... })`; within it, as the very first statement, `await tx.$queryRaw\`SELECT * FROM "UsageBudget" WHERE scope = 'GLOBAL' FOR UPDATE\``. Because every single reservation attempt in the whole system takes this same row lock first, this one `FOR UPDATE` fully serializes *all* `reserveBudget` calls — not just ones for the same member — which is what makes both the member-budget sum and the member-concurrency count below race-free without any additional per-user lock (reservation transactions are brief, so serializing all of them through one row is an acceptable, much simpler trade-off than per-user locking at this scale — ~2,000 members with occasional messages, not a high-throughput system). Then separately look up the member-scoped `UsageBudget` row if one exists (no `FOR UPDATE` needed on it — the global lock already serializes everything) — an absent member-level row means "no override, the global limit is the only check" (the simpler, equally-correct reading of "member budget" for Plan 1; document this choice). Sum via `tx.usageReservation.aggregate` and `tx.usageRecord.aggregate` scoped by period/user, and count open `Generation` rows via `tx.generation.count` for the member-concurrency check.

- [ ] **Step 4: Run, verify pass — this test file is the one most likely to reveal a transaction-isolation bug; if the concurrency test flakes, do not loosen the assertion — fix the locking.**

- [ ] **Step 5: Write the failing test for `settleGeneration`**

```typescript
// same file, new describe block
describe('settleGeneration', () => {
  it('computes actual cost from the current ModelPrice row and marks the reservation RELEASED', async () => { /* seed a ModelPrice; reserveBudget first; settleGeneration with actual token counts; assert Generation.status COMPLETED, estimatedCostMicros matches the hand-computed expectation, UsageReservation.status RELEASED */ });
  it('charges the full reserved amount when actual usage is missing (conservative handling of an unknown provider outcome)', async () => { /* settleGeneration with status FAILED and no actual token fields; assert the resulting UsageRecord.costMicros equals the original reservedAmountMicros */ });
  it('uses the ModelPrice row valid at the time of settlement, not an expired one', async () => { /* seed two ModelPrice rows for the same provider/model with different validFrom/validTo and prices; settle at a clock time inside the second row's validity window; assert the second row's prices were used */ });
});
```

- [ ] **Step 6: Run, verify fail.**

- [ ] **Step 7: Implement `settleGeneration`.**

- [ ] **Step 8: Run, verify pass.**

- [ ] **Step 9: Write the failing test for `checkRateLimit`**

```typescript
// apps/api/src/modules/usage/rateLimitService.test.ts
describe('checkRateLimit', () => {
  it('allows the first request within all windows', async () => { /* ... */ });
  it('rejects the 6th request within the same minute when perMinuteLimit is 5', async () => { /* seed 5 Generation rows with createdAt within the last minute via a ManualClock; call checkRateLimit; expect allowed:false */ });
  it('does not count a Generation from yesterday against today\'s per-day limit', async () => { /* ... */ });
  it('resets correctly across a UTC month boundary', async () => { /* seed Generations in the prior month; clock set just after midnight UTC on the 1st; expect the new month's count to be unaffected by the prior month's rows */ });
});
```

- [ ] **Step 10: Run, verify fail.**

- [ ] **Step 11: Implement `checkRateLimit`.**

- [ ] **Step 12: Run, verify pass.**

- [ ] **Step 13: Full task verification.**

---

## Task 12: Streaming endpoint — SSE, cancel, idempotency, temporary chat

**Files:**
- Modify: `apps/api/src/modules/conversations/routes.ts` (add the two new routes)
- Create: `apps/api/src/modules/conversations/streamService.ts`
- Test: `apps/api/src/modules/conversations/stream.test.ts`

**Interfaces:**
- Produces: `POST /api/conversations/:id/messages/stream` (body validated by `SendMessageSchema`), `POST /api/conversations/:id/cancel`.
- Consumes: `encodeSseEvent`/`SseEventSchema` (Task 5), `AIProvider`/`AIStreamEvent` (Task 10), `reserveBudget`/`settleGeneration`/`checkRateLimit` (Task 11), `getConversationForUser` (Task 9), `requireAuth` (Task 6).

- [ ] **Step 1: Write the failing test for the happy path and idempotency**

```typescript
// apps/api/src/modules/conversations/stream.test.ts
// Use a raw http request (e.g. Node's `http.request` or `undici.request`) rather than Supertest for
// the streaming assertions, since Supertest buffers the whole response and doesn't let you observe
// incremental chunks or abort mid-stream — both of which these tests need.

describe('POST /api/conversations/:id/messages/stream', () => {
  it('streams message.started, one or more message.delta, usage.updated, then message.completed, and persists a COMPLETED assistant Message', async () => {
    // log in, create a conversation (isTemporary: false), POST the stream endpoint with a real HTTP
    // client against the running test server (spin one up with `app.listen(0)` for this test file),
    // parse the response body through SseStreamParser as chunks arrive, collect events, assert the
    // sequence and that a corresponding Message row with role ASSISTANT and status COMPLETED now exists.
  });

  it('replaying the same idempotencyKey for the same conversation returns the original completed message without calling the AI provider again', async () => {
    // first call as above; second call with the same conversationId + idempotencyKey; assert the
    // second response's message.completed content matches the first, and that the injected
    // MockAIProvider's call count is still 1 (inject a spy-wrapped provider for this test).
  });

  it('rejects a second concurrent stream request on the same conversation with 409', async () => {
    // start one stream request but don't await its completion; immediately fire a second request
    // for the same conversation with a different idempotencyKey; assert the second gets HTTP 409
    // mapped from reserveBudget's "concurrent_generation" rejection.
  });

  it('rejects with 429 when the member rate limit is exceeded', async () => { /* seed enough prior Generations, assert 429 */ });

  it('rejects with 402-equivalent problem-details when the budget is exceeded', async () => {
    // Use 402 Payment Required — confirm this is a reasonable, intentional choice and document it in
    // the OpenAPI doc (Plan 3) rather than reusing 429/403 for a semantically different condition.
  });

  it('a temporary conversation (isTemporary: true) never writes a Message row, uses the client-sent history, and still creates a content-free Generation row', async () => {
    // create a conversation with isTemporary: true; POST the stream endpoint with a `history` array
    // in the body instead of relying on prior persisted Messages; after completion, assert
    // prisma.message.count({ where: { conversationId } }) === 0, while a Generation row does exist.
  });
});

describe('POST /api/conversations/:id/cancel', () => {
  it('aborting an in-flight generation stops the stream with a message.cancelled event, stores the partial content with status CANCELLED, and releases the reservation', async () => {
    // start a stream request against a MockAIProvider configured with an artificial per-delta delay
    // so there's time to cancel mid-stream; call the cancel endpoint; assert the original stream's
    // SSE output ends in message.cancelled, the Message row (non-temporary case) has status CANCELLED
    // with the partial content, and the UsageReservation is RELEASED.
  });
});

describe('disconnect handling', () => {
  it('when the client aborts the HTTP request mid-stream, the provider request is also aborted and the generation is settled as CANCELLED', async () => {
    // issue the stream request, then destroy the socket/abort the client request after receiving the
    // first delta; assert (by polling the DB briefly) that the Generation ends up CANCELLED, not left
    // RESERVED/RUNNING forever, and that the server-side MockAIProvider call observed signal.aborted.
  });
});
```

- [ ] **Step 2: Run, verify fail.**

- [ ] **Step 3: Implement `streamService.ts` and the routes.** Key mechanics, in order, inside the route handler:
  1. Zod-validate body; `getConversationForUser` (404 if not owned).
  2. Check for an existing `Generation` with the same `(conversationId, idempotencyKey)` first (outside any reservation attempt) — if found and `status === 'COMPLETED'`, stream back the stored result immediately without touching the AI provider at all (replay path); if found with any other status, treat as "already in flight" and respond the same as the concurrency-rejection path below.
  3. `checkRateLimit`; 429 on failure.
  4. `reserveBudget` with a conservatively-estimated `estimatedMaxCostMicros` (derive from `assistantVersion.maxOutputTokens` and the current `ModelPrice` row's output price, plus the actual input length's estimated tokens — a simple `content.length / 4` heuristic is acceptable and should be commented as such) and `maxConcurrentGenerationsPerMember` (hardcode the spec's default of `1` as a named constant, same future-admin-config comment pattern as the session/token TTLs); on `{ rejected: true, reason: 'concurrent_generation' | 'member_concurrency_limit' }` → 409; on `member_budget_exceeded`/`global_budget_exceeded` → 402.
  5. Set SSE response headers (`Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`, `Connection: keep-alive`, `X-Accel-Buffering: no`), `res.flushHeaders()`.
  6. Write `message.started`, then iterate `aiProvider.streamResponse(...)` with an `AbortController` the cancel-endpoint and the request's own `'close'` handling can both trigger; on each `delta` write an SSE frame (check `res.write()`'s boolean return value and `await` a `'drain'` listener if `false` before continuing — don't just fire-and-forget writes); on `citation` write that event; periodically (e.g. every 15s via `setInterval`, cleared on completion/abort) write a `: ping\n\n` heartbeat comment line.
  7. On the provider's `completed` event: `settleGeneration`, persist the `Message` (unless `isTemporary`), write `message.completed` + a final `usage.updated`, end the response.
  8. On abort (either the explicit cancel endpoint or a detected client disconnect): abort the provider's `AbortSignal`, `settleGeneration` with `status: 'CANCELLED'` and whatever partial content was accumulated, persist a `Message` with `status: 'CANCELLED'` and that partial content (unless temporary), write `message.cancelled` if the connection is still writable, end the response.
  9. Disconnect detection: register `res.on('close', ...)` and check `!res.writableEnded` to distinguish "client actually went away" from "we finished and closed normally" — write a comment explaining why `req.on('close')` alone is unreliable on the Node/Express versions in use here (it can fire once the request body is fully read, not only on a real disconnect), and have the test from Step 1's "disconnect handling" block be the thing that proves this works, not just a code comment asserting it.
  - `POST /:id/cancel`: looks up the `RUNNING`/`RESERVED` `Generation` for that conversation belonging to the user, triggers its `AbortController` (needs an in-process registry — e.g. a `Map<generationId, AbortController>` scoped to the single Node process handling that request; this is fine as transient in-flight coordination, not the kind of durable state the Global Constraints forbid living in memory, since losing it on a crash just means an in-flight generation gets cleaned up as orphaned/stale by its eventual settlement logic rather than cleanly cancelled — acceptable for Plan 1; note as a known limitation if the API ever runs multiple instances, since a cancel request can land on a different instance than the one running the stream — call this out explicitly as a Plan 3 follow-up, e.g. via Postgres `LISTEN`/`NOTIFY` instead of an in-process map).

- [ ] **Step 4: Run, verify pass — read the actual test output, not just the summary; this task's tests touch real timing (heartbeats, drain, abort) and are the most likely in this plan to be flaky. If a test is flaky, say so explicitly and fix the root cause (usually a missing `await`, a race between `res.end()` and a pending write, or a timer not cleared) rather than adding a retry or a longer timeout to paper over it.**

- [ ] **Step 5: Full task verification** — `pnpm --filter @dgta/api test && pnpm --filter @dgta/api typecheck && pnpm --filter @dgta/api lint`.

---

## Task 13: Web chat UI

**Files:**
- Create: `apps/web/vite.config.ts`, `apps/web/index.html`, `apps/web/src/main.tsx`, `apps/web/src/App.tsx`
- Create: `apps/web/src/lib/api.ts`, `apps/web/src/lib/sse.ts`
- Create: `apps/web/src/hooks/useStreamingMessage.ts`
- Create: `apps/web/src/pages/LoginPage.tsx`, `apps/web/src/pages/VerifyPage.tsx`, `apps/web/src/pages/AssistantPage.tsx`
- Create: `apps/web/src/features/chat/ChatLayout.tsx`, `ConversationSidebar.tsx`, `MessageList.tsx`, `MessageComposer.tsx`
- Create: `apps/web/src/components/ui/*` (shadcn-generated: button, input, textarea, scroll-area, dialog, dropdown-menu, avatar, skeleton, toast/sonner — generate via the shadcn CLI, don't hand-write)
- Test: `apps/web/src/lib/sse.test.ts`, `apps/web/src/hooks/useStreamingMessage.test.tsx`

**Interfaces:**
- Produces: a working SPA. No new backend-facing contracts (consumes everything from `packages/shared` and the Task 6–12 API routes).
- Consumes: `SseStreamParser`/`SseEvent` (Task 5 — **do not re-implement SSE parsing on the client**; import the same parser the server's tests already proved correct), the REST+SSE endpoints from Tasks 6–12.

- [ ] **Step 1: Vite + Tailwind + shadcn scaffold**

`apps/web/vite.config.ts`: `@vitejs/plugin-react` + `@tailwindcss/vite` plugins; `server.proxy` forwarding `/api` to `http://localhost:3000` (matches the advisor-recommended same-origin-in-dev pattern — keeps CORS/CSRF cookie behavior identical between dev and prod). Confirm Tailwind 4's actual Vite integration steps against its current docs (v4 dropped the `tailwind.config.js` + PostCSS requirement in favor of the Vite plugin + CSS `@import "tailwindcss"` — verify this is still accurate before scaffolding). Run `pnpm dlx shadcn@4.24.1 init` and `pnpm dlx shadcn@4.24.1 add button input textarea scroll-area dialog dropdown-menu avatar skeleton sonner` to generate `components/ui/*` rather than hand-writing them.

Also create `apps/web/vitest.config.ts` now (Task 1 left `apps/web`'s `test` script as `vitest run --passWithNoTests` with no config file, since there were no real test files yet). **Exclude `**/dist/**`**, same as `apps/api` and `packages/shared` already do — Task 1 found that without it, Vitest also picks up and re-runs compiled `dist/*.test.js` output alongside the real `src/*.test.ts` source after a `pnpm --filter @dgta/web build`, silently double-running every test. Remove the now-unneeded `--passWithNoTests` flag from the `test` script once this task adds real test files.

- [ ] **Step 2: `lib/api.ts`** — a small typed `fetch` wrapper: `apiGet<T>(path, schema: z.ZodType<T>)`, `apiPost<T>(path, body, schema)`, always `credentials: 'include'`, always attaches `X-CSRF-Token` from the (non-httpOnly) CSRF cookie on mutating calls, parses every response body through the matching Zod schema from `@dgta/shared` before returning it (never trust an unvalidated server response blindly, even though it's "our own" server — catches drift between client and server expectations immediately in dev).

- [ ] **Step 3: `lib/sse.ts` — write the failing test**

```typescript
// apps/web/src/lib/sse.test.ts
describe('consumeSseStream', () => {
  it('yields parsed SseEvent values as a ReadableStream of chunks arrives', async () => {
    // Build a ReadableStream<Uint8Array> from a hand-encoded sequence of encodeSseEvent(...) calls
    // (reuse @dgta/shared's encodeSseEvent — don't hand-encode a different format in the test), split
    // into several chunks of varying size to prove it goes through SseStreamParser correctly, and
    // assert the async generator this module exposes yields the same event sequence.
  });

  it('propagates a thrown error if the stream is aborted before message.completed', async () => { /* ... */ });
});
```
Implement as `async function* consumeSseStream(response: Response, signal?: AbortSignal): AsyncGenerator<SseEvent>` — reads `response.body!.getReader()`, decodes with `TextDecoder`, feeds chunks into a `SseStreamParser` (from `@dgta/shared`), yields each returned event.

- [ ] **Step 4: Run, verify fail → implement → verify pass.**

- [ ] **Step 5: `useStreamingMessage.ts` — write the failing test**

```typescript
// apps/web/src/hooks/useStreamingMessage.test.tsx
// Use @testing-library/react (check its current version with `npm view @testing-library/react version`
// and add it as a devDependency here if not already present) and renderHook.
describe('useStreamingMessage', () => {
  it('accumulates delta text into a growing `content` value and sets `status` to "streaming" then "completed"', async () => {
    // mock the `fetch` call this hook makes to return a ReadableStream built the same way as the
    // sse.test.ts fixtures; render the hook, call its `send(...)`, and assert `content`/`status`
    // transition correctly, awaiting with `waitFor` from Testing Library rather than a real timer wait.
  });
  it('sets `status` to "error" and exposes a message when the server sends an error event', async () => { /* ... */ });
  it('calling `cancel()` aborts the underlying fetch and the hook transitions to a "cancelled" status', async () => { /* ... */ });
});
```
This test is the one CLAUDE.md's "what green means" warning is most relevant to: if it logs a React `act(...)` warning, that's a real bug in how the hook's async state updates are structured relative to React's test environment — fix it, don't suppress it, and if it only reproduces intermittently say so explicitly rather than claiming a single clean run proves it's fixed.

- [ ] **Step 6: Run, verify fail → implement → verify pass, reading the full console output.**

- [ ] **Step 7: Build the UI components.** `LoginPage.tsx` (route `/login`): email input (React Hook Form + Zod resolver using `RequestMagicLinkSchema`), submits to `POST /api/auth/magic-link`, shows a German confirmation message that doesn't reveal whether the address was recognized ("Falls diese E-Mail-Adresse bei uns registriert ist, wurde ein Anmeldelink verschickt."). `VerifyPage.tsx` (route `/auth/verify`): reads `token` from the query string via `react-router`'s `useSearchParams`; **does not** auto-submit on mount — shows the token and an explicit "Jetzt anmelden" button the member clicks, which calls `POST /api/auth/verify { token }` (this is deliberate: an auto-submitting GET-equivalent-on-load page is exactly as vulnerable to a mail client's link-prefetcher burning the one-time token as a bare `GET` API endpoint would have been); on success, navigates to the assistant page; on a 401, shows a German error with a link back to `/login` ("Dieser Anmeldelink ist ungültig oder abgelaufen."). `AssistantPage.tsx`: loads the assistant by slug via `GET /api/assistants/:slug`, renders `ChatLayout`. `ChatLayout`: `ConversationSidebar` (list, new, rename, delete — wired to Task 9's endpoints via TanStack Query) + `MessageList` (renders stored messages plus the in-flight streaming one from `useStreamingMessage`, via `react-markdown` + `remark-gfm` + `rehype-sanitize` — confirm `rehype-sanitize`'s default schema is being used or deliberately extended, never disabled, so raw HTML/script injection from a message is never rendered) + `MessageComposer` (multiline textarea, submit button, a "temporärer Chat" toggle that's visibly connected to `isTemporary` at conversation-creation time, stop/regenerate/copy actions wired to the cancel endpoint and to re-sending the last user message with a new idempotency key respectively).

- [ ] **Step 8: Manually exercise the UI** per this session's instructions for frontend work: run `pnpm dev` (after `bin/dev-up` and seeding), open the app in a browser, log in via the magic link captured from Mailpit's UI at `http://localhost:8025`, send a message, confirm it streams, confirm cancel/regenerate/copy/rename/delete/dark-mode-toggle all function, confirm responsive layout at a phone width. Report this was actually done, not assumed.

- [ ] **Step 9: Full task verification** — `pnpm --filter @dgta/web test && pnpm --filter @dgta/web typecheck && pnpm --filter @dgta/web lint`.

---

## Task 14: Playwright end-to-end test — login through streamed reply

**Files:**
- Create: `apps/web/playwright.config.ts`, `apps/web/e2e/chat.spec.ts`

**Interfaces:**
- Consumes: the full running stack (API + web + Postgres + Mailpit) — this is the one test in Plan 1 that exercises everything built so far together.

- [ ] **Step 1: `playwright.config.ts`** — `webServer` array starting both the api (`pnpm --filter @dgta/api dev`, waiting on `http://localhost:3000/health/live`) and the web app (`pnpm --filter @dgta/web dev`, waiting on `http://localhost:5173`); check Playwright 1.66's current config shape for multiple `webServer` entries before assuming the array form is still correct. `use.baseURL = 'http://localhost:5173'`.

- [ ] **Step 2: Write the failing test**

```typescript
// apps/web/e2e/chat.spec.ts
import { expect, test } from '@playwright/test';

const MAILPIT_API = 'http://localhost:8025/api/v1';

async function getLatestMagicLinkFor(email: string): Promise<string> {
  // Poll Mailpit's HTTP API (GET /api/v1/messages) until a message `To` matches `email`, then fetch its
  // raw/HTML body (GET /api/v1/message/:id) and extract the `/auth/verify?token=...` URL via regex.
  // Poll with a short interval and an overall timeout (a handful of seconds); this is polling an external
  // test dependency's delivery latency, not a business-logic time value, so a real wait here is fine and
  // is not a violation of the "no real clock in tests" rule, which governs application logic, not E2E
  // test plumbing waiting on a real asynchronous mail server.
}

test('member logs in via magic link, sends a message, sees a streamed reply, and can delete the conversation', async ({ page }) => {
  const email = `e2e-${Date.now()}@test.local`;
  // Requires a way to allow-list this email before the test — add a small admin-less seeding escape
  // hatch for E2E only, e.g. a test-only endpoint gated by NODE_ENV==='test' that upserts an ACTIVE
  // user by email, OR seed the user directly via prisma from the test's Node context before `page.goto`.
  // Prefer the latter (direct Prisma seeding from the test file) — it doesn't require shipping any
  // test-only HTTP endpoint in the real API surface.

  await page.goto('/login');
  await page.getByLabel(/E-Mail/i).fill(email);
  await page.getByRole('button', { name: /Anmeldelink/i }).click();
  await expect(page.getByText(/Anmeldelink verschickt/i)).toBeVisible();

  const verifyUrl = await getLatestMagicLinkFor(email);
  await page.goto(verifyUrl);
  await page.getByRole('button', { name: /Jetzt anmelden/i }).click();

  await expect(page).toHaveURL(/\/assistant\//);
  await page.getByRole('textbox', { name: /Nachricht/i }).fill('Hallo, wer bist du?');
  await page.getByRole('button', { name: /Senden/i }).click();

  await expect(page.getByTestId('assistant-message')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('assistant-message')).not.toHaveText('');

  await page.getByRole('button', { name: /Unterhaltung löschen/i }).click();
  await page.getByRole('button', { name: /Bestätigen/i }).click();
  await expect(page.getByTestId('conversation-sidebar')).not.toContainText('Hallo, wer bist du?');
});
```
Add `data-testid="assistant-message"` and `data-testid="conversation-sidebar"` to the corresponding elements in Task 13 if they aren't already present (go back and add them — don't invent a second, parallel selector strategy here).

- [ ] **Step 3: Run, verify fail** (nothing wired yet, or wrong selectors) — `pnpm --filter @dgta/web test:e2e`.

- [ ] **Step 4: Fix whatever the failure reveals** — this test is a verification/integration step over already-built functionality, not new functionality to build from scratch; if it fails because of a real gap (missing `data-testid`, a confirm dialog that doesn't exist yet, Mailpit API shape assumptions that are wrong), fix the smallest thing that makes it true, re-run.

- [ ] **Step 5: Run, verify pass**, reading the full Playwright output (trace/video artifacts on failure are enabled by default in a fresh `playwright.config.ts` — keep that).

---

## Plan 1 Completion Check

Run, in order, from repo root, and read every line of output (not just exit codes):
```sh
pnpm install
docker compose up -d postgres mailpit
pnpm --filter @dgta/api exec prisma migrate deploy
pnpm --filter @dgta/api exec tsx prisma/seed.ts
pnpm -r typecheck
pnpm -r lint
pnpm -r test
pnpm --filter @dgta/web test:e2e
pnpm -r build
```
Plan 1 is done when all of the above are clean — no failing tests, no type errors, no lint errors or warnings left unaddressed, no React `act()`/console warnings in the Vitest or Playwright output, and a production build succeeds for both `apps/api` and `apps/web`. At that point, spec Definition-of-Done items 1–5 (local Docker Compose startup, passwordless member login, a full streamed conversation, private per-user storage) are genuinely met — not just item 1–3's *mock*-provider version, since the same code path runs with `AI_PROVIDER=openai` once a real key is supplied (untested against the real API by design — see Global Constraints). Items 6–14 are Plan 2 and Plan 3.

**Correction from the final whole-branch review** (after all 14 tasks above were individually reviewed and approved): the "same code path runs with `AI_PROVIDER=openai` once a real key is supplied" claim needed one more prerequisite that wasn't true as originally written — every `AssistantVersion` row's own `provider`/`model` columns must ALSO be updated to match, by hand (no admin UI exists yet), or the app now correctly fails closed (500) instead of silently under-billing. See `docs/decisions.md`'s "Plan 1 final whole-branch review" section and `docs/follow-ups.md` for the full list of what that review found and fixed.

**Next:** write Plan 2 (`docs/superpowers/plans/<date>-administration.md`) covering spec sections 8 (prompt versioning/playground/CustomGPT migration), 9 (RAG/knowledge base), 11's admin-configurable limits UI, and 12 (full admin dashboard/member management/settings) — informed by whatever interface shapes actually landed during Plan 1's execution, which may have shifted slightly from this plan's upfront guesses. Then Plan 3 for sections 13/14 full depth, 16, 18's full test matrix, 19's docs, and CI.

**User decision (2026-12-14, asked per CLAUDE.md's "ask before adding a Prometheus exporter" rule, raised when Task 4 stood up the API's Express skeleton):** a Prometheus metrics exporter is deferred to Plan 2, not added in Plan 1. Plan 2's own brainstorming pass should raise `/metrics` + `prom-client` again once the admin UI gives it something concrete to expose (request/latency/cost/budget-reservation metrics).

**Tracked follow-up, not fixed in Plan 1 (flagged by Task 12's review, 2026-12-14):** there is no sweeper/reaper that reconciles a `Generation` left `RESERVED`/`RUNNING` after an API **crash**. Combined with the spec-default `maxConcurrentGenerationsPerMember: 1` (and `reserveBudget`'s concurrency count spanning *all* of a member's conversations, Task 11), a single orphaned generation locks the affected member out of every conversation until an operator manually edits the database — with no logging/alerting to even surface that it happened. **Plan 3 must address this** — options to evaluate then: a periodic sweeper job (e.g. "any `RESERVED`/`RUNNING` generation older than N minutes with no `startedAt` heartbeat gets settled as `FAILED`/released"). Until then, an operator's manual recovery for an actual crash is: find the stuck `Generation` row and its `UsageReservation`, mark both as a terminal/released state by hand.

*(Updated 2026-12-15, Plan 1's final whole-branch review, Fix 4): the "forced restart mid-stream" half of this used to be true for an* ordinary, controlled *shutdown too (SIGTERM, Ctrl-C, a `tsx watch` reload) — not just an actual crash. That half is now closed: `gracefulShutdown.ts` aborts every registered generation and awaits the drain (bounded by the existing timeout) before disconnecting Prisma/exiting, so a normal shutdown settles in-flight generations as `CANCELLED` instead of orphaning them. The remaining, still-open gap above is specifically an actual process crash (SIGKILL, OOM, a host failure) — nothing can run drain logic for that case; only a reaper can. See `docs/follow-ups.md` for the billing consequence this introduces (every shutdown-aborted generation is now charged its full reservation) and `docs/decisions.md` for the full Fix 4 writeup.*
