import { Router } from 'express';
import type { Metrics } from '../../lib/metrics.js';

/**
 * Mounted at `/metrics` (see app.ts) — reached the same way `/api/*` is
 * (web's nginx proxies it through to whichever slot is active), never
 * published on its own container port. No auth: Prometheus itself has no
 * session to authenticate with, and this project's nginx layers
 * deliberately never forward this path to the public internet (see
 * modules/health/routes.ts's own comment on the identical reasoning for
 * `/health/*`).
 */
export function createMetricsRouter(deps: { metrics: Metrics }): Router {
  const router = Router();

  router.get('/', (_req, res, next) => {
    deps.metrics.register
      .metrics()
      .then((body) => {
        res.set('Content-Type', deps.metrics.register.contentType);
        res.send(body);
      })
      .catch(next);
  });

  return router;
}
