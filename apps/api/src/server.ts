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
import type { OidcStrategy } from './modules/auth/oidcStrategy.js';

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
const { createGenerationRegistry } = await import('./modules/conversations/streamService.js');

const SHUTDOWN_TIMEOUT_MS = 10_000;

const env = loadEnv(process.env);
const logger = createLogger(env);
const prisma = getPrisma(env);
const clock = new SystemClock();

// `createApp` itself stays synchronous (see app.ts's comment), so OIDC
// discovery — an async call — happens here instead, before createApp is
// invoked. `env.ts`'s production-only refinement doesn't enforce these
// three fields outside production, so a dev/test environment could set
// AUTH_MODE=oidc with them unset — fail loudly here rather than letting
// discovery throw a less obvious error deeper inside openid-client.
let oidcStrategy: OidcStrategy | undefined;
if (env.authMode === 'oidc') {
  if (!env.oidcIssuer || !env.oidcClientId || !env.oidcClientSecret) {
    throw new Error(
      'AUTH_MODE=oidc requires OIDC_ISSUER, OIDC_CLIENT_ID, and OIDC_CLIENT_SECRET to all be set.',
    );
  }

  const { OidcStrategy } = await import('./modules/auth/oidcStrategy.js');
  oidcStrategy = new OidcStrategy(
    prisma,
    clock,
    {
      issuer: env.oidcIssuer,
      clientId: env.oidcClientId,
      clientSecret: env.oidcClientSecret,
      redirectUri: `${env.appUrl.replace(/\/+$/, '')}/api/auth/oidc/callback`,
    },
    { error: (obj, msg) => logger.error(obj, msg) },
  );
  await oidcStrategy.init();
}

// Constructed explicitly here (same pattern as `oidcStrategy` above) rather than left to
// createApp's internal default: this instance must also be handed to createGracefulShutdown
// below (Fix 4 of the final whole-branch review, docs/decisions.md) so an ordinary, controlled
// shutdown can actually abort and drain whatever it's tracking — createApp's own default would
// build a SEPARATE instance server.ts has no handle on at all.
const generationRegistry = createGenerationRegistry();

const app = createApp({
  env,
  clock,
  prisma,
  generationRegistry,
  ...(oidcStrategy !== undefined ? { oidcStrategy } : {}),
});

// Express 5's app.listen(port, callback) wraps `callback` with `once()` and
// registers it as *both* the 'listening' handler and the 'error' handler
// (see express/lib/application.js: `server.once('error', done)`, same
// `done` passed to `.listen()`). So this same callback fires on a genuine
// bind failure too, with the error as its first argument — it must check
// for that explicitly, or it logs a false "listening" on failure. Confirmed
// empirically: before this `if (err) return` check existed, a bind failure
// (e.g. a second instance started against a port the first already holds)
// still printed "HTTP server listening", and — with nothing left on the
// event loop after the failed bind — the process then exited 0 on its own
// within about a second, with no signal involved. That is worse than a
// merely misleading log line: a restart-on-failure policy (systemd
// `Restart=on-failure`, compose `restart: on-failure`) reads exit code 0 as
// success and never restarts, so the service would be down with no error
// anywhere.
const server = app.listen(env.port, (err) => {
  if (err) {
    return;
  }
  logger.info({ port: env.port }, 'HTTP server listening');
});

// Covers the same bind failure (the callback above only returns early and
// logs nothing further) plus a genuinely later runtime 'error' event: after
// a successful listen, Express's `server.once('error', done)` is still
// registered and still consumes the *first* such event silently (`done` was
// already invoked once, by the 'listening' event, so the `once()` wrapper
// is now a no-op) — without this handler, that first later error would
// otherwise be swallowed with no log and no crash.
attachListenErrorHandler({ server, logger, exit: (code) => process.exit(code) });

const { shutdown } = createGracefulShutdown({
  server,
  prisma,
  logger,
  timeoutMs: SHUTDOWN_TIMEOUT_MS,
  exit: (code: number) => process.exit(code),
  generationRegistry,
});

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
