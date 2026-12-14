import type { PrismaClient } from '@prisma/client';
import { MeResponseSchema, RequestMagicLinkSchema, VerifyMagicLinkSchema } from '@dgta/shared';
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
import { checkMagicLinkRateLimit, EMAIL_HASH_TARGET_TYPE, MAGIC_LINK_REQUESTED_ACTION } from './rateLimit.js';
import type { SessionService } from './sessionService.js';

export interface AuthRouterDeps {
  prisma: PrismaClient;
  clock: Clock;
  env: AppEnv;
  magicLinkStrategy: MagicLinkStrategy;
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
  const { prisma, clock, env, magicLinkStrategy, sessions } = deps;
  const router = Router();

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

  return router;
}
