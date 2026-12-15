import type { PrismaClient } from '@prisma/client';
import { AuthConfigResponseSchema, MeResponseSchema, RequestMagicLinkSchema, VerifyMagicLinkSchema } from '@dgta/shared';
import { Router } from 'express';
import type { AppEnv } from '../../config/env.js';
import { issueCsrfToken } from '../../lib/csrf.js';
import { hashToken } from '../../lib/crypto.js';
import { normalizeEmail } from '../../lib/email.js';
import type { Clock } from '../../lib/clock.js';
import { ProblemDetailsError } from '../../lib/errors.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { CSRF_COOKIE_NAME, SESSION_COOKIE_NAME } from '../../middleware/session.js';
import type { MagicLinkStrategy } from './magicLinkStrategy.js';
import { OidcLoginRejectedError, type OidcStrategy } from './oidcStrategy.js';
import {
  decodeOidcStateCookie,
  encodeOidcStateCookie,
  OIDC_PRE_SESSION_TTL_MS,
  OIDC_STATE_COOKIE_NAME,
} from './oidcStateCookie.js';
import { checkMagicLinkRateLimit, EMAIL_HASH_TARGET_TYPE, MAGIC_LINK_REQUESTED_ACTION } from './rateLimit.js';
import type { SessionService } from './sessionService.js';

export interface AuthRouterDeps {
  prisma: PrismaClient;
  clock: Clock;
  env: AppEnv;
  /**
   * Only registered when present — `app.ts` only passes this when `env.authMode !== 'oidc'`
   * (Fix 3 of the final whole-branch review, docs/decisions.md). `AUTH_MODE` is a mutually
   * exclusive `z.enum(['magic-link', 'oidc'])` (env.ts), so magic-link's routes staying mounted
   * regardless of mode was itself part of a real account-confusion bug: a `User` row resolved
   * purely by `User.email`, reachable even in `oidc` mode where an operator may not expect it to
   * be.
   */
  magicLinkStrategy?: MagicLinkStrategy;
  /** Only registered when present — `app.ts` only passes this when `env.authMode === 'oidc'`. */
  oidcStrategy?: OidcStrategy;
  sessions: SessionService;
}

function sessionCookieOptions(env: AppEnv, expiresAt: Date) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: env.nodeEnv === 'production',
    path: '/',
    expires: expiresAt,
  };
}

function csrfCookieOptions(env: AppEnv, expiresAt: Date) {
  return {
    httpOnly: false,
    sameSite: 'lax' as const,
    secure: env.nodeEnv === 'production',
    path: '/',
    expires: expiresAt,
  };
}

export function createAuthRouter(deps: AuthRouterDeps): Router {
  const { prisma, clock, env, sessions } = deps;
  const router = Router();

  // Unauthenticated and mounted regardless of auth mode (Fix 8 of the final whole-branch review,
  // docs/decisions.md): lets the SPA's LoginPage decide what to render — a magic-link form, an
  // OIDC/SSO entry point, or both — from the server's ACTUAL current `env.authMode`, rather than
  // guessing from a build-time constant or only discovering OIDC is configured by someone typing
  // `/api/auth/oidc/login` directly in the browser. No session/user data of any kind — just the
  // mode — so there is nothing here for an unauthenticated caller to learn that isn't already
  // observable externally (e.g. which of magic-link's/oidc's routes 404 vs. don't).
  router.get('/config', (_req, res) => {
    res.status(200).json(AuthConfigResponseSchema.parse({ authMode: env.authMode }));
  });

  // Only registered when `deps.magicLinkStrategy` was supplied (app.ts only does so when
  // `env.authMode !== 'oidc'`) — mirrors the oidc block below exactly: when it's `undefined`
  // (oidc mode), these two paths are simply never added to the router, so Express 404s them
  // exactly like oidc mode's absence of them, rather than existing-but-erroring for a login
  // method this deployment isn't configured for (see routes.test.ts's 404 assertion).
  if (deps.magicLinkStrategy) {
    const magicLinkStrategy = deps.magicLinkStrategy;

    router.post('/magic-link', (req, res, next) => {
      const parseResult = RequestMagicLinkSchema.safeParse(req.body);
      if (!parseResult.success) {
        next(
          new ProblemDetailsError({
            status: 400,
            title: 'Bad Request',
            detail: 'A valid email address is required.',
          }),
        );
        return;
      }

      const normalizedEmail = normalizeEmail(parseResult.data.email);
      const emailHash = hashToken(normalizedEmail);
      const ip = req.ip;
      const ipHash = ip !== undefined ? hashToken(ip) : undefined;

      // Written BEFORE the rate-limit check, unconditionally, regardless of
      // whether requestLink() below ends up sending an email — the attempt
      // itself must always be counted, including the one request that trips
      // the limit (see rateLimit.ts).
      prisma.auditLog
        .create({
          data: {
            action: MAGIC_LINK_REQUESTED_ACTION,
            targetType: EMAIL_HASH_TARGET_TYPE,
            targetId: emailHash,
            metadata: ipHash !== undefined ? { ipHash } : {},
            createdAt: clock.now(),
          },
        })
        .then(() => checkMagicLinkRateLimit(prisma, clock, { emailHash, ipHash }))
        .then(async ({ emailLimited, ipLimited }) => {
          if (emailLimited || ipLimited) {
            next(
              new ProblemDetailsError({
                status: 429,
                title: 'Too Many Requests',
                detail: 'Please wait before requesting another magic link.',
              }),
            );
            return;
          }

          await magicLinkStrategy.requestLink(parseResult.data.email);
          res.status(202).json({});
        })
        .catch(next);
    });

    router.post('/verify', (req, res, next) => {
      const parseResult = VerifyMagicLinkSchema.safeParse(req.body);
      if (!parseResult.success) {
        next(new ProblemDetailsError({ status: 400, title: 'Bad Request', detail: 'A token is required.' }));
        return;
      }

      magicLinkStrategy
        .verify(parseResult.data.token)
        .then(async (verifyResult) => {
          if (!verifyResult) {
            next(
              new ProblemDetailsError({
                status: 401,
                title: 'Unauthorized',
                detail: 'This link is invalid, expired, or has already been used.',
              }),
            );
            return;
          }

          const user = await prisma.user.findUniqueOrThrow({ where: { id: verifyResult.userId } });

          const userAgent = req.get('user-agent');
          const ip = req.ip;
          const created = await sessions.create(verifyResult.userId, {
            ...(userAgent !== undefined ? { userAgent } : {}),
            ...(ip !== undefined ? { ip } : {}),
          });

          res.cookie(SESSION_COOKIE_NAME, created.rawToken, sessionCookieOptions(env, created.expiresAt));
          res.cookie(
            CSRF_COOKIE_NAME,
            issueCsrfToken(created.csrfSecret),
            csrfCookieOptions(env, created.expiresAt),
          );

          res.status(200).json(MeResponseSchema.parse({ id: user.id, email: user.email, role: user.role }));
        })
        .catch(next);
    });
  }

  router.get('/me', requireAuth(), (req, res) => {
    // requireAuth guarantees req.user is set.
    const user = req.user!;
    res.status(200).json(MeResponseSchema.parse({ id: user.id, email: user.email, role: user.role }));
  });

  router.post('/logout', requireAuth(), (req, res, next) => {
    const sessionId = req.sessionId!;
    sessions
      .revoke(sessionId)
      .then(() => {
        res.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
        res.clearCookie(CSRF_COOKIE_NAME, { path: '/' });
        res.status(204).send();
      })
      .catch(next);
  });

  // Only registered when `deps.oidcStrategy` was supplied (app.ts only does
  // so when `env.authMode === 'oidc'`) — when it's `undefined` (the default,
  // magic-link mode), these two paths are simply never added to the router,
  // so Express 404s them exactly like any other unknown path, rather than
  // existing-but-erroring for a login method this deployment isn't
  // configured for (see routes.test.ts's 404 assertion).
  if (deps.oidcStrategy) {
    const oidcStrategy = deps.oidcStrategy;

    router.get('/oidc/login', (req, res, next) => {
      oidcStrategy
        .buildAuthorizationUrl()
        .then(({ url, state, nonce, codeVerifier }) => {
          const expiresAt = new Date(clock.now().getTime() + OIDC_PRE_SESSION_TTL_MS);
          const cookieValue = encodeOidcStateCookie(env.sessionSecret, {
            state,
            nonce,
            codeVerifier,
            expiresAt: expiresAt.getTime(),
          });

          res.cookie(OIDC_STATE_COOKIE_NAME, cookieValue, oidcStateCookieOptions(env, expiresAt));
          res.redirect(url);
        })
        .catch(next);
    });

    router.get('/oidc/callback', (req, res, next) => {
      // Single-use regardless of outcome below — a replayed/reused
      // callback request (the browser's back button, a retried link) must
      // never be able to complete the same login twice.
      const cookies = req.cookies as Record<string, string | undefined> | undefined;
      const rawCookie = cookies?.[OIDC_STATE_COOKIE_NAME];
      res.clearCookie(OIDC_STATE_COOKIE_NAME, { path: '/api/auth/oidc' });

      if (!rawCookie) {
        next(
          new ProblemDetailsError({
            status: 400,
            title: 'Bad Request',
            detail: 'No OIDC login is in progress for this browser.',
          }),
        );
        return;
      }

      const decoded = decodeOidcStateCookie(env.sessionSecret, rawCookie);
      if (!decoded) {
        next(
          new ProblemDetailsError({
            status: 400,
            title: 'Bad Request',
            detail: 'This OIDC login attempt is invalid.',
          }),
        );
        return;
      }

      if (decoded.expiresAt <= clock.now().getTime()) {
        next(
          new ProblemDetailsError({
            status: 400,
            title: 'Bad Request',
            detail: 'This OIDC login attempt has expired. Please try logging in again.',
          }),
        );
        return;
      }

      const code = req.query['code'];
      const state = req.query['state'];
      if (typeof code !== 'string' || typeof state !== 'string') {
        next(
          new ProblemDetailsError({
            status: 400,
            title: 'Bad Request',
            detail: 'The OIDC identity provider did not return the expected code and state parameters.',
          }),
        );
        return;
      }

      oidcStrategy
        .handleCallback({
          code,
          state,
          expectedState: decoded.state,
          nonce: decoded.nonce,
          codeVerifier: decoded.codeVerifier,
        })
        .then(async ({ userId }) => {
          const userAgent = req.get('user-agent');
          const ip = req.ip;
          const created = await sessions.create(userId, {
            ...(userAgent !== undefined ? { userAgent } : {}),
            ...(ip !== undefined ? { ip } : {}),
          });

          res.cookie(SESSION_COOKIE_NAME, created.rawToken, sessionCookieOptions(env, created.expiresAt));
          res.cookie(
            CSRF_COOKIE_NAME,
            issueCsrfToken(created.csrfSecret),
            csrfCookieOptions(env, created.expiresAt),
          );

          // This is a top-level browser navigation (the IdP redirected the
          // browser here directly) — not an SPA fetch() call like
          // magic-link's `/verify` — so the response must itself be a
          // redirect into the app, not a JSON body landing in the address
          // bar.
          res.redirect(303, env.appUrl);
        })
        .catch((err: unknown) => {
          // `OidcLoginRejectedError` is the client's fault (a tampered/
          // invalid/expired authorization response, a disabled account, an
          // email collision — see its doc comment in oidcStrategy.ts) —
          // mapped to 401, the same status magic-link's `/verify` uses for
          // its equivalent "invalid, expired, or already used" case.
          // Anything else (the IdP unreachable, the database down) is a
          // genuine unexpected failure and goes through `next(err)` as
          // usual, landing as a real 500 via `problemDetailsMiddleware`.
          if (err instanceof OidcLoginRejectedError) {
            next(
              new ProblemDetailsError({
                status: 401,
                title: 'Unauthorized',
                detail: 'This login attempt is invalid, expired, or was rejected.',
              }),
            );
            return;
          }
          next(err);
        });
    });
  }

  return router;
}

/**
 * httpOnly, `sameSite: 'lax'` (not `'strict'` — the IdP's top-level
 * redirect back to `/oidc/callback` is itself a cross-site navigation from
 * the browser's point of view, and `'strict'` would drop the cookie before
 * the callback route ever saw it), scoped to `/api/auth/oidc` (never needed
 * outside the two routes that set/read it).
 */
function oidcStateCookieOptions(env: AppEnv, expiresAt: Date) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: env.nodeEnv === 'production',
    path: '/api/auth/oidc',
    expires: expiresAt,
  };
}
