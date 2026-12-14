import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Vitest does not load the repo's .env file on its own (unlike the `dev`
// script's `--env-file` or prisma.config.ts's explicit load). Load it here
// so DATABASE_URL_TEST reaches test files via `test.env` below. An inline
// override (e.g. `DATABASE_URL_TEST=... vitest run`) still wins, since
// loadEnvFile never overwrites an already-set variable.
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRootEnvFile = path.resolve(here, '..', '..', '.env');

if (existsSync(repoRootEnvFile)) {
  process.loadEnvFile(repoRootEnvFile);
}

const databaseUrl = process.env.DATABASE_URL;
const databaseUrlTest = process.env.DATABASE_URL_TEST;

// Fail fast, at config load (before any test runs), if the two are the
// same — resetTestDb() TRUNCATEs every application table, so running it
// against the real dev database would be destructive. This is the primary
// guard; see also apps/api/src/test/testPrisma.ts's "must be set" check.
if (databaseUrlTest && databaseUrlTest === databaseUrl) {
  throw new Error(
    'DATABASE_URL_TEST is identical to DATABASE_URL in .env. Tests TRUNCATE every ' +
      'table in DATABASE_URL_TEST on every run — it must point at a separate database. ' +
      'See .env.example.',
  );
}

export default defineConfig({
  test: {
    environment: 'node',
    passWithNoTests: true,
    exclude: ['**/node_modules/**', '**/dist/**'],
    // DB-isolation convention (see apps/api/src/test/testPrisma.ts): every
    // DB-touching test file calls resetTestDb(), which TRUNCATEs every
    // application table. Vitest runs test files in parallel by default, so
    // two files doing that concurrently against the same test database
    // would stomp each other (intermittent, hard-to-explain failures: one
    // file's fixtures vanish mid-assertion in another). Setting
    // `fileParallelism: false` forces every apps/api test file to run
    // sequentially, in one worker — this is the whole isolation guarantee,
    // and every later DB-touching task in this plan depends on it staying
    // set. packages/shared and apps/web have no DB tests and don't need
    // this.
    fileParallelism: false,
    // Defense in depth for every later task: force DATABASE_URL itself to
    // equal DATABASE_URL_TEST inside every test process, not just expose
    // DATABASE_URL_TEST alongside the real dev value. Later app code (e.g.
    // apps/api/src/lib/db.ts's PrismaClient, built from
    // loadEnv(process.env).databaseUrl) reads DATABASE_URL directly —
    // without this override, importing that code path from a test would
    // silently connect to the dev database instead of the test one. Only
    // set when DATABASE_URL_TEST is actually defined: an explicit
    // `undefined` value here would reach worker processes as the literal
    // string "undefined", masking a missing-env-var error with a confusing
    // connection failure instead.
    env: databaseUrlTest
      ? { DATABASE_URL: databaseUrlTest, DATABASE_URL_TEST: databaseUrlTest }
      : {},
  },
});
