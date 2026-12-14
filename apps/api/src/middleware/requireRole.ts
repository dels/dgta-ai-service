import type { UserRole } from '@prisma/client';
import type { RequestHandler } from 'express';
import { ProblemDetailsError } from '../lib/errors.js';

/**
 * Factory: `requireRole('ADMIN')` 401s an unauthenticated request (same as
 * `requireAuth`) and 403s an authenticated request whose `req.user.role`
 * doesn't match. No consumer exists yet in this task (no admin-only route
 * is introduced here) — exercised directly in requireRole.test.ts against a
 * throwaway Express app.
 */
export function requireRole(role: UserRole): RequestHandler {
  return (req, _res, next) => {
    if (!req.user) {
      next(new ProblemDetailsError({ status: 401, title: 'Unauthorized', detail: 'Authentication is required.' }));
      return;
    }
    if (req.user.role !== role) {
      next(
        new ProblemDetailsError({
          status: 403,
          title: 'Forbidden',
          detail: 'You do not have permission to perform this action.',
        }),
      );
      return;
    }
    next();
  };
}
