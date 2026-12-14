import type { PrismaClient } from '@prisma/client';
import { beforeEach, describe, expect, it } from 'vitest';
import { ManualClock } from '../../lib/clock.js';
import { getTestPrisma, resetTestDb } from '../../test/testPrisma.js';
import { checkRateLimit } from './rateLimitService.js';

async function createMember(prisma: PrismaClient, email: string): Promise<string> {
  const user = await prisma.user.create({ data: { email, role: 'MEMBER', status: 'ACTIVE' } });
  return user.id;
}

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

/**
 * Writes a minimal Generation row directly (bypassing reserveBudget — rate-limit counting doesn't
 * care about budget state). `conversationId: null` so many rows can share the same idempotencyKey
 * without tripping Generation's unique constraints (Postgres treats each NULL as distinct).
 */
async function createGenerationAt(
  prisma: PrismaClient,
  opts: { userId: string; assistantVersionId: string; createdAt: Date },
): Promise<void> {
  await prisma.generation.create({
    data: {
      userId: opts.userId,
      assistantVersionId: opts.assistantVersionId,
      idempotencyKey: `key-${Math.random().toString(36).slice(2)}`,
      provider: 'mock',
      model: 'mock-default',
      status: 'COMPLETED',
      reservedAmountMicros: 100n,
      createdAt: opts.createdAt,
    },
  });
}

const DEFAULT_LIMITS = { perMinuteLimit: 5, perDayLimit: 100, perMonthLimit: 1000 };

beforeEach(async () => {
  await resetTestDb();
});

describe('checkRateLimit', () => {
  it('allows the first request within all windows', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(new Date('2026-03-15T12:00:00.000Z'));
    const userId = await createMember(prisma, 'member-1@example.com');

    const result = await checkRateLimit(prisma, clock, { userId, ...DEFAULT_LIMITS });
    expect(result).toEqual({ allowed: true });
  });

  it('rejects the 6th request within the same minute when perMinuteLimit is 5', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(new Date('2026-03-15T12:00:00.000Z'));
    const userId = await createMember(prisma, 'member-2@example.com');
    const { version } = await createPublishedAssistant(prisma, 'assistant-minute');

    for (let i = 0; i < 5; i += 1) {
      await createGenerationAt(prisma, {
        userId,
        assistantVersionId: version.id,
        createdAt: new Date(clock.now().getTime() - i * 1000),
      });
    }

    const result = await checkRateLimit(prisma, clock, { userId, ...DEFAULT_LIMITS, perMinuteLimit: 5 });
    expect(result.allowed).toBe(false);
  });

  it('does not reject at exactly perMinuteLimit prior requests (limit reached, not yet exceeded)', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(new Date('2026-03-15T12:00:00.000Z'));
    const userId = await createMember(prisma, 'member-2b@example.com');
    const { version } = await createPublishedAssistant(prisma, 'assistant-minute-b');

    for (let i = 0; i < 4; i += 1) {
      await createGenerationAt(prisma, {
        userId,
        assistantVersionId: version.id,
        createdAt: new Date(clock.now().getTime() - i * 1000),
      });
    }

    const result = await checkRateLimit(prisma, clock, { userId, ...DEFAULT_LIMITS, perMinuteLimit: 5 });
    expect(result).toEqual({ allowed: true });
  });

  it("does not count a Generation from yesterday against today's per-day limit", async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(new Date('2026-03-15T00:30:00.000Z'));
    const userId = await createMember(prisma, 'member-3@example.com');
    const { version } = await createPublishedAssistant(prisma, 'assistant-day');

    // 10 Generations yesterday (UTC) — should not count against today's perDayLimit of 5.
    for (let i = 0; i < 10; i += 1) {
      await createGenerationAt(prisma, {
        userId,
        assistantVersionId: version.id,
        createdAt: new Date('2026-03-14T23:00:00.000Z'),
      });
    }

    const result = await checkRateLimit(prisma, clock, {
      userId,
      perMinuteLimit: 1000,
      perDayLimit: 5,
      perMonthLimit: 1000,
    });
    expect(result).toEqual({ allowed: true });
  });

  it('rejects once perDayLimit is reached by Generations created earlier the same UTC day', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(new Date('2026-03-15T23:00:00.000Z'));
    const userId = await createMember(prisma, 'member-3b@example.com');
    const { version } = await createPublishedAssistant(prisma, 'assistant-day-b');

    for (let i = 0; i < 5; i += 1) {
      await createGenerationAt(prisma, {
        userId,
        assistantVersionId: version.id,
        createdAt: new Date('2026-03-15T01:00:00.000Z'),
      });
    }

    const result = await checkRateLimit(prisma, clock, {
      userId,
      perMinuteLimit: 1000,
      perDayLimit: 5,
      perMonthLimit: 1000,
    });
    expect(result.allowed).toBe(false);
  });

  it('resets correctly across a UTC month boundary', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(new Date('2026-04-01T00:05:00.000Z'));
    const userId = await createMember(prisma, 'member-4@example.com');
    const { version } = await createPublishedAssistant(prisma, 'assistant-month');

    // 50 Generations in the prior month — should not count against the new month's perMonthLimit.
    for (let i = 0; i < 50; i += 1) {
      await createGenerationAt(prisma, {
        userId,
        assistantVersionId: version.id,
        createdAt: new Date('2026-03-20T12:00:00.000Z'),
      });
    }

    const result = await checkRateLimit(prisma, clock, {
      userId,
      perMinuteLimit: 1000,
      perDayLimit: 1000,
      perMonthLimit: 10,
    });
    expect(result).toEqual({ allowed: true });
  });

  it('rejects once perMonthLimit is reached by Generations created earlier the same UTC month', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(new Date('2026-03-20T12:00:00.000Z'));
    const userId = await createMember(prisma, 'member-4b@example.com');
    const { version } = await createPublishedAssistant(prisma, 'assistant-month-b');

    for (let i = 0; i < 10; i += 1) {
      await createGenerationAt(prisma, {
        userId,
        assistantVersionId: version.id,
        createdAt: new Date('2026-03-02T12:00:00.000Z'),
      });
    }

    const result = await checkRateLimit(prisma, clock, {
      userId,
      perMinuteLimit: 1000,
      perDayLimit: 1000,
      perMonthLimit: 10,
    });
    expect(result.allowed).toBe(false);
  });
});
