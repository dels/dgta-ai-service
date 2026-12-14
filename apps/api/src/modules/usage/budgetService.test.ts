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
