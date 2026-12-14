import type { RequestHandler } from 'express';
import { verifyCsrfToken } from '../lib/csrf.js';
import { ProblemDetailsError } from '../lib/errors.js';

const CSRF_HEADER_NAME = 'x-csrf-token';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Applied to every mutating request under `/api` (mount this at `/api`,
 * after `sessionMiddleware`). `GET`/`HEAD`/`OPTIONS` are always exempt
 * (never mutating); `exemptPaths` additionally exempts the two pre-session
 * auth endpoints that can't carry a CSRF token yet because no session
 * exists (`/auth/magic-link`, `/auth/verify`) — paths are matched relative
 * to this middleware's mount point (e.g. `/auth/magic-link`, not
 * `/api/auth/magic-link`), the same way Express adjusts `req.path` for any
 * middleware mounted with a path prefix.
 *
 * A mutating, non-exempt request with no session (`req.csrfSecret`
 * undefined — `sessionMiddleware` never set it) is passed through
 * unchecked here, deliberately: CSRF is only a meaningful threat against an
 * *authenticated* session (an attacker forging a request to spend a
 * victim's ambient authority) — with no session there is no authority to
 * forge, so there is nothing for this middleware to protect, and the
 * downstream `requireAuth` on that route is what actually rejects the
 * request (401, not 403 — the correct status for "not authenticated" takes
 * priority over "missing CSRF token"). A *present* session with a
 * missing/wrong token is always 403, regardless of what the route does.
 */
export function csrfProtection(opts: { exemptPaths?: string[] } = {}): RequestHandler {
  const exemptPaths = new Set(opts.exemptPaths ?? []);

  return (req, _res, next) => {
    if (SAFE_METHODS.has(req.method) || exemptPaths.has(req.path)) {
      next();
      return;
    }

    const csrfSecret = req.csrfSecret;
    if (csrfSecret === undefined) {
      next();
      return;
    }

    const submitted = req.get(CSRF_HEADER_NAME);
    if (submitted === undefined || !verifyCsrfToken(csrfSecret, submitted)) {
      next(
        new ProblemDetailsError({
          status: 403,
          title: 'Forbidden',
          detail: 'Missing or invalid CSRF token.',
        }),
      );
      return;
    }

    next();
  };
}
