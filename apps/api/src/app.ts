import type { PrismaClient } from '@prisma/client';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import type { AppEnv } from './config/env.js';
import type { Clock } from './lib/clock.js';
import { problemDetailsMiddleware } from './lib/errors.js';
import { createHttpLogger, createLogger } from './lib/logger.js';
import { createHealthRouter } from './modules/health/routes.js';

/**
 * Builds the Express app without calling `listen()` — this is the thing
 * every Supertest-based test (here and in later tasks) imports and calls
 * directly. All cross-cutting state (`env`, `clock`, `prisma`) is injected
 * rather than read from module-level singletons, so tests can substitute
 * fakes without touching a real database or a real clock.
 */
export function createApp(deps: { env: AppEnv; clock: Clock; prisma: PrismaClient }): express.Express {
  const { env, prisma } = deps;
  const logger = createLogger(env);

  const app = express();

  // `apps/web` doesn't exist yet (Task 13), so there is no built Tailwind
  // output to check for injected runtime <style> tags. Deliberately leaving
  // `style-src` at 'self' (no 'unsafe-inline') for now — tighter default,
  // Task 13 re-checks once the real Vite/Tailwind build output exists and
  // loosens this only if actually required.
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          connectSrc: ["'self'"],
          imgSrc: ["'self'", 'data:'],
          styleSrc: ["'self'"],
        },
      },
    }),
  );

  // Restricted to the SPA's own origin exactly — no wildcard. `env.appUrl`
  // may include a trailing slash or path (it's just `z.url()`-validated);
  // an `Origin` request header never does, so compare against the parsed
  // origin, not the raw configured string. A validator callback (rather
  // than passing the origin string straight to `cors()`'s `origin` option)
  // is used deliberately: a static string still sets
  // `Access-Control-Allow-Origin` unconditionally for *any* request's
  // Origin, relying entirely on the browser to refuse a mismatched value
  // client-side. The callback form actively omits the header for a
  // disallowed origin, so the restriction holds even against a non-browser
  // client that ignores CORS response headers.
  const allowedOrigin = new URL(env.appUrl).origin;
  app.use(
    cors({
      origin: (origin, callback) => {
        callback(null, origin === undefined || origin === allowedOrigin);
      },
      credentials: true,
    }),
  );

  app.use(express.json({ limit: '256kb' }));
  app.use(createHttpLogger(logger));

  app.use('/health', createHealthRouter({ prisma }));

  // Error-handling middleware must be registered last.
  app.use(problemDetailsMiddleware());

  return app;
}
