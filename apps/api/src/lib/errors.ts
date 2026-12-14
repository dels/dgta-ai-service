import { STATUS_CODES } from 'node:http';
import type { ErrorRequestHandler } from 'express';

/**
 * RFC 9457 "Problem Details for HTTP APIs" body shape.
 * https://www.rfc-editor.org/rfc/rfc9457
 */
export interface ProblemDetailsBody {
  type: string;
  title: string;
  status: number;
  detail?: string;
  instance?: string;
}

/**
 * Throw this anywhere downstream of {@link problemDetailsMiddleware} to
 * produce a precise `application/problem+json` response. Any other thrown
 * error is treated as unexpected: logged in full server-side, never echoed
 * to the client beyond a generic 500 body.
 */
export class ProblemDetailsError extends Error {
  readonly status: number;
  readonly title: string;
  readonly detail: string | undefined;
  readonly type: string;
  readonly instance: string | undefined;

  constructor(opts: { status: number; title: string; detail?: string; type?: string; instance?: string }) {
    super(opts.detail ?? opts.title);
    this.name = 'ProblemDetailsError';
    this.status = opts.status;
    this.title = opts.title;
    this.detail = opts.detail;
    this.type = opts.type ?? 'about:blank';
    this.instance = opts.instance;
  }

  toBody(): ProblemDetailsBody {
    const body: ProblemDetailsBody = {
      type: this.type,
      title: this.title,
      status: this.status,
    };
    if (this.detail !== undefined) {
      body.detail = this.detail;
    }
    if (this.instance !== undefined) {
      body.instance = this.instance;
    }
    return body;
  }
}

interface MinimalLogger {
  error: (...args: unknown[]) => void;
}

/** Fallback used when no logger is supplied and the request has no `req.log` (e.g. unit tests). */
const consoleFallbackLogger: MinimalLogger = {
  error: (...args: unknown[]) => {
    // Last-resort fallback only; app.ts always wires a real pino-http logger.
    console.error(...args);
  },
};

/**
 * Express 4-arg error-handling middleware, registered last by `createApp`.
 * - A thrown {@link ProblemDetailsError} is rendered verbatim as
 *   `application/problem+json`.
 * - An error that is already marked as "safe to expose" with a 4xx status
 *   (e.g. body-parser's payload-too-large / malformed-JSON errors, which set
 *   `.status`/`.statusCode` + `.expose === true`) is passed through as a
 *   problem-details body with a generic detail — never the raw parser
 *   message/stack, but still the correct 4xx status instead of a misleading
 *   500.
 * - Anything else is logged at `error` level (the real `Error` object under
 *   the `err` key, never string-concatenated into the message, so the
 *   logger's own serializer/redaction handles it) and answered with a
 *   generic 500 `about:blank` body — the original message/stack never
 *   reaches the client.
 */
export function problemDetailsMiddleware(opts?: { logger?: MinimalLogger }): ErrorRequestHandler {
  return (rawErr: unknown, req, res, next) => {
    if (res.headersSent) {
      next(rawErr);
      return;
    }

    const logger = opts?.logger ?? (req as { log?: MinimalLogger }).log ?? consoleFallbackLogger;

    if (rawErr instanceof ProblemDetailsError) {
      res.status(rawErr.status).type('application/problem+json').json(rawErr.toBody());
      return;
    }

    const exposedStatus = exposedHttpErrorStatus(rawErr);
    if (exposedStatus !== undefined) {
      const body: ProblemDetailsBody = {
        type: 'about:blank',
        title: httpErrorTitle(exposedStatus),
        status: exposedStatus,
      };
      res.status(exposedStatus).type('application/problem+json').json(body);
      return;
    }

    logger.error({ err: rawErr }, 'Unhandled error');
    const body: ProblemDetailsBody = {
      type: 'about:blank',
      title: 'Internal Server Error',
      status: 500,
    };
    res.status(500).type('application/problem+json').json(body);
  };
}

/**
 * Returns the 4xx status of an error that explicitly marked itself safe to
 * expose to clients (e.g. body-parser's `PayloadTooLargeError` /
 * malformed-JSON `SyntaxError`, both of which set `.status`/`.statusCode`
 * plus `.expose = true`), or `undefined` for anything else. Only the status
 * code is trusted — never the error's own `message`, which may contain
 * internal detail (file paths, parser internals).
 */
function exposedHttpErrorStatus(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null) {
    return undefined;
  }
  const candidate = err as { status?: unknown; statusCode?: unknown; expose?: unknown };
  const status = typeof candidate.status === 'number' ? candidate.status : candidate.statusCode;
  if (typeof status === 'number' && status >= 400 && status < 500 && candidate.expose === true) {
    return status;
  }
  return undefined;
}

/**
 * RFC 9457 says that with `type: 'about:blank'`, `title` SHOULD be the
 * generic status-code phrase (e.g. "Payload Too Large" for 413). `node:http`
 * already maintains that exact mapping — reuse it instead of hand-rolling a
 * partial switch that would otherwise miss statuses this app doesn't happen
 * to have a test for yet (e.g. 415 Unsupported Media Type, which body-parser
 * can also emit for a bad charset/encoding).
 */
function httpErrorTitle(status: number): string {
  return STATUS_CODES[status] ?? 'Bad Request';
}
