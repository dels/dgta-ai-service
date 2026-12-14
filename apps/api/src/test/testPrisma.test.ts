import { afterAll, describe, expect, it } from 'vitest';
import { Prisma } from '@prisma/client';
import { runSeed } from '../../prisma/seed.js';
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

describe('ALL_APPLICATION_TABLES drift guard', () => {
  it('exactly matches every Prisma model name (no more, no fewer)', () => {
    const modelNames = Object.values(Prisma.ModelName).toSorted();
    const tableNames = [..._allApplicationTablesForTest].toSorted();
    expect(tableNames).toEqual(modelNames);
  });
});

describe('resetTestDb', () => {
  it('empties every application table', async () => {
    await resetTestDb();
    await runSeed(prisma, { adminEmail: 'reset-guard@dgta.example' });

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
