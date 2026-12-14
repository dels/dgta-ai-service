import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Hand-rolled HMAC-based synchronizer-token CSRF scheme (the unmaintained
 * `csurf` package is deliberately not used — see docs/decisions.md). The
 * session's `csrfSecret` (a random opaque value generated once at session
 * creation, see sessionService.ts) never leaves the server except inside
 * the httpOnly session cookie's server-side record; what the client reads
 * back and echoes as `X-CSRF-Token` is this HMAC derivation of it, not the
 * secret itself.
 */
const CSRF_HMAC_MESSAGE = 'csrf';

/** Derives the CSRF token a client should echo back, from a session's `csrfSecret`. */
export function issueCsrfToken(csrfSecret: string): string {
  return createHmac('sha256', csrfSecret).update(CSRF_HMAC_MESSAGE).digest('base64url');
}

/**
 * Timing-safe comparison of a submitted CSRF token against the one that
 * would be issued for `csrfSecret`. Never throws — `timingSafeEqual`
 * requires equal-length buffers, so a length mismatch (including garbage or
 * empty input) short-circuits to `false` first rather than letting it throw.
 */
export function verifyCsrfToken(csrfSecret: string, submittedToken: string): boolean {
  const expected = Buffer.from(issueCsrfToken(csrfSecret));
  const submitted = Buffer.from(submittedToken);
  if (expected.length !== submitted.length) {
    return false;
  }
  return timingSafeEqual(expected, submitted);
}
