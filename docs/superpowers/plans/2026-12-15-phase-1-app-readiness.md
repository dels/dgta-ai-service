# Phase 1 — App Readiness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **Status: already implemented and verified** (see "How this plan was executed" below) — every
> task's checkboxes are checked. Kept as the durable record of what exists and why, the same role
> `docs/decisions.md` plays for Plan 1.

**Goal:** Close the two real gaps blue-green deploy (Phase 2) depends on — a configurable,
spoof-resistant `trust proxy` setting, and a `revision` field on the api's health endpoints — after
confirming (by reading the real code, not assuming from the sibling projects) that graceful
shutdown/SSE-draining and env fail-fast already exist and need no new work.

**Architecture:** Both new values (`TRUSTED_PROXY_HOPS`, `GIT_HASH`) are added to `env.ts`'s
existing Zod schema — the established pattern every other config value in this app already uses —
rather than read ad hoc from `process.env` elsewhere.

**Tech Stack:** Zod (already a dependency), Express's built-in `trust proxy` setting, Vitest +
Supertest (already the test stack).

## Global Constraints

- Every new/changed piece of config goes through `env.ts`'s Zod schema — no module reads
  `process.env` directly (established project convention, see `env.ts`'s own docstring).
- Never replace a missing security decision with an insecure default (user's global CLAUDE.md) —
  `TRUSTED_PROXY_HOPS` is hard-rejected at its default in production rather than silently trusting
  0 hops.
- English-only code, comments, filenames.

---

## How this plan was executed

Implemented directly while designing it, same rationale as Phase 0: getting Express's `trust
proxy` semantics exactly right requires empirical verification, not memory — and a wrong guess
here is a real security bug (either a shared rate-limit bucket for all 2000 members, or an
IP-spoofing bypass), not a cosmetic one.

**The one real correction found along the way:** the first draft of this work set
`TRUSTED_PROXY_HOPS=2` (host nginx resets the header at the perimeter, so only `edge` + `web`'s
nginx "count" as hops needing trust, the reasoning went). A quick empirical check with a throwaway
Express server disproved this:

```sh
node -e '
const express = require("express");
const http = require("http");
function test(trustValue) {
  const app = express();
  app.set("trust proxy", trustValue);
  app.get("/ip", (req, res) => res.json({ ip: req.ip }));
  const server = app.listen(0, () => {
    const port = server.address().port;
    const req = http.request({ host: "127.0.0.1", port, path: "/ip",
      headers: { "X-Forwarded-For": "203.0.113.9, 10.0.0.1, 10.0.0.2" } }, (res) => {
      let body = ""; res.on("data", c => body += c);
      res.on("end", () => { console.log(`trust=${trustValue} => ${body}`); server.close(); });
    });
    req.end();
  });
}
test(1); test(2); test(3); test(4);
'
# trust=1 => {"ip":"10.0.0.2"}
# trust=2 => {"ip":"10.0.0.1"}
# trust=3 => {"ip":"203.0.113.9"}   <- the actual simulated client
# trust=4 => {"ip":"203.0.113.9"}   (clamped, same as 3)
```

Express's direct TCP peer (here, the test harness's own connection — standing in for `web`'s
nginx in production) counts as the **nearest trusted hop automatically** whenever the value is
`>=1`. So the correct value is the **total** hop count (host nginx + edge + web's nginx = 3), not
"total minus one for the direct connection." This is now documented inline in `env.ts`'s own
`TRUSTED_PROXY_HOPS` comment and exercised by a real test (Task 3 below) — so nobody has to
re-derive this from scratch.

## Task 1: `TRUSTED_PROXY_HOPS` + `GIT_HASH` in `env.ts`

**Files:**
- Modify: `apps/api/src/config/env.ts`
- Modify: `apps/api/src/config/env.test.ts`

**Interfaces:**
- Produces: `AppEnv.trustedProxyHops: number` (default `0`, required `>=1` in production) and
  `AppEnv.gitHash: string` (default `"unknown"`).

- [x] **Step 1: Add both fields to the Zod schema** (`envSchema`, after `INITIAL_ADMIN_EMAIL`):

```typescript
// --- Reverse proxy ---
TRUSTED_PROXY_HOPS: z.coerce.number().int().min(0).default(0),

// --- Deploy metadata ---
GIT_HASH: optionalString().default('unknown'),
```

(See the real file for the full inline comment explaining the hop-count semantics and the
host-nginx-must-reset-the-header prerequisite — reproduced in full there, not duplicated here.)

- [x] **Step 2: Add the production refinement**, inside the existing `.superRefine(...)` block,
  after the `OIDC_ISSUER` https check:

```typescript
if (value.TRUSTED_PROXY_HOPS < 1) {
  ctx.addIssue({
    code: 'custom',
    path: ['TRUSTED_PROXY_HOPS'],
    message:
      'TRUSTED_PROXY_HOPS must be explicitly set to at least 1 in production (the number ' +
      'of reverse-proxy hops in front of this process) — see env.ts for why trusting 0 ' +
      'hops here is never correct in production',
  });
}
```

- [x] **Step 3: Thread both through `loadEnv`'s return object**:

```typescript
trustedProxyHops: parsed.TRUSTED_PROXY_HOPS,
gitHash: parsed.GIT_HASH,
```

- [x] **Step 4: Fix the two existing production-env tests that now fail** (they didn't set
  `TRUSTED_PROXY_HOPS`, so they now hit the new refinement) — add `TRUSTED_PROXY_HOPS: '2'` to
  both the `'accepts a complete production env'` and `'accepts AUTH_MODE=oidc with all OIDC
  fields set in production'` fixtures in `env.test.ts`.

- [x] **Step 5: Add new tests to `env.test.ts`**:

```typescript
it('defaults TRUSTED_PROXY_HOPS to 0 and GIT_HASH to "unknown" when unset', () => {
  const env = loadEnv(baseEnv);
  expect(env.trustedProxyHops).toBe(0);
  expect(env.gitHash).toBe('unknown');
});

it('coerces TRUSTED_PROXY_HOPS and exposes GIT_HASH verbatim when set', () => {
  const env = loadEnv({ ...baseEnv, TRUSTED_PROXY_HOPS: '3', GIT_HASH: 'abc123' });
  expect(env.trustedProxyHops).toBe(3);
  expect(env.gitHash).toBe('abc123');
});

it('rejects TRUSTED_PROXY_HOPS left at its default of 0 in production', () => {
  expect(() =>
    loadEnv({
      ...baseEnv,
      NODE_ENV: 'production',
      APP_URL: 'https://ki.dgta.example',
      SESSION_SECRET: 'b'.repeat(64),
    }),
  ).toThrow(EnvValidationError);
});

it('rejects a negative TRUSTED_PROXY_HOPS', () => {
  expect(() => loadEnv({ ...baseEnv, TRUSTED_PROXY_HOPS: '-1' })).toThrow(EnvValidationError);
});
```

- [x] **Step 6: Run the file and confirm green**

Run: `cd apps/api && pnpm exec vitest run src/config/env.test.ts`
Expected: all tests pass (23 → 27 tests).

## Task 2: Wire `trust proxy` into `app.ts`

**Files:**
- Modify: `apps/api/src/app.ts`

**Interfaces:**
- Consumes: `env.trustedProxyHops` (Task 1).

- [x] **Step 1: Add right after `const app = express();`** (before any other `app.use(...)`, so
  every downstream middleware sees the correctly-resolved `req.ip`):

```typescript
app.set('trust proxy', env.trustedProxyHops);
```

(Full inline comment explaining the security rationale is in the real file — not duplicated here.)

- [x] **Step 2: Run the existing full `app.test.ts` + everything downstream that reads `req.ip`,
  confirm nothing broke**

Run: `cd apps/api && pnpm exec vitest run src/app.test.ts src/modules/auth/routes.test.ts`
Expected: all pass (no behavior change yet for `TRUSTED_PROXY_HOPS=0`, the test default).

## Task 3: Prove the mechanism with a real rate-limit test

**Files:**
- Modify: `apps/api/src/modules/auth/routes.test.ts`

**Interfaces:**
- Consumes: `MAGIC_LINK_RATE_LIMIT_MAX` (existing import), `createApp`, `testEnv`,
  `getTestPrisma`, `fakeMailer` (all existing test helpers in this file).

- [x] **Step 1: Add the test**, directly after the existing `'rate-limits by IP across distinct
  emails...'` test:

```typescript
it('honors TRUSTED_PROXY_HOPS when resolving the client IP for rate limiting: the real (leftmost) client IP is what gets limited, not the internal proxy hops appended after it', async () => {
  const app = createApp({
    env: testEnv({ TRUSTED_PROXY_HOPS: '3' }),
    clock: new ManualClock(new Date('2026-01-01T00:00:00Z')),
    prisma: getTestPrisma(),
    mailer: fakeMailer(),
  });
  const xffFor = (clientIp: string) => `${clientIp}, 10.0.0.1, 10.0.0.2`;

  for (let i = 0; i < MAGIC_LINK_RATE_LIMIT_MAX; i += 1) {
    const res = await request(app)
      .post('/api/auth/magic-link')
      .set('X-Forwarded-For', xffFor('203.0.113.9'))
      .send({ email: `trust-proxy-${i}@test.local` });
    expect(res.status).toBe(202);
  }
  const tripped = await request(app)
    .post('/api/auth/magic-link')
    .set('X-Forwarded-For', xffFor('203.0.113.9'))
    .send({ email: `trust-proxy-${MAGIC_LINK_RATE_LIMIT_MAX}@test.local` });
  expect(tripped.status).toBe(429);

  const freshClient = await request(app)
    .post('/api/auth/magic-link')
    .set('X-Forwarded-For', xffFor('203.0.113.200'))
    .send({ email: 'trust-proxy-fresh-client@test.local' });
  expect(freshClient.status).toBe(202);
});
```

- [x] **Step 2: Run it and confirm green**

Run: `cd apps/api && pnpm exec vitest run src/modules/auth/routes.test.ts`
Expected: 27/27 pass (confirmed this caught the `TRUSTED_PROXY_HOPS=2` mistake described above
before this file reached its final, correct form).

## Task 4: `revision` field on both health endpoints

**Files:**
- Modify: `apps/api/src/modules/health/routes.ts`
- Modify: `apps/api/src/modules/health/routes.test.ts`
- Modify: `apps/api/src/app.ts` (pass `env.gitHash` through)

**Interfaces:**
- Modifies: `createHealthRouter(deps: { prisma: PrismaClient; gitHash: string })` (new required
  `gitHash` field — was `{ prisma: PrismaClient }`).
- Produces: `GET /health/live` and `GET /health/ready` both now return `{ status: "ok", revision:
  "<gitHash>" }` instead of `{ status: "ok" }`.

- [x] **Step 1: Update `createHealthRouter`'s signature and both route handlers**:

```typescript
export function createHealthRouter(deps: { prisma: PrismaClient; gitHash: string }): Router {
  const router = Router();

  router.get('/live', (_req, res) => {
    res.status(200).json({ status: 'ok', revision: deps.gitHash });
  });

  router.get('/ready', (req, res, next) => {
    deps.prisma
      .$queryRaw`SELECT 1`
      .then(() => {
        res.status(200).json({ status: 'ok', revision: deps.gitHash });
      })
      // ...rest unchanged (503 error-handling branch)
```

- [x] **Step 2: Update `app.ts`'s mount site**:

```typescript
app.use('/health', createHealthRouter({ prisma, gitHash: env.gitHash }));
```

- [x] **Step 3: Add tests to `health/routes.test.ts`**:

```typescript
it('GET /health/live and /health/ready both default revision to "unknown" when GIT_HASH is unset', async () => {
  const app = createApp({ env: testEnv(), clock: new ManualClock(new Date()), prisma: fakePrisma() });
  const live = await request(app).get('/health/live');
  const ready = await request(app).get('/health/ready');
  expect(live.body).toMatchObject({ revision: 'unknown' });
  expect(ready.body).toMatchObject({ revision: 'unknown' });
});

it('GET /health/live and /health/ready both report the configured GIT_HASH as revision', async () => {
  const app = createApp({
    env: testEnv({ GIT_HASH: 'a1b2c3d4' }),
    clock: new ManualClock(new Date()),
    prisma: fakePrisma(),
  });
  const live = await request(app).get('/health/live');
  const ready = await request(app).get('/health/ready');
  expect(live.body).toMatchObject({ revision: 'a1b2c3d4' });
  expect(ready.body).toMatchObject({ revision: 'a1b2c3d4' });
});
```

- [x] **Step 4: Run and confirm green**

Run: `cd apps/api && pnpm exec vitest run src/modules/health/routes.test.ts`
Expected: all pass (4 → 6 tests).

## Task 5: Wire into Phase 0's image build + document

**Files:**
- Modify: `bin/build-images` (add `TRUSTED_PROXY_HOPS=3` to its smoke-test container's env)
- Modify: `.env.example` (document both new vars)

**Interfaces:** none new — this task just keeps Phase 0's own verification script passing now
that production-mode api containers require `TRUSTED_PROXY_HOPS`.

- [x] **Step 1: Add the env var to `bin/build-images`'s `docker run` call**:

```sh
-e TRUSTED_PROXY_HOPS=3 \
```

- [x] **Step 2: Document both vars in `.env.example`**, after `INITIAL_ADMIN_EMAIL`:

```
# --- Reverse proxy ---
# Number of reverse-proxy hops between the true client and this process
# (see apps/api/src/config/env.ts for the full reasoning). 0 is correct for
# local dev (no reverse proxy in front). REQUIRED to be set to the real hop
# count (3 in this project's production deployment: host nginx + edge +
# web's nginx) once deployed behind a reverse proxy — this field is
# rejected if left at its default of 0 whenever NODE_ENV=production.
TRUSTED_PROXY_HOPS=0

# --- Deploy metadata ---
# Set automatically by apps/api/Dockerfile's GIT_HASH build arg in a real
# container build — leave unset for local dev. Surfaced on /health/live and
# /health/ready as "revision", used by the blue-green deploy (Phase 2) to
# verify a new instance is running the expected commit before cutting
# traffic over to it.
GIT_HASH=
```

- [x] **Step 3: Rebuild and re-smoke-test both images for real**

Run: `bin/build-images`
Expected: `All checks passed: dgta-api:local and dgta-web:local (GIT_HASH=<full sha>)`.

- [x] **Step 4: Run the full verification sweep**

```sh
bin/run-tests        # 283/283 apps/api tests, 49/49 apps/web, 60/60 packages/shared — all green
pnpm -r typecheck     # clean
pnpm -r lint          # clean
pnpm test:scripts     # all 5 scripts' self-tests pass
```

- [x] **Step 5: Commit**

```bash
git add apps/api/src/config/env.ts apps/api/src/config/env.test.ts apps/api/src/app.ts \
  apps/api/src/modules/health/routes.ts apps/api/src/modules/health/routes.test.ts \
  apps/api/src/modules/auth/routes.test.ts bin/build-images .env.example \
  docs/superpowers/specs/2026-12-15-blue-green-deploy-and-monitoring-design.md \
  docs/superpowers/plans/2026-12-15-phase-1-app-readiness.md
git commit -m "Phase 1: trust proxy + revision exposure; document graceful shutdown already exists"
```

## Spec coverage check

Every Phase 1 item from the design spec is covered: `trust proxy` (Task 2+3), revision exposure on
the api side (Task 4 — the web side was already done in Phase 0), graceful shutdown/SSE drain and
`env.ts` fail-fast (confirmed already implemented, documented in the spec and this plan's "How
this plan was executed" section, no new code needed).
