import type { UserRole } from '@prisma/client';

export {};

/**
 * Augments Express's `Request` the same way `@types/express-serve-static-core`
 * itself declares the (empty) base interface — `declare global { namespace
 * Express { interface Request {} } }` — so this module's fields merge into
 * every `Request` type-wide, not just where this file happens to be
 * imported. Populated by `middleware/session.ts` (never by trusting client
 * input — see Global Constraints): `user`/`sessionId`/`csrfSecret` are only
 * ever set from a verified, DB-backed session.
 */
declare global {
  namespace Express {
    interface Request {
      /** Set by `sessionMiddleware` once a valid session + active user is found. */
      user?: {
        id: string;
        email: string;
        role: UserRole;
      };
      /** The verified session's id — set alongside `user`. Needed by `/api/auth/logout` to revoke exactly this session. */
      sessionId?: string;
      /** The verified session's CSRF secret — set alongside `user`. Compared against the `X-CSRF-Token` header by the CSRF middleware. */
      csrfSecret?: string;
    }
  }
}
