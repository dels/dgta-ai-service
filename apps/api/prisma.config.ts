// Prisma ORM 7 CLI configuration. As of Prisma 7, schema.prisma's
// `datasource` block no longer accepts a `url` field — connection URLs
// (for the CLI: migrate/db/studio) live here instead. Prisma Client itself
// is constructed with an explicit driver adapter at every call site (see
// apps/api/prisma/seed.ts and apps/api/src/test/testPrisma.ts); this file
// has no effect on that runtime connection, only on CLI commands.
//
// `pnpm --filter @dgta/api exec prisma ...` runs with this package
// directory as its cwd, but the repo's single `.env` file lives at the
// repo root (see bin/init-env), so it is loaded explicitly from there
// rather than relying on cwd-relative `--env-file`/dotenv defaults. No
// `dotenv` dependency is used (Global Constraints: no extra deps where a
// Node built-in exists) — `process.loadEnvFile` is Node's native
// equivalent, and it never overwrites a variable already set in the
// process environment (confirmed empirically), so an inline
// `DATABASE_URL=... prisma migrate ...` override still takes priority
// over whatever this loads from the root `.env`.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'prisma/config';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRootEnvFile = path.resolve(here, '..', '..', '.env');

if (existsSync(repoRootEnvFile)) {
  process.loadEnvFile(repoRootEnvFile);
}

// `exactOptionalPropertyTypes` (tsconfig.base.json) forbids assigning
// `url: undefined` against Datasource's `url?: string` — omit the key
// entirely (rather than setting it to `undefined`) when DATABASE_URL isn't
// set, letting the CLI command itself report a clearer missing-env error.
const databaseUrl = process.env.DATABASE_URL;

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  ...(databaseUrl ? { datasource: { url: databaseUrl } } : {}),
});
