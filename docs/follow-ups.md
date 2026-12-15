# Follow-ups (deliberately deferred, not fixed in Plan 1)

Items the final whole-branch review surfaced that are real but deliberately NOT fixed as part of
Plan 1 — tracked here, in a committed file, so the reasoning survives this worktree's cleanup
(unlike `.superpowers/sdd/`, which is gitignored scratch state). Each entry is what it is and why
it's deferred, not a full design doc — see the relevant module's own code comments for the deeper
reasoning where one exists.

## Deployment / infrastructure

- **`trust proxy` is not configured.** Needed before this app is ever deployed behind a reverse
  proxy: without it, `req.ip` (used throughout for rate limiting and audit logging) resolves to
  the proxy's own IP for every request, silently turning every per-IP rate limit into a single
  shared limit for the whole organization. No reverse proxy exists yet in this plan.
- **CSP hash portability.** `apps/api/src/app.ts`'s Content-Security-Policy allowlists three
  `<style>`-injecting library internals by exact SHA-256 hash (sonner's Toaster, Radix's
  ScrollArea, `react-remove-scroll-bar`'s body-scroll-lock style). The third one's content embeds
  the browser's own measured native scrollbar gap width, which is only verified stable on macOS +
  Chrome (overlay scrollbars, gap = 0px) — a classic reserved-width scrollbar (common on
  Windows/Linux) would measure a different gap, producing a different hash this allowlist would
  NOT match. The practical effect there is cosmetic (the scroll-lock style gets CSP-blocked, so
  the page behind an open dialog stays scrollable instead of being locked), not a security hole.
- **CSP needs to move to wherever eventually serves the built SPA's `index.html`.** Nothing does
  yet — Plan 1 only has `vite preview`'s static file serving for local verification. A real
  deployment needs this header set at that layer, and a nonce-based CSP (instead of hash-pinning
  three library internals) should be evaluated then; that would also need `sonner` patched, since
  its own `<style>` write never consults `get-nonce` at all.
- **Dead `OPENAI_MODEL`/`OPENAI_STORE` env vars.** Neither has a real consumer: the model is
  chosen per-request from the conversation's pinned `AssistantVersion.model` (never a
  provider-level default), and `store: false` is hardcoded unconditionally in
  `openAiProvider.ts` per the Global Constraint on zero-data-retention. Both should either gain a
  real purpose or be removed; left in place for now since removing a configuration surface is a
  bigger decision than this review's scope.

## Cross-process / multi-instance

- **Multi-instance SSE-cancel coordination.** `GenerationRegistry` (streamService.ts) is a
  transient, in-process `Map` — if this API ever runs as more than one process/instance, a
  `/cancel` request can land on a different instance than the one actually running the stream,
  with no way to reach across processes to abort it. Already flagged in the plan document itself;
  Plan 3's intended fix is Postgres `LISTEN`/`NOTIFY` instead of this in-process map.
- **Orphaned-generation reaper for an actual process crash.** No sweeper/reaper job exists to
  reconcile a `Generation`/`UsageReservation` left `RUNNING`/`OPEN` after a hard crash (as opposed
  to the ordinary, controlled-shutdown case Fix 4 of the final whole-branch review now handles).
  Combined with `maxConcurrentGenerationsPerMember: 1`, a member whose single in-flight generation
  is orphaned this way is locked out until an operator intervenes by hand. Already flagged in the
  plan document itself as a Plan 3 follow-up; not reopened here.

## Product / UX gaps

- **Temporary conversations appear in the sidebar list.** `isTemporary` conversations are not
  special-cased out of `GET /api/conversations`'s results server-side; the web UI filters them out
  client-side instead. The brief was silent on whether this should be enforced server-side too.
- **`User.lastLoginAt` is not updated on magic-link verify**, while OIDC login does update it —
  a cross-module inconsistency (Task 6's gap, deliberate at the time, now worth closing for
  consistency once any feature actually depends on an accurate `lastLoginAt`).
- **OIDC email-collision account linking.** A first-ever OIDC login whose email collides with an
  existing local account (magic-link member or the seeded admin) fails closed (401) rather than
  offering any account-linking flow. Deliberate, not an oversight — a real linking flow (proving
  the two identities belong to the same person before merging them) needs its own design in a
  later plan. **Concrete, currently-live consequence**: with `AUTH_MODE=oidc`, following this
  project's own `README.md` order (seed the database, then log in) leaves the seeded
  `INITIAL_ADMIN_EMAIL` admin with no working OIDC login for that pre-existing `User` row — the
  check order is `email_verified` first (rejects `false`/absent before any collision check even
  runs), then the email-collision check (rejects `true` too, since the row already exists). Either
  way the seed-first order is a dead end for that email. **This is specific to the row already
  existing before the first OIDC login, not an absolute "no OIDC login can ever work" limitation**:
  `prisma/seed.ts`'s admin upsert is keyed by email and sets `role: 'ADMIN'` on both create and
  update, so completing a first-ever OIDC login *before* ever running the seed (or after deleting
  its unused admin row) would let OIDC create the `User`+`Membership` normally, and a later seed
  run would then promote it to admin. Identified by review, not exercised by any test — do not
  treat it as a verified, supported path without trying it. Until the linking flow above exists,
  pick one of these orderings deliberately for a pure `oidc`-mode deployment's first admin, rather
  than assuming the README's default seed-first order "just works" for OIDC the way it does for
  magic-link.
- **The OIDC callback's error responses land as raw `application/problem+json`, not a styled page.**
  `GET /api/auth/oidc/callback` is a top-level browser navigation (the IdP redirects the browser
  here directly), so a rejected login (401) currently shows the member a bare JSON error body
  instead of a redirect back into the SPA with a friendly German error message. Worth fixing once
  the SPA has a dedicated error-display convention for this kind of top-level-navigation failure.

## Security decisions with a known gap

- **OIDC `email_verified` absent is treated as NOT verified (fails closed).** See
  `docs/decisions.md` for the full reasoning. The practical cost: this app cannot yet integrate
  with an identity provider that never sets this claim at all. Closing that gap needs an explicit,
  separate configuration decision (e.g. a per-deployment "trust this IdP's unverified emails" opt-in)
  — deliberately not added speculatively here, per this project's "never replace a missing security
  decision with an insecure default" rule.

## Operational gap introduced by this review's Fix 1

- **`AssistantVersion.provider` must be kept in sync with `AI_PROVIDER` by hand.** Fix 1 of the
  final whole-branch review makes a provider-identity mismatch fail closed (500) instead of
  silently bypassing the budget, which is correct — but there is still no admin UI (Plan 2's job)
  to actually update a published `AssistantVersion`'s `provider`/`model` fields when an operator
  switches `AI_PROVIDER` from `mock` to `openai`. Until then, switching providers requires a
  manual database update to every affected `AssistantVersion` row alongside the env change, or
  every message on that assistant will 500.

## Operational consequence of Fix 4 (graceful shutdown draining)

- **Every generation aborted by an ordinary shutdown settles as `CANCELLED` and is charged its
  full reservation.** `settleGeneration` only passes through real token counts for a `COMPLETED`
  outcome (`streamService.ts`'s settle call) — a shutdown-triggered abort is `CANCELLED`, so it
  always takes the conservative full-reservation charge, and the member's client sees
  `message.cancelled`. This is the same deliberately conservative direction this app already takes
  for a member-initiated Stop or a provider error (see `docs/decisions.md`'s Fix 2 entry) — not a
  regression Fix 4 introduces, just a consequence worth knowing about: a deploy or restart that
  lands mid-stream for several members now reliably charges each of them the full reservation for
  a reply they never received, every time, instead of occasionally leaving the generation
  orphaned. Worth revisiting once/if a lighter-weight "shutdown-cancelled, not member-cancelled"
  outcome is ever worth distinguishing for billing purposes.

## Latent, currently-unreachable races (found during Task 14, confirmed not live bugs)

- `useStreamingMessage`'s abort-catch sets status unconditionally, with no check for a newer
  `send()` call having taken over in the meantime.
- `ChatLayout`'s `activeTurnKeyRef` is last-write-wins, not scoped per call.

Both were traced through the actual call graph and confirmed not reachable through any live code
path today; flagged here so a future change to either file re-checks this reasoning rather than
assuming it still holds.
