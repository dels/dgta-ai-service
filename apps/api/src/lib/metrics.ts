// @prometheus-io/client is the official successor to the now-deprecated
// `prom-client` package (same maintainers/API, renamed — see its own
// README: "This package was previously published as `prom-client`"). It
// has NO default export (confirmed against its actual index.d.ts) — only
// named exports, so this imports them directly rather than relying on a
// synthetic default via esModuleInterop.
import { Registry, Gauge, Histogram, collectDefaultMetrics } from '@prometheus-io/client';
import type { Request, RequestHandler, Response } from 'express';
import type { GenerationRegistry } from '../modules/conversations/streamService.js';

/**
 * Prometheus metrics for Phase 3's monitoring host
 * (docs/superpowers/specs/2026-12-15-blue-green-deploy-and-monitoring-design.md). Mounted at
 * `/metrics`, reached the same way `/api/*` is (web's nginx proxies it to whichever slot is
 * currently active — see apps/web/nginx.conf.template), NOT published on its own container
 * port. A single Registry per process, built once in `createApp` and handed to both the route
 * (to serve it) and the `/metrics` route's request-timing middleware (to record into it).
 */
export interface Metrics {
  register: Registry;
  requestTimingMiddleware: RequestHandler;
}

export function createMetrics(deps: { gitHash: string; generationRegistry: GenerationRegistry }): Metrics {
  const register = new Registry();
  collectDefaultMetrics({ register });

  // Value is always 1 — the `revision` LABEL is the payload (standard
  // Prometheus "info metric" pattern). Phase 3's alerting compares this
  // against the SHA bin/deploy-remote writes to .deploy-state/<env>-last-deploy
  // to detect a stuck/failed deploy (a running container whose own
  // build_info never updates to match the last attempted deploy).
  const buildInfo = new Gauge({
    name: 'build_info',
    help: 'Build information for this process. Value is always 1; the revision label is the payload.',
    labelNames: ['revision'],
    registers: [register],
  });
  buildInfo.set({ revision: deps.gitHash }, 1);

  // `collect()` re-reads the live count on every scrape rather than being
  // updated imperatively from elsewhere — this is the exact same count
  // bin/deploy-remote's wait_for_drain() polls via /health/live (see that
  // route's own comment), now also visible as a time series so Phase 3 can
  // alert on (e.g.) a deploy that's been draining far longer than the
  // ~180s bound bin/deploy-remote itself gives up at. Must be a regular
  // function, not an arrow function, so `this` binds to the gauge instance
  // (confirmed against the package's own README).
  new Gauge({
    name: 'active_generations',
    help: 'Number of in-flight AI generations on this process right now.',
    registers: [register],
    collect(this: Gauge) {
      this.set(deps.generationRegistry.activeCount());
    },
  });

  const httpRequestDuration = new Histogram({
    name: 'http_request_duration_seconds',
    help: 'HTTP request duration in seconds.',
    labelNames: ['method', 'route', 'status_code'],
    registers: [register],
  });

  // Labels by the matched ROUTE PATTERN (e.g. "/:id/messages/stream"), never
  // the raw request path — a raw path label would mint a brand new,
  // ever-growing time series per conversation/assistant ID (a well-known
  // Prometheus cardinality-explosion mistake). `req.route` is only set
  // AFTER Express has matched a route, so this reads it in the
  // `res.on('finish', ...)` callback (after routing/handling has
  // completed), not up front.
  const requestTimingMiddleware: RequestHandler = (req: Request, res: Response, next) => {
    const start = process.hrtime.bigint();
    res.on('finish', () => {
      // Express's own `Request.route` type is too loose to narrow `.path`
      // off directly without an unsafe-member-access lint error — it's
      // always a plain `{ path: string }` once set, so a small local
      // interface for exactly that shape is clearer than disabling the
      // lint rule.
      const route = req.route as { path: string } | undefined;
      const routePath = route ? `${req.baseUrl}${route.path}` : 'unmatched';
      const durationSeconds = Number(process.hrtime.bigint() - start) / 1e9;
      httpRequestDuration.observe(
        { method: req.method, route: routePath, status_code: String(res.statusCode) },
        durationSeconds,
      );
    });
    next();
  };

  return { register, requestTimingMiddleware };
}
