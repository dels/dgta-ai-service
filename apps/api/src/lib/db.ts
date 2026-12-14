import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import type { AppEnv } from '../config/env.js';

/**
 * Lazily-constructed `PrismaClient` singleton for the running process.
 * Prisma 7.10.1 throws immediately if constructed without an explicit
 * driver adapter (see interfaces-so-far.md, Task 3) — this is the one place
 * in non-test runtime code that builds that adapter, mirroring
 * `apps/api/src/test/testPrisma.ts`'s pattern for the test database.
 *
 * `env` must be passed in because the client is connection-string-bound;
 * `server.ts` calls {@link getPrisma} once at boot after loading env, and
 * passes the same `AppEnv` through to `createApp`. Tests never call this —
 * they construct their own `fakePrisma`/`getTestPrisma()` instead.
 */
let client: PrismaClient | undefined;

export function getPrisma(env: AppEnv): PrismaClient {
  if (client) {
    return client;
  }
  const adapter = new PrismaPg({ connectionString: env.databaseUrl });
  client = new PrismaClient({ adapter });
  return client;
}
