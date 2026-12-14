import type { PrismaClient } from '@prisma/client';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import type { AppEnv } from './config/env.js';
import type { Clock } from './lib/clock.js';
import { problemDetailsMiddleware } from './lib/errors.js';
import { createHttpLogger, createLogger } from './lib/logger.js';
import { csrfProtection } from './middleware/csrfProtection.js';
import { sessionMiddleware } from './middleware/session.js';
import { createAssistantsRouter } from './modules/assistants/routes.js';
import type { AIProvider } from './modules/ai/aiProvider.js';
import { createAIProvider } from './modules/ai/providerFactory.js';
import type { Mailer } from './modules/auth/mailer.js';
import { SmtpMailer } from './modules/auth/mailer.js';
import { MagicLinkStrategy } from './modules/auth/magicLinkStrategy.js';
import type { OidcStrategy } from './modules/auth/oidcStrategy.js';
import { createAuthRouter } from './modules/auth/routes.js';
import { SessionService } from './modules/auth/sessionService.js';
import { createConversationsRouter } from './modules/conversations/routes.js';
import { createGenerationRegistry, type GenerationRegistry } from './modules/conversations/streamService.js';
import { createHealthRouter } from './modules/health/routes.js';

/**
 * Builds the Express app without calling `listen()` — this is the thing
 * every Supertest-based test (here and in later tasks) imports and calls
 * directly. All cross-cutting state (`env`, `clock`, `prisma`) is injected
 * rather than read from module-level singletons, so tests can substitute
 * fakes without touching a real database or a real clock.
 *
 * `mailer` (Task 6): optional, defaults to a real `SmtpMailer` built from
 * `env` when omitted — `server.ts`'s real boot path needs no changes, and
 * tests that want a fake/captured mailer pass one explicitly (e.g.
 * `createApp({ env, clock, prisma, mailer: fakeMailer })`). Constructing
 * `SmtpMailer` does not open a network connection by itself (nodemailer's
 * transport is lazy), so this stays safe to do unconditionally even in
 * tests that never send mail.
 *
 * `oidcStrategy` (Task 7): optional, and — unlike `mailer` — NOT defaulted
 * here, because constructing one requires an async OIDC discovery call
 * (`OidcStrategy.init()`) and `createApp` itself must stay synchronous (the
 * interface every earlier task's test already relies on). When
 * `env.authMode === 'oidc'`, the caller (`server.ts` for the real process,
 * or a test pointed at a mock IdP) is responsible for constructing AND
 * `await`ing `init()` on an `OidcStrategy` before calling `createApp` —
 * calling it with `authMode === 'oidc'` and no `oidcStrategy` throws
 * immediately below, rather than silently booting with OIDC routes that
 * would 404 like magic-link mode's absence of them (a configuration bug,
 * not an intentional mode).
 *
 * `aiProvider` (Task 12): optional, defaults to `createAIProvider(env)` when
 * omitted (`MockAIProvider` for `env.aiProvider === 'mock'`, a real
 * `OpenAIProvider` built from `env.openaiApiKey` otherwise) — same
 * defaulting pattern as `mailer`. `generationRegistry` (Task 12): optional,
 * defaults to a fresh in-process `createGenerationRegistry()` — tests that
 * need to `await registry.waitForIdle()` before e.g. `resetTestDb()` pass
 * their own instance explicitly and keep a reference to it.
 */
export function createApp(deps: {
  env: AppEnv;
  clock: Clock;
  prisma: PrismaClient;
  mailer?: Mailer;
  oidcStrategy?: OidcStrategy;
  aiProvider?: AIProvider;
  generationRegistry?: GenerationRegistry;
}): express.Express {
  const { env, clock, prisma } = deps;
  const mailer = deps.mailer ?? new SmtpMailer(env);
  const aiProvider = deps.aiProvider ?? createAIProvider(env);
  const generationRegistry = deps.generationRegistry ?? createGenerationRegistry();
  const logger = createLogger(env);

  if (env.authMode === 'oidc' && !deps.oidcStrategy) {
    throw new Error(
      'createApp: env.authMode is "oidc" but no oidcStrategy was provided — construct one and ' +
        'await its init() before calling createApp (see server.ts).',
    );
  }

  const sessions = new SessionService(prisma, clock);
  // Wrapped (not passed directly): pino's `Logger.error` is overloaded
  // (`error(msg)` / `error(obj, msg, ...args)`), which doesn't structurally
  // match MagicLinkStrategy's single-shape `MinimalLogger.error(obj, msg)`
  // without this adapter — and it's what actually makes a real SMTP outage
  // observable server-side (the strategy only ever logs `{ emailHash }`,
  // never the raw address, so this doesn't reintroduce a raw-email log).
  const magicLinkStrategy = new MagicLinkStrategy(prisma, clock, mailer, env.appUrl, {
    error: (obj, msg) => logger.error(obj, msg),
  });

  const app = express();

  // Task 13 revisited this now that apps/web's real Vite/Tailwind build
  // exists: `style-src 'self'` alone (no `'unsafe-inline'`) was tested
  // against the actual built SPA (production `vite build` output, served
  // with this exact CSP header) in a real browser, not guessed. Tailwind
  // 4's own output is a plain external stylesheet and needs nothing extra.
  // The break is from shadcn/Radix UI's `Dialog`/`DropdownMenu`/
  // `ScrollArea` and `sonner`'s notification region: each one computes its
  // floating/portal position (and `sonner`'s CSS custom properties) at
  // runtime and writes it via a `style` attribute — there is no static
  // stylesheet way to express "wherever the trigger element currently is",
  // and this SPA has no server-rendered-HTML pipeline to inject a
  // per-request nonce into (Express serves only `/api`, not the built SPA,
  // in this plan). Confirmed via a real Chrome CSP violation report
  // (`style-src 'self'` blocked two concrete inline-style writes, both
  // traced to sonner's notification `<section>` and a Radix-portaled
  // element) BEFORE this directive was changed, and a clean run (no
  // style-src violations across Dialog/DropdownMenu/ScrollArea/Toaster)
  // AFTER adding `'unsafe-inline'` here — see task-13-report.md for the
  // full before/after evidence. `script-src` stays `'self'` with no
  // relaxation: the one other CSP console entry seen (a blocked `eval`) is
  // a library's own try/catch-guarded eval-availability *feature probe*
  // (confirmed by reading the minified source: `try{return
  // Function(''),!0}catch{return false}`) that degrades gracefully when
  // blocked — it needs no `'unsafe-eval'` to function correctly.
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          connectSrc: ["'self'"],
          imgSrc: ["'self'", 'data:'],
          styleSrc: ["'self'", "'unsafe-inline'"],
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

  app.use(cookieParser());
  app.use(express.json({ limit: '256kb' }));
  app.use(createHttpLogger(logger));

  app.use('/health', createHealthRouter({ prisma }));

  // Mounted only under /api: sessionMiddleware does nothing (no DB call)
  // when no session cookie is present, but /health must stay reachable
  // with no Prisma dependency at all beyond its own $queryRaw check (see
  // app.test.ts's fakePrisma, which implements nothing else).
  app.use('/api', sessionMiddleware({ sessions, prisma }));
  app.use(
    '/api',
    csrfProtection({
      // Pre-session endpoints: no session cookie can exist yet when a
      // member first requests or redeems a magic link, so there is no
      // csrfSecret to check a token against.
      exemptPaths: ['/auth/magic-link', '/auth/verify'],
    }),
  );
  app.use(
    '/api/auth',
    createAuthRouter({
      prisma,
      clock,
      env,
      magicLinkStrategy,
      sessions,
      ...(deps.oidcStrategy !== undefined ? { oidcStrategy: deps.oidcStrategy } : {}),
    }),
  );
  app.use('/api/assistants', createAssistantsRouter({ prisma }));
  app.use('/api/conversations', createConversationsRouter({ prisma, clock, aiProvider, registry: generationRegistry }));

  // Error-handling middleware must be registered last.
  app.use(problemDetailsMiddleware());

  return app;
}
