import { Prisma } from '@prisma/client';
import type { PrismaClient } from '@prisma/client';
import { beforeEach, describe, expect, it } from 'vitest';
import { ManualClock } from '../../lib/clock.js';
import { getTestPrisma, resetTestDb } from '../../test/testPrisma.js';
import { GenerationAlreadySettledError, periodMonthFor, reserveBudget, settleGeneration } from './budgetService.js';
import { checkRateLimit } from './rateLimitService.js';

const CLOCK_START = new Date('2026-03-15T12:00:00.000Z');
const CURRENT_PERIOD = periodMonthFor(CLOCK_START);

/** Mirrors the fixture helper every other module's tests use (see conversations/service.test.ts). */
async function createPublishedAssistant(prisma: PrismaClient, slug: string) {
  const assistant = await prisma.assistant.create({
    data: { slug, name: `Test assistant ${slug}`, description: `Test assistant description for ${slug}` },
  });
  const version = await prisma.assistantVersion.create({
    data: {
      assistantId: assistant.id,
      versionNumber: 1,
      status: 'PUBLISHED',
      systemPrompt: 'Test system prompt',
      welcomeMessage: 'Welcome!',
      conversationStarters: [],
      provider: 'mock',
      model: 'mock-default',
      modelParameters: {},
      maxOutputTokens: 1024,
    },
  });
  await prisma.assistant.update({ where: { id: assistant.id }, data: { currentPublishedVersionId: version.id } });
  return { assistant, version };
}

async function createMember(prisma: PrismaClient, email: string): Promise<string> {
  const user = await prisma.user.create({ data: { email, role: 'MEMBER', status: 'ACTIVE' } });
  return user.id;
}

async function createConversationFor(
  prisma: PrismaClient,
  userId: string,
  assistantId: string,
  assistantVersionId: string,
): Promise<string> {
  const conversation = await prisma.conversation.create({
    data: { userId, assistantId, assistantVersionId },
  });
  return conversation.id;
}

async function seedGlobalBudget(prisma: PrismaClient, monthlyLimitMicros: bigint): Promise<void> {
  await prisma.usageBudget.create({ data: { scope: 'GLOBAL', monthlyLimitMicros } });
}

async function seedMemberBudget(prisma: PrismaClient, userId: string, monthlyLimitMicros: bigint): Promise<void> {
  await prisma.usageBudget.create({ data: { scope: 'MEMBER', userId, monthlyLimitMicros } });
}

/** Fixture bundle shared by most reserveBudget tests: one member, one published assistant, ample global budget. */
async function setupBasicFixture(prisma: PrismaClient, opts?: { globalLimitMicros?: bigint }) {
  const userId = await createMember(prisma, `member-${Math.random().toString(36).slice(2)}@example.com`);
  const { assistant, version } = await createPublishedAssistant(prisma, `assistant-${Math.random().toString(36).slice(2)}`);
  await seedGlobalBudget(prisma, opts?.globalLimitMicros ?? 1_000_000_000n);
  return { userId, assistantId: assistant.id, assistantVersionId: version.id };
}

beforeEach(async () => {
  await resetTestDb();
});

describe('reserveBudget', () => {
  it('reserves successfully when both global and member budgets have headroom', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);
    const { userId, assistantId, assistantVersionId } = await setupBasicFixture(prisma);
    await seedMemberBudget(prisma, userId, 500_000n);
    const conversationId = await createConversationFor(prisma, userId, assistantId, assistantVersionId);

    const result = await reserveBudget(prisma, clock, {
      userId,
      conversationId,
      idempotencyKey: 'key-1',
      assistantVersionId,
      provider: 'mock',
      model: 'mock-default',
      estimatedMaxCostMicros: 1_000n,
      maxConcurrentGenerationsPerMember: 10,
    });

    expect(result).toHaveProperty('generationId');
    const generationId = (result as { generationId: string }).generationId;

    const generation = await prisma.generation.findUnique({ where: { id: generationId } });
    expect(generation?.status).toBe('RESERVED');
    expect(generation?.reservedAmountMicros).toBe(1_000n);

    const reservation = await prisma.usageReservation.findUnique({ where: { generationId } });
    expect(reservation?.status).toBe('OPEN');
    expect(reservation?.reservedAmountMicros).toBe(1_000n);
    expect(reservation?.periodMonth).toBe(CURRENT_PERIOD);
  });

  it('rejects when the reservation would exceed the member budget', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);
    const { userId, assistantId, assistantVersionId } = await setupBasicFixture(prisma);
    await seedMemberBudget(prisma, userId, 500n);
    const conversationId = await createConversationFor(prisma, userId, assistantId, assistantVersionId);

    const result = await reserveBudget(prisma, clock, {
      userId,
      conversationId,
      idempotencyKey: 'key-1',
      assistantVersionId,
      provider: 'mock',
      model: 'mock-default',
      estimatedMaxCostMicros: 1_000n,
      maxConcurrentGenerationsPerMember: 10,
    });

    expect(result).toEqual({ rejected: true, reason: 'member_budget_exceeded' });
    const generationCount = await prisma.generation.count();
    expect(generationCount).toBe(0);
  });

  it('rejects when the reservation would exceed the global budget even if the member budget has headroom', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);
    const { userId, assistantId, assistantVersionId } = await setupBasicFixture(prisma, { globalLimitMicros: 500n });
    await seedMemberBudget(prisma, userId, 1_000_000n);
    const conversationId = await createConversationFor(prisma, userId, assistantId, assistantVersionId);

    const result = await reserveBudget(prisma, clock, {
      userId,
      conversationId,
      idempotencyKey: 'key-1',
      assistantVersionId,
      provider: 'mock',
      model: 'mock-default',
      estimatedMaxCostMicros: 1_000n,
      maxConcurrentGenerationsPerMember: 10,
    });

    expect(result).toEqual({ rejected: true, reason: 'global_budget_exceeded' });
    const generationCount = await prisma.generation.count();
    expect(generationCount).toBe(0);
  });

  it('accounts for existing OPEN reservations from other in-flight generations, not just settled UsageRecord costs', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);
    const { userId, assistantId, assistantVersionId } = await setupBasicFixture(prisma);
    await seedMemberBudget(prisma, userId, 1_000n);
    const conversationA = await createConversationFor(prisma, userId, assistantId, assistantVersionId);
    const conversationB = await createConversationFor(prisma, userId, assistantId, assistantVersionId);

    // Directly seed an in-flight (OPEN) reservation consuming most of the member's budget.
    const priorGeneration = await prisma.generation.create({
      data: {
        userId,
        conversationId: conversationA,
        assistantVersionId,
        idempotencyKey: 'prior-key',
        provider: 'mock',
        model: 'mock-default',
        status: 'RESERVED',
        reservedAmountMicros: 900n,
      },
    });
    await prisma.usageReservation.create({
      data: {
        generationId: priorGeneration.id,
        userId,
        periodMonth: CURRENT_PERIOD,
        reservedAmountMicros: 900n,
        status: 'OPEN',
      },
    });

    const result = await reserveBudget(prisma, clock, {
      userId,
      conversationId: conversationB,
      idempotencyKey: 'key-2',
      assistantVersionId,
      provider: 'mock',
      model: 'mock-default',
      estimatedMaxCostMicros: 200n, // 900 + 200 > 1000 limit
      maxConcurrentGenerationsPerMember: 10,
    });

    expect(result).toEqual({ rejected: true, reason: 'member_budget_exceeded' });
  });

  it('two concurrent reservations for the same conversation: exactly one succeeds, the other gets reason "concurrent_generation"', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);
    const { userId, assistantId, assistantVersionId } = await setupBasicFixture(prisma);
    await seedMemberBudget(prisma, userId, 1_000_000n);
    const conversationId = await createConversationFor(prisma, userId, assistantId, assistantVersionId);

    const [resultA, resultB] = await Promise.all([
      reserveBudget(prisma, clock, {
        userId,
        conversationId,
        idempotencyKey: 'concurrent-a',
        assistantVersionId,
        provider: 'mock',
        model: 'mock-default',
        estimatedMaxCostMicros: 100n,
        // Deliberately high: this test isolates the per-CONVERSATION partial-index
        // guard, not the per-member concurrency limit (see the dedicated test below).
        maxConcurrentGenerationsPerMember: 10,
      }),
      reserveBudget(prisma, clock, {
        userId,
        conversationId,
        idempotencyKey: 'concurrent-b',
        assistantVersionId,
        provider: 'mock',
        model: 'mock-default',
        estimatedMaxCostMicros: 100n,
        maxConcurrentGenerationsPerMember: 10,
      }),
    ]);

    const results = [resultA, resultB];
    const succeeded = results.filter((r) => 'generationId' in r);
    const rejected = results.filter((r) => 'rejected' in r);
    expect(succeeded).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toEqual({ rejected: true, reason: 'concurrent_generation' });
  });

  it('a previously CANCELLED generation in the same conversation does not block a new reservation', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);
    const { userId, assistantId, assistantVersionId } = await setupBasicFixture(prisma);
    await seedMemberBudget(prisma, userId, 1_000_000n);
    const conversationId = await createConversationFor(prisma, userId, assistantId, assistantVersionId);

    await prisma.generation.create({
      data: {
        userId,
        conversationId,
        assistantVersionId,
        idempotencyKey: 'old-cancelled-key',
        provider: 'mock',
        model: 'mock-default',
        status: 'CANCELLED',
        reservedAmountMicros: 100n,
      },
    });

    const result = await reserveBudget(prisma, clock, {
      userId,
      conversationId,
      idempotencyKey: 'fresh-key',
      assistantVersionId,
      provider: 'mock',
      model: 'mock-default',
      estimatedMaxCostMicros: 100n,
      maxConcurrentGenerationsPerMember: 10,
    });

    expect(result).toHaveProperty('generationId');
  });

  it('rejects with reason "member_concurrency_limit" when the member already has maxConcurrentGenerationsPerMember open generations in a DIFFERENT conversation', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);
    const { userId, assistantId, assistantVersionId } = await setupBasicFixture(prisma);
    await seedMemberBudget(prisma, userId, 1_000_000n);
    const conversationA = await createConversationFor(prisma, userId, assistantId, assistantVersionId);
    const conversationB = await createConversationFor(prisma, userId, assistantId, assistantVersionId);

    const firstResult = await reserveBudget(prisma, clock, {
      userId,
      conversationId: conversationA,
      idempotencyKey: 'conv-a-key',
      assistantVersionId,
      provider: 'mock',
      model: 'mock-default',
      estimatedMaxCostMicros: 100n,
      maxConcurrentGenerationsPerMember: 1,
    });
    expect(firstResult).toHaveProperty('generationId');

    const secondResult = await reserveBudget(prisma, clock, {
      userId,
      conversationId: conversationB,
      idempotencyKey: 'conv-b-key',
      assistantVersionId,
      provider: 'mock',
      model: 'mock-default',
      estimatedMaxCostMicros: 100n,
      maxConcurrentGenerationsPerMember: 1,
    });

    expect(secondResult).toEqual({ rejected: true, reason: 'member_concurrency_limit' });
  });

  /**
   * This test exercises the REAL race window Postgres actually schedules between two concurrent
   * `reserveBudget` calls, which is valuable (it's the closest thing to the real production
   * scenario) but, per task-11-report.md, only reproduces a GLOBAL-lock-removal regression
   * probabilistically (measured at 6/20 runs, ~30%, without an injected delay widening the window)
   * — a real regression in the lock could pass CI undetected most of the time. Kept alongside the
   * DETERMINISTIC version below (which constructs the race window itself, rather than hoping to
   * land in it) rather than replaced by it, since this one covers the unmodified, natural code path
   * with nothing artificial interposed.
   */
  it('two concurrent reservations for the SAME member in two DIFFERENT conversations: exactly one succeeds when maxConcurrentGenerationsPerMember is 1', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);
    const { userId, assistantId, assistantVersionId } = await setupBasicFixture(prisma);
    await seedMemberBudget(prisma, userId, 1_000_000n);
    const conversationA = await createConversationFor(prisma, userId, assistantId, assistantVersionId);
    const conversationB = await createConversationFor(prisma, userId, assistantId, assistantVersionId);

    const [resultA, resultB] = await Promise.all([
      reserveBudget(prisma, clock, {
        userId,
        conversationId: conversationA,
        idempotencyKey: 'race-a',
        assistantVersionId,
        provider: 'mock',
        model: 'mock-default',
        estimatedMaxCostMicros: 100n,
        maxConcurrentGenerationsPerMember: 1,
      }),
      reserveBudget(prisma, clock, {
        userId,
        conversationId: conversationB,
        idempotencyKey: 'race-b',
        assistantVersionId,
        provider: 'mock',
        model: 'mock-default',
        estimatedMaxCostMicros: 100n,
        maxConcurrentGenerationsPerMember: 1,
      }),
    ]);

    const results = [resultA, resultB];
    const succeeded = results.filter((r) => 'generationId' in r);
    const rejected = results.filter((r) => 'rejected' in r);
    expect(succeeded).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toEqual({ rejected: true, reason: 'member_concurrency_limit' });
  });

  /**
   * Deterministic hardening pass for the invariant above (added per task-11-report.md's "known
   * gaps" section and a later review — see that file's "Fix pass" section for the full writeup).
   * `reserveBudget`'s correctness depends entirely on the GLOBAL `UsageBudget` row's
   * `SELECT ... FOR UPDATE` lock serializing every reservation attempt system-wide; the test above
   * only catches a lock-removal regression ~30% of the time because it waits for Postgres to
   * naturally schedule both calls into the tiny real gap between a `count()` read and an `INSERT`.
   *
   * This test instead constructs that race window itself, deterministically, using a SEPARATE
   * test-only lock this test's own connection takes — no seam, hook, or test-only branch is added
   * to `reserveBudget` or any other production code:
   *
   *   1. This test opens its own transaction and runs `LOCK TABLE "Generation" IN SHARE MODE`,
   *      then holds that transaction open under its own control. SHARE conflicts with the ROW
   *      EXCLUSIVE lock any `INSERT INTO "Generation"` needs, but not with ordinary reads or with a
   *      `SELECT ... FOR UPDATE` on a DIFFERENT table (`UsageBudget`) — so it blocks exactly the one
   *      statement each `reserveBudget` call eventually reaches (`tx.generation.create`), and
   *      nothing earlier.
   *   2. Both reservation attempts (same member, two different conversations, limit 1) are started
   *      concurrently. Whichever way the production code behaves, BOTH end up blocked on some lock
   *      before either can commit:
   *        - GLOBAL lock intact: whichever call acquires the GLOBAL row lock first reads all the
   *          way through to its own `Generation` insert and blocks there (on this test's SHARE
   *          lock); the other call blocks much earlier, trying to acquire that SAME already-held
   *          GLOBAL row lock.
   *        - GLOBAL lock removed/weakened: neither call blocks early — both reach their own
   *          `Generation` insert concurrently (each having read a stale concurrency count of 0) and
   *          block there instead, on the same SHARE lock.
   *      Either way, this test polls `pg_locks` — via plain, non-transactional queries on the shared
   *      `prisma` client, not from inside any held transaction, since a snapshotted read from inside
   *      one could show stale waiter state — until it observes 2 distinct backend pids genuinely
   *      waiting on some lock, with a bounded 3-second deadline so a broken setup fails loudly
   *      instead of hanging.
   *   3. Only then does this test release its own SHARE lock. The two scenarios now diverge:
   *        - GLOBAL lock intact: the first call's insert proceeds and commits, releasing the GLOBAL
   *          row lock; the second call's `SELECT ... FOR UPDATE` then acquires it, re-reads the
   *          (now up-to-date) concurrency count, sees 1 open generation >= the limit of 1, and is
   *          rejected with `member_concurrency_limit` — exactly one success, one rejection.
   *        - GLOBAL lock removed/weakened: both calls' already-read (stale) concurrency counts of 0
   *          are never re-checked against each other — both inserts proceed and both succeed — two
   *          successes for one member at a limit of 1, the exact bug this lock exists to prevent.
   *
   * Verified empirically while writing this test (10 runs each way, not a single run extrapolated —
   * see task-11-report.md's "Fix pass" section for the exact commands and output): with the GLOBAL
   * lock's `SELECT ... FOR UPDATE` statement commented out in `reserveBudget`, this test failed
   * 10/10 runs; with it restored, this test passed 10/10 runs.
   *
   * Scope, stated precisely (not oversold): this catches the GLOBAL lock being REMOVED, or
   * weakened to a non-blocking mode — also verified empirically (10/10 failures, same assertion):
   * swapping `FOR UPDATE` for `FOR SHARE` (two `FOR SHARE` locks on the same row are mutually
   * compatible in Postgres, so this no longer serializes anything) — anything that lets a second
   * `reserveBudget` call read through to its own insert before the first commits. It does NOT catch
   * the lock being moved to the wrong ROW (e.g. the member's own `UsageBudget` row instead of the
   * GLOBAL one): that would still serialize THIS test's exact scenario (same member, both calls)
   * correctly, while silently breaking the cross-member GLOBAL-budget-sum guarantee instead — a
   * different invariant. **That gap is now closed by the separate cross-member test below** ("two
   * concurrent reservations for DIFFERENT members..."), which uses two different members
   * specifically so a lock moved to the member's own row would fail to serialize them — see that
   * test's doc comment for its own mutation evidence (both the lock-removed AND the
   * lock-moved-to-the-wrong-row mutations). This test and that one are a deliberate pair: together
   * they cover both ways this locking design could be silently weakened.
   */
  it('two concurrent reservations for the SAME member in two DIFFERENT conversations: GLOBAL-lock removal is caught deterministically, not probabilistically', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);
    const { userId, assistantId, assistantVersionId } = await setupBasicFixture(prisma);
    await seedMemberBudget(prisma, userId, 1_000_000n);
    const conversationA = await createConversationFor(prisma, userId, assistantId, assistantVersionId);
    const conversationB = await createConversationFor(prisma, userId, assistantId, assistantVersionId);

    let releaseGenerationTableLock: () => void = () => {};
    const generationTableLockHeld = new Promise<void>((resolve) => {
      releaseGenerationTableLock = resolve;
    });
    // A dedicated interactive transaction, held open under this test's own control (not Prisma's
    // default 5s transaction timeout — raised here since the poll loop below may need up to 3s
    // before either releasing this lock or failing loudly).
    const lockTxDone = prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe('LOCK TABLE "Generation" IN SHARE MODE');
        await generationTableLockHeld;
      },
      { timeout: 10_000 },
    );

    const reservationParamsA = {
      userId,
      conversationId: conversationA,
      idempotencyKey: 'det-race-a',
      assistantVersionId,
      provider: 'mock',
      model: 'mock-default',
      estimatedMaxCostMicros: 100n,
      maxConcurrentGenerationsPerMember: 1,
    };
    const reservationParamsB = {
      userId,
      conversationId: conversationB,
      idempotencyKey: 'det-race-b',
      assistantVersionId,
      provider: 'mock',
      model: 'mock-default',
      estimatedMaxCostMicros: 100n,
      maxConcurrentGenerationsPerMember: 1,
    };
    const reservePromiseA = reserveBudget(prisma, clock, reservationParamsA);
    const reservePromiseB = reserveBudget(prisma, clock, reservationParamsB);

    let waitingPidCount = 0;
    try {
      // Poll pg_locks joined against pg_stat_activity, scoped to THIS test database (pg_locks is
      // server-wide — a sibling worktree or another session's tests running against a different
      // database on the same Postgres server could otherwise add a foreign waiter, which would make
      // the ">= 2" check below pass without both A and B actually being blocked, silently
      // undermining the "deterministic by construction" property this test exists for). Scoping is
      // done via pg_stat_activity.datname, NOT pg_locks.database — B's wait on A's already-held
      // UsageBudget row lock shows up as a `transactionid`-classed lock with a NULL `database`
      // column, so filtering on pg_locks.database directly would miss exactly the waiter this test
      // most needs to see.
      //
      // Run as plain, non-transactional queries on the shared `prisma` client, not from inside any
      // transaction of this test's own: pg_stat_activity's view may be snapshotted per-transaction
      // in Postgres (not independently verified against the docs for this exact join — stated as a
      // caveat, not a confirmed fact), so polling from inside a held transaction could risk seeing a
      // stale snapshot and never observing the second waiter. Autocommit queries sidestep the
      // question entirely, at negligible cost.
      //
      // Real wall-clock (Date.now()/real setTimeout) use here, instead of this project's usual
      // injected-Clock rule, is a deliberate, safe exception, not an oversight: a ManualClock cannot
      // drive real Postgres lock-wait scheduling, this loop exits on an observed condition (2
      // waiting pids) rather than running for a fixed duration, and the 3s deadline below is only a
      // fail-loud upper bound — it is never load-bearing for this test's pass/fail outcome.
      const pollDeadline = Date.now() + 3_000;
      while (Date.now() < pollDeadline) {
        const rows = await prisma.$queryRaw<{ count: bigint }[]>`
          SELECT count(DISTINCT l.pid) AS count
          FROM pg_locks l
          WHERE NOT l.granted
            AND l.pid IN (SELECT pid FROM pg_stat_activity WHERE datname = current_database())
        `;
        waitingPidCount = Number(rows[0]?.count ?? 0n);
        if (waitingPidCount >= 2) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      // Setup sanity check: this test is only valid evidence if it actually got both calls into a
      // blocked state before proceeding — otherwise a timeout here would silently degrade this test
      // back into a probabilistic one.
      expect(waitingPidCount).toBeGreaterThanOrEqual(2);
    } finally {
      // Always release this test's own lock and let every promise it started settle, even if the
      // poll above timed out or threw — otherwise the SHARE lock stays held for up to the
      // transaction's 10s timeout, the NEXT test's resetTestDb() TRUNCATE blocks behind it, and the
      // abandoned reservePromiseA/B calls reject later as unhandled rejections misattributed to
      // whichever test happens to be running by then: one failure here would cascade into others.
      releaseGenerationTableLock();
      await Promise.allSettled([lockTxDone, reservePromiseA, reservePromiseB]);
    }

    const [resultA, resultB] = await Promise.all([reservePromiseA, reservePromiseB]);

    const results = [resultA, resultB];
    const succeeded = results.filter((r) => 'generationId' in r);
    const rejected = results.filter((r) => 'rejected' in r);
    expect(succeeded).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toEqual({ rejected: true, reason: 'member_concurrency_limit' });
  });

  /**
   * Cross-member GLOBAL-budget-sum regression test — added per an independent re-review of this
   * task (see task-11-report.md's "Fix pass: deterministic cross-member GLOBAL-budget-sum
   * regression test" section for the full writeup). Every test above this one, including the
   * deterministic one directly above, exercises the SAME-member race (the per-member-concurrency
   * check). None of them exercise the actual reason `reserveBudget` locks the single GLOBAL
   * `UsageBudget` row instead of a per-member row: making the cross-member GLOBAL-budget-SUM check
   * race-free. A per-member lock would still correctly serialize two reservations from the SAME
   * member (as every test above proves) while doing nothing to stop two DIFFERENT members'
   * concurrent reservations from together exceeding the GLOBAL budget even though neither alone
   * would — which is exactly the scenario this test constructs.
   *
   * Setup deliberately isolates the GLOBAL-budget-sum check from the other two checks that could
   * otherwise also reject one of these calls: both members (`userA`, `userB`) get ample MEMBER-level
   * budget headroom (1_000_000n each) and a high `maxConcurrentGenerationsPerMember` (10), so neither
   * the member-budget check nor the member-concurrency check (already covered by the tests above) can
   * reject either call on its own — only the GLOBAL budget can. The GLOBAL limit (150) is sized so two
   * concurrent reservations of 100 each together exceed it (200 > 150) but neither alone does
   * (100 <= 150).
   *
   * Uses the exact same deterministic synchronization mechanism as the SAME-member test above
   * (`LOCK TABLE "Generation" IN SHARE MODE` + polling `pg_locks`/`pg_stat_activity` for 2 waiting
   * backend pids, released once both are observed waiting) — see that test's doc comment for the
   * full mechanism writeup, not repeated verbatim here. The only structural difference is WHO is
   * racing (two different members instead of one member racing itself) and WHICH check the race
   * targets (the GLOBAL budget sum instead of the member concurrency count) — which is exactly the
   * point: it proves the GLOBAL row lock, not a per-member lock, is load-bearing for the
   * cross-member invariant.
   *
   * Verified empirically while writing this test (10 runs each way, not a single run extrapolated —
   * see task-11-report.md for the exact commands and output):
   *   - GLOBAL lock's `SELECT ... FOR UPDATE` statement commented out entirely: 10/10 failures (both
   *     reservations succeeded, overspending the GLOBAL budget).
   *   - GLOBAL lock restored: 10/10 passes.
   *   - GLOBAL lock moved to the MEMBER's own `UsageBudget` row (`SELECT ... FOR UPDATE` on
   *     `scope = 'MEMBER' AND "userId" = ...` instead of `scope = 'GLOBAL'`) — the specific
   *     regression this finding is about, not just "lock removed": the SAME-member test directly
   *     above still PASSED 10/10 (a per-member lock still correctly serializes two reservations from
   *     the same member), while THIS test FAILED 10/10 (a per-member lock does nothing to serialize
   *     two DIFFERENT members against each other, so both read a GLOBAL spend of 0 and both
   *     succeeded, overspending the GLOBAL budget). That contrast — one test green, the other red,
   *     against the exact same mutation — is the evidence this gap is actually closed, not just that
   *     "some test fails when the lock is touched."
   */
  it('two concurrent reservations for DIFFERENT members: exactly one succeeds when the sum would exceed the GLOBAL budget', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);

    const { assistant, version } = await createPublishedAssistant(
      prisma,
      `cross-member-assistant-${Math.random().toString(36).slice(2)}`,
    );
    // GLOBAL limit of 150: two concurrent reservations of 100 each together exceed it (200 > 150),
    // but neither alone does (100 <= 150) — this isolates the GLOBAL-sum check specifically.
    await seedGlobalBudget(prisma, 150n);

    const userA = await createMember(prisma, `member-a-${Math.random().toString(36).slice(2)}@example.com`);
    const userB = await createMember(prisma, `member-b-${Math.random().toString(36).slice(2)}@example.com`);
    // Ample MEMBER-level headroom for both — the member-budget check must never be what rejects
    // either call here; only the GLOBAL-sum check should.
    await seedMemberBudget(prisma, userA, 1_000_000n);
    await seedMemberBudget(prisma, userB, 1_000_000n);
    const conversationA = await createConversationFor(prisma, userA, assistant.id, version.id);
    const conversationB = await createConversationFor(prisma, userB, assistant.id, version.id);

    let releaseGenerationTableLock: () => void = () => {};
    const generationTableLockHeld = new Promise<void>((resolve) => {
      releaseGenerationTableLock = resolve;
    });
    // Same mechanism as the SAME-member deterministic test above: a dedicated interactive
    // transaction holding `LOCK TABLE "Generation" IN SHARE MODE`, under this test's own control.
    const lockTxDone = prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe('LOCK TABLE "Generation" IN SHARE MODE');
        await generationTableLockHeld;
      },
      { timeout: 10_000 },
    );

    const reservationParamsA = {
      userId: userA,
      conversationId: conversationA,
      idempotencyKey: 'cross-member-a',
      assistantVersionId: version.id,
      provider: 'mock',
      model: 'mock-default',
      estimatedMaxCostMicros: 100n,
      // High enough that the member-concurrency check never fires — this test isolates the GLOBAL
      // budget-sum check, not the concurrency-count check the tests above already cover.
      maxConcurrentGenerationsPerMember: 10,
    };
    const reservationParamsB = {
      userId: userB,
      conversationId: conversationB,
      idempotencyKey: 'cross-member-b',
      assistantVersionId: version.id,
      provider: 'mock',
      model: 'mock-default',
      estimatedMaxCostMicros: 100n,
      maxConcurrentGenerationsPerMember: 10,
    };
    const reservePromiseA = reserveBudget(prisma, clock, reservationParamsA);
    const reservePromiseB = reserveBudget(prisma, clock, reservationParamsB);

    let waitingPidCount = 0;
    try {
      // Same poll loop as the SAME-member deterministic test above — plain, non-transactional
      // queries on the shared `prisma` client, scoped to this test database via
      // pg_stat_activity.datname, bounded by a 3-second deadline so a broken setup fails loudly
      // instead of hanging. Real wall-clock (Date.now()/real setTimeout) use here is the same
      // deliberate, safe exception to this project's usual Clock-injection rule documented on the
      // SAME-member test above: a ManualClock cannot drive real Postgres lock-wait scheduling, this
      // loop exits on an observed condition (2 waiting pids) rather than a fixed duration, and the
      // deadline is only a fail-loud upper bound, never load-bearing for this test's pass/fail
      // outcome.
      const pollDeadline = Date.now() + 3_000;
      while (Date.now() < pollDeadline) {
        const rows = await prisma.$queryRaw<{ count: bigint }[]>`
          SELECT count(DISTINCT l.pid) AS count
          FROM pg_locks l
          WHERE NOT l.granted
            AND l.pid IN (SELECT pid FROM pg_stat_activity WHERE datname = current_database())
        `;
        waitingPidCount = Number(rows[0]?.count ?? 0n);
        if (waitingPidCount >= 2) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waitingPidCount).toBeGreaterThanOrEqual(2);
    } finally {
      // Always release this test's own lock and let every promise it started settle, even if the
      // poll above timed out or threw — same cleanup discipline as the SAME-member test above, for
      // the same reason: otherwise the SHARE lock stays held for up to its 10s transaction timeout,
      // the NEXT test's resetTestDb() TRUNCATE blocks behind it, and the abandoned reservation
      // promises reject later as unhandled rejections misattributed to whichever test is running by
      // then.
      releaseGenerationTableLock();
      await Promise.allSettled([lockTxDone, reservePromiseA, reservePromiseB]);
    }

    const [resultA, resultB] = await Promise.all([reservePromiseA, reservePromiseB]);

    const results = [resultA, resultB];
    const succeeded = results.filter((r) => 'generationId' in r);
    const rejected = results.filter((r) => 'rejected' in r);
    expect(succeeded).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toEqual({ rejected: true, reason: 'global_budget_exceeded' });

    // Direct evidence of no overspend (not just a count of outcomes): the sum of reservedAmountMicros
    // across all OPEN reservations for this period never exceeds the GLOBAL limit of 150 — exactly
    // one reservation of 100 went through, not two.
    const openReservationSum = await prisma.usageReservation.aggregate({
      where: { status: 'OPEN', periodMonth: CURRENT_PERIOD },
      _sum: { reservedAmountMicros: true },
    });
    expect(openReservationSum._sum.reservedAmountMicros).toBe(100n);
  });

  it('replaying the same (conversationId, idempotencyKey) pair returns the existing generation id instead of a rejection, while the original is still RESERVED', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);
    const { userId, assistantId, assistantVersionId } = await setupBasicFixture(prisma);
    await seedMemberBudget(prisma, userId, 1_000_000n);
    const conversationId = await createConversationFor(prisma, userId, assistantId, assistantVersionId);

    const params = {
      userId,
      conversationId,
      idempotencyKey: 'replay-key',
      assistantVersionId,
      provider: 'mock',
      model: 'mock-default',
      estimatedMaxCostMicros: 100n,
      maxConcurrentGenerationsPerMember: 10,
    };

    const first = await reserveBudget(prisma, clock, params);
    expect(first).toHaveProperty('generationId');
    const firstGenerationId = (first as { generationId: string }).generationId;

    // The original generation is left RESERVED (not settled) — a replay must be detected as
    // idempotent regardless of the original's current state.
    const replay = await reserveBudget(prisma, clock, params);
    expect(replay).toEqual({ generationId: firstGenerationId });

    // No second Generation/UsageReservation row was created for the replay.
    const generationCount = await prisma.generation.count();
    expect(generationCount).toBe(1);
    const reservationCount = await prisma.usageReservation.count();
    expect(reservationCount).toBe(1);
  });

  /**
   * The previous version of this test used `maxConcurrentGenerationsPerMember: 10` to avoid
   * tripping the member-concurrency check, which hid a real bug: under the spec DEFAULT of 1
   * concurrent generation per member, a client retrying its own in-flight request (the realistic
   * case this feature exists for — a dropped response, a double-click) would see its own original
   * RESERVED generation counted against its OWN concurrency limit and get rejected with
   * 'member_concurrency_limit' instead of being treated as idempotent. The fix: the idempotency
   * lookup happens BEFORE any budget/concurrency check, not only as a fallback when the insert's
   * unique constraint fires.
   */
  it('a sequential replay under the spec-default maxConcurrentGenerationsPerMember: 1, while the original is still RESERVED, returns the same id — not member_concurrency_limit', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);
    const { userId, assistantId, assistantVersionId } = await setupBasicFixture(prisma);
    await seedMemberBudget(prisma, userId, 1_000_000n);
    const conversationId = await createConversationFor(prisma, userId, assistantId, assistantVersionId);

    const params = {
      userId,
      conversationId,
      idempotencyKey: 'replay-key-spec-default',
      assistantVersionId,
      provider: 'mock',
      model: 'mock-default',
      estimatedMaxCostMicros: 100n,
      maxConcurrentGenerationsPerMember: 1,
    };

    const first = await reserveBudget(prisma, clock, params);
    expect(first).toHaveProperty('generationId');
    const firstGenerationId = (first as { generationId: string }).generationId;

    const replay = await reserveBudget(prisma, clock, params);
    expect(replay).toEqual({ generationId: firstGenerationId });
  });

  it('a concurrent (Promise.all) replay of the same request, with maxConcurrentGenerationsPerMember: 1, has both calls return the same id and creates exactly one Generation/UsageReservation pair', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);
    const { userId, assistantId, assistantVersionId } = await setupBasicFixture(prisma);
    await seedMemberBudget(prisma, userId, 1_000_000n);
    const conversationId = await createConversationFor(prisma, userId, assistantId, assistantVersionId);

    const params = {
      userId,
      conversationId,
      idempotencyKey: 'concurrent-replay-key',
      assistantVersionId,
      provider: 'mock',
      model: 'mock-default',
      estimatedMaxCostMicros: 100n,
      maxConcurrentGenerationsPerMember: 1,
    };

    const [resultA, resultB] = await Promise.all([
      reserveBudget(prisma, clock, params),
      reserveBudget(prisma, clock, params),
    ]);

    expect(resultA).toHaveProperty('generationId');
    expect(resultB).toEqual(resultA);

    const generationCount = await prisma.generation.count();
    expect(generationCount).toBe(1);
    const reservationCount = await prisma.usageReservation.count();
    expect(reservationCount).toBe(1);
  });

  it('a replay returns the existing generation id even when the member budget is now nearly exhausted (would reject a brand-new reservation)', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);
    const { userId, assistantId, assistantVersionId } = await setupBasicFixture(prisma);
    // Budget just barely covers the original reservation — a second, NEW reservation at the same
    // amount would be rejected.
    await seedMemberBudget(prisma, userId, 100n);
    const conversationId = await createConversationFor(prisma, userId, assistantId, assistantVersionId);

    const params = {
      userId,
      conversationId,
      idempotencyKey: 'replay-key-tight-budget',
      assistantVersionId,
      provider: 'mock',
      model: 'mock-default',
      estimatedMaxCostMicros: 100n,
      maxConcurrentGenerationsPerMember: 10,
    };

    const first = await reserveBudget(prisma, clock, params);
    expect(first).toHaveProperty('generationId');
    const firstGenerationId = (first as { generationId: string }).generationId;

    // Sanity check: a genuinely NEW reservation at this point would indeed be rejected.
    const newAttempt = await reserveBudget(prisma, clock, { ...params, idempotencyKey: 'a-different-key' });
    expect(newAttempt).toEqual({ rejected: true, reason: 'member_budget_exceeded' });

    // But the replay of the ORIGINAL request must still succeed, unaffected by the budget already
    // being fully consumed by that same original reservation.
    const replay = await reserveBudget(prisma, clock, params);
    expect(replay).toEqual({ generationId: firstGenerationId });
  });

  /**
   * IDOR-class regression test (found via review): the idempotency pre-check originally matched
   * only on (conversationId, idempotencyKey), NOT userId. A caller supplying ANOTHER user's
   * conversationId together with that other user's idempotencyKey (a scenario a route-layer
   * ownership check — Task 9's getConversationForUser pattern — should reject before ever reaching
   * this function, but defense-in-depth per that same task's "don't remove the scoping" posture)
   * would have this pre-check return THAT OTHER USER's generationId. Scoping the lookup by userId
   * too closes this.
   */
  it('a replay lookup scoped to a DIFFERENT userId than the one that created the original generation does not leak that generation\'s id', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);
    const { userId: userA, assistantId, assistantVersionId } = await setupBasicFixture(prisma);
    await seedMemberBudget(prisma, userA, 1_000_000n);
    const conversationId = await createConversationFor(prisma, userA, assistantId, assistantVersionId);
    const userB = await createMember(prisma, `member-b-${Math.random().toString(36).slice(2)}@example.com`);

    const paramsA = {
      userId: userA,
      conversationId,
      idempotencyKey: 'shared-key',
      assistantVersionId,
      provider: 'mock',
      model: 'mock-default',
      estimatedMaxCostMicros: 100n,
      maxConcurrentGenerationsPerMember: 10,
    };
    const firstA = await reserveBudget(prisma, clock, paramsA);
    expect(firstA).toHaveProperty('generationId');
    const firstAGenerationId = (firstA as { generationId: string }).generationId;

    // Settle A's generation out of RESERVED/RUNNING first. With it still RESERVED, userB's insert
    // below could violate EITHER the per-conversation partial index OR the @@unique(conversationId,
    // idempotencyKey) constraint (both would match), and WHICH one Postgres reports is not a
    // documented guarantee (see task-11-report.md's "both-could-match" probe finding) — that would
    // make this test's outcome nondeterministic. Cancelling A's generation first removes the
    // partial index as a possible match, leaving ONLY the @@unique constraint able to fire, so this
    // test deterministically exercises the userId-scoped defensive branch in the catch block, not
    // whichever constraint Postgres happens to check first.
    await prisma.generation.update({ where: { id: firstAGenerationId }, data: { status: 'CANCELLED' } });

    // userB calls with A's conversationId and A's exact idempotencyKey. userB's own user-scoped
    // pre-check finds nothing (A's row has userId: userA), so the insert is attempted and collides
    // with the @@unique constraint (which is NOT userId-scoped); the defensive catch-block lookup
    // is ALSO userId-scoped and finds nothing either, so it rethrows the raw P2002 rather than ever
    // handing back A's generationId.
    await expect(reserveBudget(prisma, clock, { ...paramsA, userId: userB })).rejects.toThrow();

    // Confirm no new Generation row was created for userB, and A's original is untouched.
    const generationCount = await prisma.generation.count();
    expect(generationCount).toBe(1);
  });
});

describe('settleGeneration', () => {
  async function reserveAndSeedPrice(
    prisma: PrismaClient,
    clock: ManualClock,
    opts: { reservedAmountMicros?: bigint } = {},
  ) {
    const { userId, assistantId, assistantVersionId } = await setupBasicFixture(prisma);
    await seedMemberBudget(prisma, userId, 1_000_000n);
    const conversationId = await createConversationFor(prisma, userId, assistantId, assistantVersionId);

    const result = await reserveBudget(prisma, clock, {
      userId,
      conversationId,
      idempotencyKey: 'settle-key',
      assistantVersionId,
      provider: 'mock',
      model: 'mock-default',
      estimatedMaxCostMicros: opts.reservedAmountMicros ?? 10_000n,
      maxConcurrentGenerationsPerMember: 10,
    });
    expect(result).toHaveProperty('generationId');
    return { generationId: (result as { generationId: string }).generationId, userId };
  }

  it('computes actual cost from the current ModelPrice row and marks the reservation RELEASED', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);
    const { generationId } = await reserveAndSeedPrice(prisma, clock);

    await prisma.modelPrice.create({
      data: {
        provider: 'mock',
        model: 'mock-default',
        inputPricePerMillionMicros: 2_000_000n,
        cachedInputPricePerMillionMicros: 500_000n,
        outputPricePerMillionMicros: 8_000_000n,
        validFrom: new Date('2026-01-01T00:00:00.000Z'),
      },
    });

    await settleGeneration(prisma, clock, {
      generationId,
      status: 'COMPLETED',
      actualInputTokens: 1000,
      actualCachedInputTokens: 200,
      actualOutputTokens: 300,
      providerRequestId: 'req-123',
    });

    // regular input: (1000-200)*2_000_000/1_000_000 = 1600
    // cached: 200*500_000/1_000_000 = 100
    // output: 300*8_000_000/1_000_000 = 2400
    // total = 4100
    const expectedCost = 4_100n;

    const generation = await prisma.generation.findUnique({ where: { id: generationId } });
    expect(generation?.status).toBe('COMPLETED');
    expect(generation?.estimatedCostMicros).toBe(expectedCost);
    expect(generation?.inputTokens).toBe(1000);
    expect(generation?.cachedInputTokens).toBe(200);
    expect(generation?.outputTokens).toBe(300);
    expect(generation?.providerRequestId).toBe('req-123');
    expect(generation?.completedAt).not.toBeNull();

    const reservation = await prisma.usageReservation.findUnique({ where: { generationId } });
    expect(reservation?.status).toBe('RELEASED');
    expect(reservation?.releasedAt).not.toBeNull();

    const usageRecord = await prisma.usageRecord.findUnique({ where: { generationId } });
    expect(usageRecord?.costMicros).toBe(expectedCost);
    expect(usageRecord?.inputTokens).toBe(1000);
    expect(usageRecord?.outputTokens).toBe(300);
  });

  it('charges the full reserved amount when actual usage is missing (conservative handling of an unknown provider outcome)', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);
    const { generationId } = await reserveAndSeedPrice(prisma, clock, { reservedAmountMicros: 777n });

    await settleGeneration(prisma, clock, {
      generationId,
      status: 'FAILED',
    });

    const generation = await prisma.generation.findUnique({ where: { id: generationId } });
    expect(generation?.status).toBe('FAILED');
    expect(generation?.estimatedCostMicros).toBe(777n);

    const usageRecord = await prisma.usageRecord.findUnique({ where: { generationId } });
    expect(usageRecord).not.toBeNull();
    expect(usageRecord?.costMicros).toBe(777n);

    const reservation = await prisma.usageReservation.findUnique({ where: { generationId } });
    expect(reservation?.status).toBe('RELEASED');
  });

  it('uses the ModelPrice row valid at the time of settlement, not an expired one', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);
    const { generationId } = await reserveAndSeedPrice(prisma, clock);

    await prisma.modelPrice.create({
      data: {
        provider: 'mock',
        model: 'mock-default',
        inputPricePerMillionMicros: 1_000_000n,
        cachedInputPricePerMillionMicros: 1_000_000n,
        outputPricePerMillionMicros: 1_000_000n,
        validFrom: new Date('2025-01-01T00:00:00.000Z'),
        validTo: new Date('2026-06-01T00:00:00.000Z'),
      },
    });
    await prisma.modelPrice.create({
      data: {
        provider: 'mock',
        model: 'mock-default',
        inputPricePerMillionMicros: 3_000_000n,
        cachedInputPricePerMillionMicros: 3_000_000n,
        outputPricePerMillionMicros: 3_000_000n,
        validFrom: new Date('2026-06-01T00:00:00.000Z'),
      },
    });

    clock.set(new Date('2026-07-01T00:00:00.000Z'));
    await settleGeneration(prisma, clock, {
      generationId,
      status: 'COMPLETED',
      actualInputTokens: 1000,
      actualOutputTokens: 0,
    });

    // 1000 tokens * 3_000_000 / 1_000_000 = 3000 — only possible if the second (current) row was used.
    const generation = await prisma.generation.findUnique({ where: { id: generationId } });
    expect(generation?.estimatedCostMicros).toBe(3_000n);
  });

  it('does not charge cached tokens as free when the ModelPrice row has no cached price configured', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);
    const { generationId } = await reserveAndSeedPrice(prisma, clock);

    await prisma.modelPrice.create({
      data: {
        provider: 'mock',
        model: 'mock-default',
        inputPricePerMillionMicros: 2_000_000n,
        cachedInputPricePerMillionMicros: null,
        outputPricePerMillionMicros: 1_000_000n,
        validFrom: new Date('2026-01-01T00:00:00.000Z'),
      },
    });

    await settleGeneration(prisma, clock, {
      generationId,
      status: 'COMPLETED',
      actualInputTokens: 1000,
      actualCachedInputTokens: 400,
      actualOutputTokens: 0,
    });

    // No cached price configured: all 1000 input tokens (including the 400 "cached" ones) are
    // billed at the regular input price, never free: (1000-400)*2 + 400*2 = 2000 micros.
    const generation = await prisma.generation.findUnique({ where: { id: generationId } });
    expect(generation?.estimatedCostMicros).toBe(2_000n);
  });

  it('charges the full reserved amount (not zero) when only ONE of actualInputTokens/actualOutputTokens is reported — a partial usage report is treated as unknown, not as "the rest is free"', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);
    const { generationId } = await reserveAndSeedPrice(prisma, clock, { reservedAmountMicros: 555n });

    await prisma.modelPrice.create({
      data: {
        provider: 'mock',
        model: 'mock-default',
        inputPricePerMillionMicros: 2_000_000n,
        outputPricePerMillionMicros: 2_000_000n,
        validFrom: new Date('2026-01-01T00:00:00.000Z'),
      },
    });

    // actualOutputTokens reported, actualInputTokens NOT reported — must not silently treat the
    // missing input as 0 tokens (which would under-charge); the whole usage report is unknown.
    await settleGeneration(prisma, clock, {
      generationId,
      status: 'COMPLETED',
      actualOutputTokens: 1000,
    });

    const generation = await prisma.generation.findUnique({ where: { id: generationId } });
    expect(generation?.estimatedCostMicros).toBe(555n);
  });

  it('charges the full reserved amount when actual tokens are known but no ModelPrice row exists for this (provider, model) at settlement time', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);
    const { generationId } = await reserveAndSeedPrice(prisma, clock, { reservedAmountMicros: 321n });
    // Deliberately no ModelPrice row seeded.

    await settleGeneration(prisma, clock, {
      generationId,
      status: 'COMPLETED',
      actualInputTokens: 500,
      actualOutputTokens: 500,
    });

    const generation = await prisma.generation.findUnique({ where: { id: generationId } });
    expect(generation?.estimatedCostMicros).toBe(321n);
  });

  it('creates no UsageRecord for a CANCELLED generation with explicit zero actual usage, but still releases the reservation', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);
    const { generationId } = await reserveAndSeedPrice(prisma, clock);
    await prisma.modelPrice.create({
      data: {
        provider: 'mock',
        model: 'mock-default',
        inputPricePerMillionMicros: 2_000_000n,
        outputPricePerMillionMicros: 2_000_000n,
        validFrom: new Date('2026-01-01T00:00:00.000Z'),
      },
    });

    await settleGeneration(prisma, clock, {
      generationId,
      status: 'CANCELLED',
      actualInputTokens: 0,
      actualOutputTokens: 0,
    });

    const generation = await prisma.generation.findUnique({ where: { id: generationId } });
    expect(generation?.status).toBe('CANCELLED');
    expect(generation?.estimatedCostMicros).toBe(0n);

    const usageRecord = await prisma.usageRecord.findUnique({ where: { generationId } });
    expect(usageRecord).toBeNull();

    const reservation = await prisma.usageReservation.findUnique({ where: { generationId } });
    expect(reservation?.status).toBe('RELEASED');
  });

  /**
   * Without a guard, settling the same generation twice would either crash on a raw P2002 from
   * UsageRecord.generationId (if the first settle created one), or — if the first settle created
   * none (e.g. CANCELLED + zero usage) — silently record a second charge against an
   * already-RELEASED reservation and overwrite its terminal status. Found via code review, not an
   * initially-written test — reproduced here first (TDD-for-a-bug: this test must fail against the
   * unguarded implementation before the fix lands), per the bug-fixing discipline this project
   * follows.
   */
  it('settling an already-settled generation a second time throws, and the first settlement is left untouched', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);
    const { generationId } = await reserveAndSeedPrice(prisma, clock, { reservedAmountMicros: 999n });

    await settleGeneration(prisma, clock, { generationId, status: 'COMPLETED', actualInputTokens: 0, actualOutputTokens: 0 });

    await expect(
      settleGeneration(prisma, clock, { generationId, status: 'FAILED', actualInputTokens: 0, actualOutputTokens: 0 }),
    ).rejects.toBeInstanceOf(GenerationAlreadySettledError);

    const generation = await prisma.generation.findUnique({ where: { id: generationId } });
    expect(generation?.status).toBe('COMPLETED'); // unchanged by the second (rejected) call

    const usageRecordCount = await prisma.usageRecord.count({ where: { generationId } });
    expect(usageRecordCount).toBe(1);
  });

  /**
   * Distinct from the "second call throws" test above: there, the SECOND call's own attempted
   * UsageRecord insert happens to collide with the FIRST's (both nonzero cost), which is what
   * actually produces the throw today. This test removes that incidental protection: the FIRST
   * settle creates NO UsageRecord at all (CANCELLED + zero usage), so a naive
   * re-settle-without-a-guard would succeed a second time with no error and silently overwrite the
   * terminal status — the double-settle guard must not rely on a UsageRecord having been created.
   */
  it('settling an already-settled generation a second time throws even when the FIRST settlement created no UsageRecord at all', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);
    const { generationId } = await reserveAndSeedPrice(prisma, clock);
    await prisma.modelPrice.create({
      data: {
        provider: 'mock',
        model: 'mock-default',
        inputPricePerMillionMicros: 2_000_000n,
        outputPricePerMillionMicros: 2_000_000n,
        validFrom: new Date('2026-01-01T00:00:00.000Z'),
      },
    });

    await settleGeneration(prisma, clock, {
      generationId,
      status: 'CANCELLED',
      actualInputTokens: 0,
      actualOutputTokens: 0,
    });
    const usageRecordCountAfterFirst = await prisma.usageRecord.count({ where: { generationId } });
    expect(usageRecordCountAfterFirst).toBe(0); // confirms this test exercises the no-UsageRecord path

    await expect(
      settleGeneration(prisma, clock, {
        generationId,
        status: 'FAILED',
        actualInputTokens: 0,
        actualOutputTokens: 0,
      }),
    ).rejects.toBeInstanceOf(GenerationAlreadySettledError);

    const generation = await prisma.generation.findUnique({ where: { id: generationId } });
    expect(generation?.status).toBe('CANCELLED'); // unchanged by the second (rejected) call
  });

  /**
   * Regression test added during a fix pass to settleGeneration's statement ordering (see
   * task-11-report.md's "Fix pass" section). Reordering the atomic double-settle claim
   * (`tx.usageReservation.updateMany({ where: { generationId, status: 'OPEN' }, ... })`) to run
   * before the periodMonth lookup, so it is genuinely the transaction's first statement, had a side
   * effect: for a generationId that doesn't exist AT ALL, the updateMany's WHERE clause also
   * matches 0 rows — exactly the same as for an already-settled generation — so a naive reorder
   * would make this function throw GenerationAlreadySettledError for a nonexistent id too, instead
   * of the not-found error the OLD ordering produced (a leading `findUniqueOrThrow` that fails with
   * Prisma's own P2025 for a missing row). Conflating "never existed" with "already settled"
   * matters: Task 12 may choose to silently ignore GenerationAlreadySettledError (a benign
   * double-settle race) — doing the same for a bogus/nonexistent id would swallow what should be a
   * loud bug (a caller passing an id that was never reserved) instead.
   */
  it('settling a generationId that does not exist at all throws a not-found error, not GenerationAlreadySettledError', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);

    const settlePromise = settleGeneration(prisma, clock, {
      generationId: 'does-not-exist-at-all',
      status: 'CANCELLED',
      actualInputTokens: 0,
      actualOutputTokens: 0,
    });

    await expect(settlePromise).rejects.not.toBeInstanceOf(GenerationAlreadySettledError);
    await expect(settlePromise).rejects.toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    await expect(settlePromise).rejects.toMatchObject({ code: 'P2025' });
  });

  /**
   * Deliberately seeds a ModelPrice row and gives the CANCELLED side explicit ZERO actual tokens,
   * so that side computes a genuinely zero cost and creates NO UsageRecord either way it loses or
   * wins the race. Without this, both concurrent calls would fall back to charging the full
   * (nonzero) reservedAmountMicros (no ModelPrice = conservative fallback) and BOTH would attempt a
   * UsageRecord insert — meaning the loser's rejection would come from the incidental
   * `UsageRecord.generationId` unique constraint instead of the double-settle guard this test is
   * meant to exercise, and would pass identically with the guard deleted (caught via review before
   * this test was trusted — see task-11-report.md's "Mutation 4" for the proof).
   */
  it('two concurrent settleGeneration calls (COMPLETED vs CANCELLED, CANCELLED side computing zero real cost) for the same generation: exactly one wins with GenerationAlreadySettledError, exactly one UsageRecord exists', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);
    const { generationId } = await reserveAndSeedPrice(prisma, clock, { reservedAmountMicros: 1_234n });
    await prisma.modelPrice.create({
      data: {
        provider: 'mock',
        model: 'mock-default',
        inputPricePerMillionMicros: 2_000_000n,
        outputPricePerMillionMicros: 2_000_000n,
        validFrom: new Date('2026-01-01T00:00:00.000Z'),
      },
    });

    const results = await Promise.allSettled([
      settleGeneration(prisma, clock, { generationId, status: 'COMPLETED', actualInputTokens: 10, actualOutputTokens: 10 }),
      settleGeneration(prisma, clock, { generationId, status: 'CANCELLED', actualInputTokens: 0, actualOutputTokens: 0 }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBeInstanceOf(GenerationAlreadySettledError);

    // Whichever side wins determines whether a UsageRecord exists: COMPLETED always creates one
    // (even at zero cost); CANCELLED with genuinely zero cost creates none. Either way, the loser
    // must contribute nothing — exactly ONE winner's outcome is what's on record, never both.
    const generation = await prisma.generation.findUnique({ where: { id: generationId } });
    const expectedUsageRecordCount = generation?.status === 'COMPLETED' ? 1 : 0;

    const usageRecordCount = await prisma.usageRecord.count({ where: { generationId } });
    expect(usageRecordCount).toBe(expectedUsageRecordCount);

    const reservation = await prisma.usageReservation.findUnique({ where: { generationId } });
    expect(reservation?.status).toBe('RELEASED');
  });
});

describe('reserveBudget: clock discipline (Global Constraint — no real clock reads in business logic)', () => {
  /**
   * Regression test for a Global Constraint violation found in review: reserveBudget computed
   * `periodMonth` from the injected Clock but left `Generation.createdAt`/
   * `UsageReservation.createdAt` to the schema's `@default(now())` (the REAL system clock). Under a
   * ManualClock set far from the real wall-clock time, checkRateLimit (rateLimitService.ts) — which
   * counts Generation.createdAt against ITS OWN clock.now() — would never see the just-reserved
   * generation fall inside its rate-limit windows, silently defeating rate limiting whenever a
   * caller uses a ManualClock (every test in this suite, and conceivably a replayed/backdated
   * request in production). This test uses a ManualClock far in the FUTURE relative to real
   * wall-clock time: if Generation.createdAt fell back to the real clock, its real-time value would
   * be EARLIER than checkRateLimit's minute-window start (computed from the same future
   * ManualClock), so it would fail the `createdAt >= windowStart` comparison and never be counted —
   * the bug manifests as a wrongly-ALLOWED request, not a crash, which is why a careless choice of
   * clock value (e.g. one in the past) would make this test pass even with the bug present.
   */
  it("a Generation created by reserveBudget under a ManualClock is counted by checkRateLimit's own clock.now() read, not the real wall clock", async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(new Date('2030-01-01T00:00:00.000Z')); // far from real "now"
    const { userId, assistantId, assistantVersionId } = await setupBasicFixture(prisma);
    await seedMemberBudget(prisma, userId, 1_000_000n);
    const conversationId = await createConversationFor(prisma, userId, assistantId, assistantVersionId);

    const result = await reserveBudget(prisma, clock, {
      userId,
      conversationId,
      idempotencyKey: 'clock-discipline-key',
      assistantVersionId,
      provider: 'mock',
      model: 'mock-default',
      estimatedMaxCostMicros: 100n,
      maxConcurrentGenerationsPerMember: 10,
    });
    expect(result).toHaveProperty('generationId');

    const rateLimitResult = await checkRateLimit(prisma, clock, {
      userId,
      perMinuteLimit: 1,
      perDayLimit: 1000,
      perMonthLimit: 1000,
    });
    expect(rateLimitResult.allowed).toBe(false);
  });
});
