import pino from 'pino';
import { pinoHttp } from 'pino-http';
import type { RequestHandler } from 'express';
import type { AppEnv } from '../config/env.js';

/**
 * Privacy-by-design redaction (spec section 13: "keine Gesprächsinhalte in
 * technischen Logs" — no conversation content in technical logs). Applied
 * once, here, at the logger level, so no call site anywhere in the app can
 * accidentally leak a message body, a system prompt, a password, or a
 * member's email address into a log line.
 *
 * Each field is listed both as a bare top-level key (`content`) and as a
 * wildcard one level down (`*.content`) — pino's redaction (fast-redact)
 * does not apply a `*.x` wildcard path to a top-level `x` key, only to an
 * `x` nested one level under some other key, so both forms are needed to
 * cover a field regardless of how deeply it is nested in a given log call.
 */
const REDACT_PATHS = [
  'req.headers.cookie',
  'req.headers.authorization',
  'res.headers["set-cookie"]',
  // pino-http's default request serializer (pino-std-serializers) adds
  // req.remoteAddress/req.remotePort from the raw socket — every request
  // log line would otherwise carry a member's raw IP address at the
  // default 'info' level, which is exactly the kind of indirectly
  // identifying data this app's privacy-by-design pattern hashes before
  // persisting anywhere else (see Task 6's Session.ipHash/AuditLog
  // metadata.ipHash) — logs get the same treatment, by redaction instead of
  // hashing since nothing here needs the value back out of a log line.
  'req.remoteAddress',
  'req.remotePort',
  'password',
  '*.password',
  'content',
  '*.content',
  'systemPrompt',
  '*.systemPrompt',
  'email',
  '*.email',
];

/**
 * Builds the application's pino logger. `destination` defaults to stdout
 * (pino's normal behavior when none is given) and is overridable only so
 * tests can capture output without touching the real stdout stream.
 */
export function createLogger(env: AppEnv, destination?: NodeJS.WritableStream): pino.Logger {
  const options: pino.LoggerOptions = {
    level: env.logLevel,
    redact: { paths: REDACT_PATHS, censor: '[redacted]' },
  };
  return destination ? pino(options, destination) : pino(options);
}

/** Express middleware that logs each request/response using the given logger, attaching it to `req.log`. */
export function createHttpLogger(logger: pino.Logger): RequestHandler {
  return pinoHttp({ logger });
}
