import { afterAll, describe, expect, it } from 'vitest';
import { Prisma } from '@prisma/client';
import {
  _allApplicationTablesForTest,
  getTestPrisma,
  resetTestDb,
  validateTestDatabaseUrl,
} from './testPrisma.js';

const prisma = getTestPrisma();

afterAll(async () => {
  await prisma.$disconnect();
});

describe('validateTestDatabaseUrl', () => {
  it('returns the connection string when set', () => {
    expect(validateTestDatabaseUrl('postgresql://example/db')).toBe('postgresql://example/db');
  });

  it('throws a clear error when unset', () => {
    expect(() => validateTestDatabaseUrl(undefined)).toThrow(/DATABASE_URL_TEST is not set/);
  });

  it('throws a clear error for an empty string', () => {
    expect(() => validateTestDatabaseUrl('')).toThrow(/DATABASE_URL_TEST is not set/);
  });
});

describe('vitest.config.ts DATABASE_URL override', () => {
  it('forces this worker process to see DATABASE_URL equal to DATABASE_URL_TEST', () => {
    expect(process.env.DATABASE_URL_TEST).toBeTruthy();
    expect(process.env.DATABASE_URL).toBe(process.env.DATABASE_URL_TEST);
  });
});

describe('ALL_APPLICATION_TABLES drift guard', () => {
  it('exactly matches every Prisma model name (no more, no fewer)', () => {
    const modelNames = Object.values(Prisma.ModelName).toSorted();
    const tableNames = [..._allApplicationTablesForTest].toSorted();
    expect(tableNames).toEqual(modelNames);
  });
});

describe('resetTestDb', () => {
  it('empties every application table', async () => {
    // Deliberately writes fixture rows directly through getTestPrisma()
    // rather than importing prisma/seed.ts's runSeed(): that file lives
    // outside apps/api/tsconfig.json's `rootDir: "src"`, and importing it
    // from a file under src/ would break `pnpm --filter @dgta/api build`
    // (TS6059) without typecheck/lint ever catching it, since neither
    // tsconfig.typecheck.json nor the build tsconfig share that boundary.
    await resetTestDb();
    const user = await prisma.user.create({
      data: { email: 'reset-guard@dgta.example', role: 'ADMIN', status: 'ACTIVE' },
    });
    const assistant = await prisma.assistant.create({
      data: { slug: 'reset-guard-assistant', name: 'x', description: 'y' },
    });
    await prisma.assistantVersion.create({
      data: {
        assistantId: assistant.id,
        versionNumber: 1,
        systemPrompt: 'p',
        welcomeMessage: 'w',
        conversationStarters: [],
        provider: 'mock',
        model: 'mock-default',
        modelParameters: {},
        maxOutputTokens: 1,
      },
    });
    await prisma.usageBudget.create({
      data: { scope: 'MEMBER', userId: user.id, monthlyLimitMicros: 1n },
    });
    await prisma.appSettings.create({
      data: {
        id: 'singleton',
        branding: {},
        usageLimits: {},
        privacyNotices: {},
        enabledFeatures: {},
      },
    });

    const countsBeforeReset = await Promise.all([
      prisma.user.count(),
      prisma.assistant.count(),
      prisma.assistantVersion.count(),
      prisma.usageBudget.count(),
      prisma.appSettings.count(),
    ]);
    expect(countsBeforeReset.every((count) => count > 0)).toBe(true);

    await resetTestDb();

    const countsAfterReset = await Promise.all([
      prisma.user.count(),
      prisma.assistant.count(),
      prisma.assistantVersion.count(),
      prisma.usageBudget.count(),
      prisma.appSettings.count(),
    ]);
    expect(countsAfterReset).toEqual([0, 0, 0, 0, 0]);
  });
});
