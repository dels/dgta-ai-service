import type { PrismaClient } from '@prisma/client';
import { Router } from 'express';
import { ProblemDetailsError } from '../../lib/errors.js';

/**
 * Health endpoints are mounted with no auth (checked by load balancers /
 * orchestrators before a session can exist). `/health/live` proves the
 * process is up and the event loop is responsive — no dependency checks, so
 * it can never fail for a reason outside this process's own control.
 * `/health/ready` additionally proves the database is reachable, so an
 * orchestrator can hold traffic back from an instance that can't serve
 * requests yet (or anymore).
 */
export function createHealthRouter(deps: { prisma: PrismaClient }): Router {
  const router = Router();

  router.get('/live', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  router.get('/ready', (req, res, next) => {
    deps.prisma
      .$queryRaw`SELECT 1`
      .then(() => {
        res.status(200).json({ status: 'ok' });
      })
      .catch((error: unknown) => {
        // Log the real cause server-side (connection refused, auth failure,
        // ...) but never forward it to the client — just the fact that
        // readiness failed.
        req.log?.warn({ err: error }, 'Readiness check failed: database unreachable');
        next(
          new ProblemDetailsError({
            status: 503,
            title: 'Service Unavailable',
            detail: 'The database is currently unreachable.',
          }),
        );
      });
  });

  return router;
}
