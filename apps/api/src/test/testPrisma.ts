import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

/**
 * Every application table, in no particular order (TRUNCATE ... CASCADE
 * doesn't care about FK direction). Keep this in sync with
 * apps/api/prisma/schema.prisma — whenever a later task adds a model, add
 * its table name here too, or that table will silently survive
 * {@link resetTestDb} between test files and leak state across tests.
 * testPrisma.test.ts asserts this list exactly matches every Prisma model
 * name, so an omission here fails loudly instead of leaking silently.
 */
const ALL_APPLICATION_TABLES = [
  'Message',
  'Generation',
  'UsageRecord',
  'UsageReservation',
  'Conversation',
  'AssistantVersion',
  'Assistant',
  'KnowledgeDocumentVersion',
  'KnowledgeDocument',
  'KnowledgeBase',
  'MagicLinkToken',
  'Session',
  'Membership',
  'User',
  'UsageBudget',
  'ModelPrice',
  'AuditLog',
  'AppSettings',
  'BackgroundJob',
] as const;

/**
 * Pure validation extracted out of {@link getTestPrisma} so it's testable
 * without fighting that function's cached singleton (constructing a second
 * real PrismaClient per test would be wasteful, and the singleton can't be
 * reset between tests without exposing a test-only back door).
 *
 * Throws if `connectionString` is unset. Deliberately does NOT compare
 * against `DATABASE_URL` here — apps/api/vitest.config.ts enforces that
 * DATABASE_URL_TEST and DATABASE_URL differ, at config load, by comparing
 * the actual values in `.env`; it then deliberately sets DATABASE_URL equal
 * to DATABASE_URL_TEST for every test process (see that file's comment), so
 * repeating an inequality check against `process.env.DATABASE_URL` here
 * would always — incorrectly — fail inside a real test run.
 */
export function validateTestDatabaseUrl(connectionString: string | undefined): string {
  if (!connectionString) {
    throw new Error(
      'DATABASE_URL_TEST is not set. Tests must run against a dedicated test database, ' +
        'never against DATABASE_URL — see .env.example and apps/api/vitest.config.ts.',
    );
  }
  return connectionString;
}

let testPrisma: PrismaClient | undefined;

/**
 * Lazily-constructed singleton `PrismaClient`, connected via a driver
 * adapter (mandatory in Prisma 7 — see apps/api/prisma.config.ts) to
 * `DATABASE_URL_TEST`. Every DB-touching test in this app imports this
 * instead of constructing its own `PrismaClient` directly, and every later
 * task's DB tests reuse this same file rather than redefining the
 * convention.
 */
export function getTestPrisma(): PrismaClient {
  if (testPrisma) {
    return testPrisma;
  }

  const connectionString = validateTestDatabaseUrl(process.env.DATABASE_URL_TEST);
  const adapter = new PrismaPg({ connectionString });
  testPrisma = new PrismaClient({ adapter });
  return testPrisma;
}

/**
 * Truncates every application table in the test database in one statement.
 * This is a full wipe, not scoped deletes — simpler and fast enough at this
 * data volume — **provided** test files never run concurrently against this
 * same database: see `fileParallelism: false` in apps/api/vitest.config.ts.
 * Two test files calling this at the same time would stomp each other
 * (one's fixtures disappearing mid-assertion in the other).
 */
export async function resetTestDb(): Promise<void> {
  const tableList = ALL_APPLICATION_TABLES.map((table) => `"${table}"`).join(',');
  await getTestPrisma().$executeRawUnsafe(`TRUNCATE TABLE ${tableList} CASCADE`);
}

/** Exported only so testPrisma.test.ts can assert it stays in sync with the schema. */
export const _allApplicationTablesForTest = ALL_APPLICATION_TABLES;
