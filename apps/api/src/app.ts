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
import { createMetrics } from './lib/metrics.js';
import { createMetricsRouter } from './modules/metrics/routes.js';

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
  const metrics = createMetrics({ gitHash: env.gitHash, generationRegistry });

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

  // Fixes docs/follow-ups.md's "`trust proxy` is not configured" entry.
  // `env.trustedProxyHops` (env.ts) is the TOTAL number of reverse-proxy
  // hops between the real client and this process — everything downstream
  // that reads `req.ip` (rate limiting in modules/auth/rateLimit.ts, audit
  // logging) depends on this being exactly right. Too few hops trusted
  // collapses every member behind the proxy chain onto one shared
  // rate-limit bucket (the bug this exists to fix); too many trusted lets
  // a value that CAN be client-influenced resolve as "the client" instead.
  // A forged X-Forwarded-For PREFIX is harmless as long as this count is
  // exact (proxy-addr only ever looks this many entries in from the
  // right) — see env.ts's own comment on TRUSTED_PROXY_HOPS for the full
  // reasoning, verified empirically, and why the correct number is the
  // total hop count, not one less.
  app.set('trust proxy', env.trustedProxyHops);

  // Task 13 revisited this now that apps/web's real Vite/Tailwind build
  // exists. Method (not a guess): built the real SPA (`vite build`), served
  // `dist/` with this exact CSP header (`vite preview`, see
  // apps/web/vite.config.ts's own `preview` section), opened it in a real
  // Chrome instance, and read the console while exercising every shadcn/
  // Radix component this app uses (Dialog, DropdownMenu, ScrollArea,
  // Toaster) plus dark-mode toggling.
  //
  // Tailwind 4's own output is a plain external stylesheet and needs
  // nothing extra. React/Radix UI's floating/portal positioning (Dialog,
  // DropdownMenu) is applied via the CSSOM `style` IDL property (`element.
  // style.top = ...`, etc.), which `style-src` does NOT govern — opening
  // each of those under the strictest `style-src 'self'` (no relaxation at
  // all) produced zero violations. The ONLY two things that actually
  // inject a `<style>` ELEMENT at runtime (which `style-src` DOES govern)
  // are: (1) `sonner`'s `<Toaster>` (always mounted — writes an initial
  // empty `<style>` then its real ~15kB stylesheet into it) and (2) Radix
  // UI's `ScrollArea` (a small fixed stylesheet hiding the native
  // scrollbar). Both confirmed by reading `document.querySelectorAll
  // ('style')`'s actual content and independently recomputing each one's
  // SHA-256 in-browser (`crypto.subtle.digest`) to match the exact hash
  // Chrome's own blocked-request console message named — not assumed.
  //
  // Both are static, version-pinned library internals (no per-request/
  // per-user interpolation — confirmed unchanged across a theme toggle),
  // so this allowlists their exact content hashes instead of the much
  // broader `'unsafe-inline'` (which would also permit a `<style>` tag
  // injected by any other, unrelated future bug/XSS). **If `sonner` or
  // `radix-ui` (currently pinned to 2.0.8 / 1.8.4) is ever upgraded and the
  // UI looks unstyled/the scrollbar reappears, these hashes need
  // regenerating** — reopen the app with this same strict CSP, and Chrome's
  // own blocked-style console message states the new required hash
  // directly; no manual hashing needed.
  //
  // A re-check (same method, actually opening the DropdownMenu/Dialog this
  // time — "Chat-Optionen" -> "Umbenennen" — rather than just the always-
  // mounted components) found a THIRD, different style-injecting
  // mechanism: `react-remove-scroll-bar` (a transitive dependency every
  // Radix popup primitive — Dialog, DropdownMenu, Select, etc. — uses to
  // lock body scroll while open). Unlike the two above, **this one's
  // content is not static**: it embeds the browser's own measured native
  // scrollbar gap width (`padding-right`/`margin-right`, see
  // `react-remove-scroll-bar`'s `component.js`), which depends on the
  // OS/browser's scrollbar rendering — confirmed reproducible only in the
  // environment this was verified in (macOS + Chrome, overlay scrollbars,
  // measured gap = 0px). A classic reserved-width scrollbar (common on
  // Windows/Linux) would measure a different gap and so produce a
  // different hash, which this allowlist would NOT match — the practical
  // effect for a member on such a system is cosmetic, not a security hole:
  // the scroll-lock style gets CSP-blocked, so the page behind an open
  // Dialog/DropdownMenu stays scrollable instead of being locked. **Tracked
  // for Plan 3, not solved here**: evaluate a nonce-based CSP then (needs a
  // real per-request HTML-templating step for the SPA, which doesn't exist
  // yet — Plan 1 only has `vite preview`'s static file serving; `sonner`
  // itself would also need patching/wrapping, since its own `<style>`
  // write never consults `get-nonce` at all, unlike `react-remove-scroll-
  // bar`'s), or capture/allowlist the Windows/Linux gap-width hash too once
  // the real deployment/browser support matrix is decided.
  //
  // `script-src` stays `'self'` with no relaxation at all: the one other
  // CSP console entry seen (a blocked `eval`) was traced to the minified
  // bundle via `grep` to a library's own try/catch-guarded eval-
  // availability *feature probe* (`try{return Function(''),!0}catch{return
  // false}`) that degrades gracefully when blocked — it needs no
  // `'unsafe-eval'` to function correctly.
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          connectSrc: ["'self'"],
          imgSrc: ["'self'", 'data:'],
          styleSrc: [
            "'self'",
            // sonner@2.0.8's <Toaster>: an initial empty <style> write, then its real stylesheet.
            "'sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU='",
            "'sha256-StEaX+se6YS7pqjzrzMIA0KaX9zF/8zAhvQXZAe5epY='",
            // radix-ui@1.8.4's ScrollArea: a fixed stylesheet hiding the native scrollbar.
            "'sha256-vGQdhYJbTuF+M8iCn1IZCHpdkiICocWHDq4qnQF4Rjw='",
            // react-remove-scroll-bar@2.3.9 (via Radix Dialog/DropdownMenu/etc.'s
            // scroll lock): body-scroll-lock compensation style. Content embeds the
            // measured native scrollbar gap width — only verified stable on macOS
            // Chrome (gap=0px); see the comment above for the Windows/Linux caveat.
            "'sha256-nzTgYzXYDNe6BAHiiI7NNlfK8n/auuOAhh2t92YvuXo='",
          ],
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
  app.use(metrics.requestTimingMiddleware);

  app.use('/health', createHealthRouter({ prisma, gitHash: env.gitHash, generationRegistry }));
  app.use('/metrics', createMetricsRouter({ metrics }));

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
      sessions,
      // Fix 3 of the final whole-branch review (docs/decisions.md): magic-link's routes used to
      // stay mounted regardless of `env.authMode`, which — combined with magic-link resolving a
      // user purely by `User.email` and OIDC not checking `email_verified` — enabled a real
      // account-confusion path. `AUTH_MODE` is a mutually exclusive `z.enum(['magic-link',
      // 'oidc'])` (env.ts), so only mount magic-link's routes when it ISN'T 'oidc' — the same
      // "undefined -> not registered -> 404s" pattern already used for `oidcStrategy` below.
      ...(env.authMode !== 'oidc' ? { magicLinkStrategy } : {}),
      ...(deps.oidcStrategy !== undefined ? { oidcStrategy: deps.oidcStrategy } : {}),
    }),
  );
  app.use('/api/assistants', createAssistantsRouter({ prisma }));
  app.use('/api/conversations', createConversationsRouter({ prisma, clock, aiProvider, registry: generationRegistry }));

  // Error-handling middleware must be registered last.
  app.use(problemDetailsMiddleware());

  return app;
}
