import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getTestPrisma, resetTestDb } from '../src/test/testPrisma.js';
import { runSeed } from './seed.js';

// Brief deviation (Task 3, documented in task-3-report.md): the brief's literal
// seed.test.ts used `new PrismaClient()` against DATABASE_URL directly. Two
// things make that unusable as written:
//   1. Prisma 7 requires every PrismaClient to be constructed with a driver
//      adapter (see apps/api/prisma.config.ts) — a bare `new PrismaClient()`
//      throws immediately.
//   2. Running against DATABASE_URL (the dev database) instead of a disposable
//      test database violates this plan's own test-isolation rule.
// getTestPrisma()/resetTestDb() (apps/api/src/test/testPrisma.ts) are the
// convention this task establishes for every later DB-touching test to reuse.
const prisma = getTestPrisma();

beforeAll(async () => {
  await resetTestDb();
  await runSeed(prisma, { adminEmail: 'admin@dgta.example' });
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe('seed', () => {
  it('creates exactly one admin user with the configured email', async () => {
    const admins = await prisma.user.findMany({ where: { role: 'ADMIN' } });
    expect(admins).toHaveLength(1);
    expect(admins[0]?.email).toBe('admin@dgta.example');
    expect(admins[0]?.status).toBe('ACTIVE');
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

  it('normalizes a mixed-case/untrimmed INITIAL_ADMIN_EMAIL (Task 6: User.email lookups are always lowercased/trimmed)', async () => {
    // Deliberately a fresh runSeed call with a *different* casing/whitespace
    // of the same already-seeded address (see beforeAll above) — this must
    // update the existing admin row, not create a second one or throw a
    // unique-constraint error, and running it twice must stay idempotent.
    await runSeed(prisma, { adminEmail: '  Admin@DGTA.Example  ' });
    await runSeed(prisma, { adminEmail: '  Admin@DGTA.Example  ' });

    const admins = await prisma.user.findMany({ where: { role: 'ADMIN' } });
    expect(admins).toHaveLength(1);
    expect(admins[0]?.email).toBe('admin@dgta.example');
  });
});
