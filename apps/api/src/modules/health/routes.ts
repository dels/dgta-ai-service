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
 *
 * Both responses include `revision` (the image's baked `GIT_HASH`, "unknown"
 * outside a real container build — see env.ts) — this is what a blue-green
 * deploy's cutover step polls to confirm a newly-started instance is
 * actually running the exact commit it just built, before sending it live
 * traffic (see
 * docs/superpowers/specs/2026-12-15-blue-green-deploy-and-monitoring-design.md's
 * Phase 2), and what Phase 3's Prometheus scrape later exposes as
 * `build_info{revision=...}`.
 */
export function createHealthRouter(deps: { prisma: PrismaClient; gitHash: string }): Router {
  const router = Router();

  router.get('/live', (_req, res) => {
    res.status(200).json({ status: 'ok', revision: deps.gitHash });
  });

  router.get('/ready', (req, res, next) => {
    deps.prisma
      .$queryRaw`SELECT 1`
      .then(() => {
        res.status(200).json({ status: 'ok', revision: deps.gitHash });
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
