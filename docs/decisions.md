# Architecture decisions

This file records decisions made during Plan 1 (Foundation & Vertical Slice) whose reasoning
would otherwise only live in this worktree's gitignored `.superpowers/sdd/` process directory
(task reports, the progress ledger) — which disappears once the worktree is cleaned up. Code
comments that used to cite those files now cite this document, a `docs/follow-ups.md` entry, or a
specific commit SHA (`git log`/`git show <sha>`, which stays resolvable in history forever)
instead.

## Repository layout

- The repo root is `dgta-ai-service` (not a nested `dgta-ai-assistant/`), matching the actual git
  repository name rather than the development brief's own nominal name.
- Prisma is pinned to the last stable major release at the time (7.x) instead of the
  `latest`-tagged release candidate the plan document's nominal version implied.
- No `dotenv` dependency: Node 26 loads `.env` natively via `process.loadEnvFile`, called
  explicitly from each entrypoint that needs the repo-root `.env`
  (`apps/api/prisma.config.ts`, `apps/api/prisma/seed.ts`, `apps/api/src/server.ts`) rather than
  via a `--env-file` CLI flag. That flag resolves relative to the process's cwd, which for a
  `pnpm --filter` script is the package directory, not the repo root where `.env` actually lives —
  confirmed during Task 4 that the flag form hard-fails rather than silently falling through.
- No Redis: all shared state (sessions, rate limits, budgets, generation reservations) lives in
  Postgres, per the Global Constraints. Nothing in this plan needs a second stateful service.
- `compose.yaml`'s Postgres image is pinned to `postgres:19-alpine` rather than the plan
  document's nominal `17` — 19 was the current-stable major at the time Task 2 was implemented;
  the `-alpine` minor/patch tag is left floating, as the plan directs.
- Neither the `postgres` nor `mailpit` service in `compose.yaml` sets a fixed `container_name:`.
  This repo's own development happens in git worktrees (see the `using-git-worktrees` skill), and
  Compose derives its project name from the compose file's containing directory by default —
  different for every worktree. A fixed `container_name` would collide the moment two worktrees
  both bring this stack up, which is exactly the collision CLAUDE.md's "random port and container
  name" rule exists to prevent. Letting Compose auto-name containers
  (`<project>-postgres-1`, etc.) achieves that without needing true per-run randomization.
  `bin/dev-up` polls by service name (`docker compose ps --format ... postgres`), never by a
  hardcoded container name, so it is unaffected by this.

## CSRF: hand-rolled, not the `csurf` package

CSRF protection (`apps/api/src/lib/csrf.ts`, `apps/api/src/middleware/csrfProtection.ts`) is a
hand-rolled HMAC-based synchronizer-token scheme, not the `csurf` npm package — the plan document's
own stated reason, confirmed directly against npm at the time of writing
(`npm view csurf deprecated`): "This package is archived and no longer maintained." (npm's listing
also flags it `DEPRECATED` with the same text.) This app's auth model already has a server-side
session row with a random `csrfSecret` generated once at session creation — deriving an HMAC of
that secret per response and comparing it against a client-echoed `X-CSRF-Token` header is a small
amount of code with no third dependency on an archived package for a security-critical check. See
`apps/api/src/lib/csrf.ts`'s own doc comment for the token derivation details.

## OIDC `email_verified`: fail closed on absent, not just on `false`

`apps/api/src/modules/auth/oidcStrategy.ts` rejects an OIDC login unless the `email_verified`
claim (OIDC Core 1.0 §5.1) is present and exactly `true` — including when the claim is absent
entirely, not only when it is explicitly `false`. This is a judgment call, not an obvious
reading of the spec: some real identity providers never set this claim at all, rather than ever
setting it `false`, so treating "absent" as "verified" is a defensible alternate reading. This
project's CLAUDE.md rule — "do not replace a missing security decision with an insecure default"
— tips the balance toward fail-closed here: accepting an absent claim as verified would silently
reopen the exact account-confusion path (an attacker registering an unverified address at the IdP
before the real owner ever logs in) this check exists to close. The practical cost is that this
app cannot (yet) integrate with an IdP that omits `email_verified` entirely; closing that gap
needs its own explicit configuration decision, tracked in `docs/follow-ups.md`. Also rejected the
same way: an IdP whose ID token carries `email` directly but omits `email_verified` from it —
`email_verified` is read only from whichever source (ID token or the userinfo fallback) actually
provided the `email` claim, with no separate fallback to userinfo for `email_verified` alone.

## Plan 1 final whole-branch review: what each numbered fix changed

A final, whole-branch review (covering all 44 Plan-1 commits together, after every individual
task had already been reviewed and approved) found several cross-module issues no single task's
reviewer could see. Code comments and test names across the codebase cite these by number
("Fix N of the final whole-branch review") — this section is the index those citations point at.

1. **Provider-identity guard.** `AIProvider` (`apps/api/src/modules/ai/aiProvider.ts`) gained a
   `readonly id: 'mock' | 'openai'`. `streamService.ts`'s `handleStreamMessage` now fails closed
   (500) if `AssistantVersion.provider` (a DB string) doesn't match the real, wired provider's
   `id` — closing a live budget-bypass: a seeded `'mock'` assistant row combined with
   `AI_PROVIDER=openai` previously reserved 0 micros while the real OpenAI provider still spent
   real money. **Operator consequence**: switching `AI_PROVIDER` to `openai` now requires also
   updating every affected `AssistantVersion.provider`/`.model` by hand (no admin UI exists yet —
   see `docs/follow-ups.md`), or every message on that assistant 500s.
2. **Honest "unknown usage."** `AIStreamEvent`'s `completed.usage` field is now optional;
   `openAiProvider.ts`'s `mapUsage` returns `undefined` (never an all-zero object) when the
   Responses API's terminal event carries no usage data, so `budgetService.ts`'s existing
   conservative full-reservation-charge safety net actually engages instead of being silently
   bypassed by a laundered zero.
3. **OIDC `email_verified` + magic-link route gating.** See this file's own `email_verified`
   section above for the policy. Separately, `AuthRouterDeps.magicLinkStrategy` is now optional,
   and `app.ts` only passes it when `env.authMode !== 'oidc'` — magic-link's routes 404 in oidc
   mode instead of staying reachable regardless of the configured mode. **Operator consequence,
   corrected a second time (an earlier version of this entry got the mechanism backwards and then
   overcorrected into a false "no path at all, period" claim — both caught by independent review,
   not self-caught)**: `oidcStrategy.ts`'s `handleCallback` checks `email_verified` FIRST, before
   `upsertUser` is ever called — so if the IdP's claim is `false` or absent, that's what rejects
   the login (401), not a collision. Only when `email_verified === true` does the flow reach
   `upsertUser`, and *that's* where the seeded admin specifically hits a problem: the seed script
   (`prisma/seed.ts`) creates `INITIAL_ADMIN_EMAIL`'s `User` row with no `Membership` (magic-link
   never needed one), `upsertUser` finds no `Membership` for a first-ever OIDC `sub`, falls through
   to `prisma.user.create`, and that hits the pre-existing `User.email` unique constraint — an
   email collision (401). Net effect for the documented, seed-then-first-OIDC-login order this
   project's own `README.md` recommends: the seeded admin cannot log in via OIDC regardless of
   `email_verified` (rejected one way or the other), but NOT because no OIDC login path could ever
   work for that email — it's specifically because the `User` row already exists before the first
   OIDC login attempt. **A real, but untested, alternative bootstrap order exists**:
   `prisma/seed.ts`'s admin upsert is keyed by email and sets `role: 'ADMIN', status: 'ACTIVE'`
   regardless of whether the row is being created or updated — so if an operator completed a
   first-ever OIDC login (with `email_verified: true`) BEFORE ever running the seed script (or
   after deleting the seed's unused admin `User` row), OIDC's `upsertUser` would create a fresh
   `User`+`Membership` normally, and a *subsequent* seed run would then promote that same row to
   admin via the upsert's `update` branch. This ordering was identified by review, not exercised by
   any test in this plan — do not rely on it without verifying it directly first. The durable fix
   (a real account-linking/bootstrap flow, not an operator-memorized command order) is the same
   OIDC-account-linking gap already tracked in `docs/follow-ups.md`.
   Separately (unrelated to the admin case above): if an IdP returns `email` directly in the ID
   token but omits `email_verified` from it, `oidcStrategy.ts` does NOT fall back to userinfo for
   the verification claim — it is read only from whichever source actually provided `email`, so
   such an IdP is rejected the same as one that omits the claim entirely (the fail-closed policy
   above applies either way; no special-case fallback was added for this combination).
4. **Drain in-flight generations on ordinary shutdown.** `GenerationRegistry` gained `abortAll()`;
   `server.ts` constructs one explicit instance shared by `createApp` and
   `createGracefulShutdown`; shutdown now aborts and awaits every in-flight generation (bounded by
   the existing drain timeout) before exiting, instead of force-closing connections out from under
   them. Does not touch the separate, still-open orphan-reaper gap for an actual process crash.
5. **IDOR/CSRF test coverage.** No production-code change — added the missing direct tests for
   `POST /:id/messages/stream` and `POST /:id/cancel` (different member → 404) and for CSRF
   enforcement on a real conversations route, matching every other route's existing coverage.
6. **This file and `docs/follow-ups.md`.** Created so design reasoning and deferred items survive
   this worktree's cleanup (see this file's own intro).
7. **`README.md`.** A minimal quick-start, created because none existed.
8. **OIDC/SSO entry point in the web UI.** A new unauthenticated `GET /api/auth/config` lets the
   SPA's `LoginPage` render the right login option(s) for the server's actual current `AUTH_MODE`
   (magic-link form, SSO button, or neither while loading/on error) instead of only ever showing
   the magic-link form.
