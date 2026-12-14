// Process entrypoint: builds the real dependencies (env, Prisma, clock),
// calls createApp(), starts listening, and wires graceful shutdown. This is
// the un-mockable composition root — its correctness is exercised
// indirectly by every Supertest test importing createApp instead, plus
// gracefulShutdown.test.ts for the shutdown sequence itself.
//
// `pnpm --filter @dgta/api dev` (and `start`) run with this package
// directory (apps/api) as cwd, but the repo's single `.env` file lives at
// the repo root (see bin/init-env) — the same cwd/.env mismatch
// prisma.config.ts and prisma/seed.ts already hit and fixed in Task 3. Load
// it explicitly here too, the same way: `process.loadEnvFile`, guarded by
// `existsSync` (a production container may set real env vars directly with
// no .env file present at all), resolved relative to this file rather than
// cwd. `process.loadEnvFile` never overwrites a variable already present in
// `process.env` (confirmed in Task 3's review), so an inline override (e.g.
// `PORT=4000 pnpm --filter @dgta/api dev`) still wins over whatever this
// loads from the root `.env`.
//
// IMPORTANT: this must run before any other import that might read
// `process.env` at module-load time (none currently do — env.ts, db.ts, and
// logger.ts are all deliberately factory/param-based, never reading
// `process.env` themselves at import time — keep it that way, or this load
// order stops being safe).
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRootEnvFile = path.resolve(here, '..', '..', '..', '.env');
if (existsSync(repoRootEnvFile)) {
  process.loadEnvFile(repoRootEnvFile);
}

const { loadEnv } = await import('./config/env.js');
const { createApp } = await import('./app.js');
const { getPrisma } = await import('./lib/db.js');
const { SystemClock } = await import('./lib/clock.js');
const { createLogger } = await import('./lib/logger.js');
const { createGracefulShutdown } = await import('./lib/gracefulShutdown.js');
const { attachListenErrorHandler } = await import('./lib/listenErrorHandling.js');

const SHUTDOWN_TIMEOUT_MS = 10_000;

const env = loadEnv(process.env);
const logger = createLogger(env);
const prisma = getPrisma(env);
const clock = new SystemClock();

const app = createApp({ env, clock, prisma });

const server = app.listen(env.port, () => {
  logger.info({ port: env.port }, 'HTTP server listening');
});

// Express 5's app.listen() callback above fires unconditionally, not only
// on a successful bind (see listenErrorHandling.ts) — a real bind failure
// (e.g. EADDRINUSE) surfaces separately as an 'error' event.
attachListenErrorHandler({ server, logger, exit: (code) => process.exit(code) });

const { shutdown } = createGracefulShutdown({
  server,
  prisma,
  logger,
  timeoutMs: SHUTDOWN_TIMEOUT_MS,
  exit: (code: number) => process.exit(code),
});

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
