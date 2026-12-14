import type { RequestHandler } from 'express';
import { ProblemDetailsError } from '../lib/errors.js';

/**
 * 401s any request whose `req.user` wasn't populated by `sessionMiddleware`
 * (no cookie, an invalid/expired/revoked token, or a disabled user). Mount
 * `sessionMiddleware` ahead of this on every router that uses it.
 */
export function requireAuth(): RequestHandler {
  return (req, _res, next) => {
    if (!req.user) {
      next(new ProblemDetailsError({ status: 401, title: 'Unauthorized', detail: 'Authentication is required.' }));
      return;
    }
    next();
  };
}
