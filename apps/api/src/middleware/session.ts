import type { PrismaClient } from '@prisma/client';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { SessionService } from '../modules/auth/sessionService.js';

/** httpOnly cookie carrying the opaque session token. Never readable from client JS. */
export const SESSION_COOKIE_NAME = 'dgta_session';

/**
 * Non-httpOnly cookie carrying the derived CSRF token (see `lib/csrf.ts`).
 * The client reads this value and echoes it back as `X-CSRF-Token` on
 * mutating requests — the session's `csrfSecret` itself never leaves the
 * server except inside the httpOnly session cookie's server-side record.
 */
export const CSRF_COOKIE_NAME = 'dgta_csrf';

export interface SessionMiddlewareDeps {
  sessions: SessionService;
  prisma: PrismaClient;
}

function clearAuthCookies(res: Response): void {
  res.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
  res.clearCookie(CSRF_COOKIE_NAME, { path: '/' });
}

/**
 * Loads the session cookie (if present), verifies it, and — on success —
 * attaches `req.user`, `req.sessionId`, and `req.csrfSecret`. Mounted only
 * under `/api` (see app.ts): never runs for `/health`, so a bare `fakePrisma`
 * with just `$queryRaw` (as used by app.test.ts) is never asked to serve a
 * `user.findUnique` it doesn't implement.
 *
 * Deliberately never rejects the request itself (no 401 here) —
 * `requireAuth` is the thing downstream routes opt into for that. This
 * middleware's only two side effects beyond attaching those three fields
 * are: doing nothing at all when no session cookie is present (no DB call
 * either — the common case for every public endpoint), and clearing both
 * cookies when the session's cryptographic signature is valid but the user
 * behind it has since been disabled (`status !== 'ACTIVE'`) — the same
 * cookie-clearing a normal logout performs, so a disabled member's browser
 * doesn't keep presenting a cookie that can never again authenticate.
 */
export function sessionMiddleware(deps: SessionMiddlewareDeps): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const cookies = req.cookies as Record<string, string | undefined> | undefined;
    const rawToken = cookies?.[SESSION_COOKIE_NAME];

    if (!rawToken) {
      next();
      return;
    }

    deps.sessions
      .verify(rawToken)
      .then(async (verified) => {
        if (!verified) {
          next();
          return;
        }

        const user = await deps.prisma.user.findUnique({ where: { id: verified.userId } });
        if (!user || user.status !== 'ACTIVE') {
          clearAuthCookies(res);
          next();
          return;
        }

        req.user = { id: user.id, email: user.email, role: user.role };
        req.sessionId = verified.sessionId;
        req.csrfSecret = verified.csrfSecret;
        next();
      })
      .catch(next);
  };
}
