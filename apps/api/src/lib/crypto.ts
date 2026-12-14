import { createHash, randomBytes } from 'node:crypto';

/**
 * Generates a cryptographically random, URL-safe opaque token (256 bits of
 * entropy, base64url-encoded — no padding, no `+`/`/`). Used for session
 * tokens, CSRF secrets, and magic-link tokens: anywhere this app needs a
 * value that goes straight into a cookie or a URL query string and must be
 * unguessable.
 */
export function generateOpaqueToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Deterministic one-way hash (SHA-256, hex-encoded) of an opaque secret
 * (raw session token, raw magic-link token) or a value this codebase must
 * never persist verbatim (an email address used as an AuditLog `targetId`,
 * a client IP address used as a `Session`/`MagicLinkToken` `ipHash`). Only
 * the hash is ever stored; the input is looked up again by re-hashing the
 * value presented at verification time, never by decrypting anything.
 *
 * Note: this is unkeyed SHA-256, not an HMAC. For an opaque 256-bit random
 * token this is as strong as HMAC (nothing to brute-force). For a
 * low-entropy input (an email address, an IPv4 address) it is NOT resistant
 * to a dictionary/rainbow-table attack — anyone with a candidate list of
 * emails or IPs can confirm membership by hashing candidates themselves.
 * Flagged in this task's report as a follow-up: switch those two call sites
 * to an HMAC keyed with a server secret (e.g. SESSION_SECRET) if that
 * threat model matters before this ships.
 */
export function hashToken(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}
