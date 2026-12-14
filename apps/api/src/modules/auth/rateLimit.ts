import type { PrismaClient } from '@prisma/client';
import type { Clock } from '../../lib/clock.js';

/**
 * DB-backed rate-limiting constants for the magic-link request endpoint
 * (same future-admin-config-constant pattern as SessionService's
 * `SESSION_TTL_MS` / MagicLinkStrategy's `MAGIC_LINK_TOKEN_TTL_MS`). "5 per
 * 15 minutes" is a starting constant per the brief, not derived from any
 * spec number.
 *
 * Deliberately implemented over the existing `AuditLog` table (not a new
 * table, not `express-rate-limit`'s default in-memory store) — counting
 * rows is both the whole rate-limit mechanism AND leaves a permanent record
 * of every request attempt. This is Postgres-backed, shared across however
 * many API instances run concurrently, and survives a restart — the Global
 * Constraints forbid any process-local counter for exactly this reason.
 */
export const MAGIC_LINK_RATE_LIMIT_MAX = 5;
export const MAGIC_LINK_RATE_LIMIT_WINDOW_MS = 1000 * 60 * 15; // 15 minutes

export const MAGIC_LINK_REQUESTED_ACTION = 'auth.magic_link_requested';
export const EMAIL_HASH_TARGET_TYPE = 'email_hash';

export interface RateLimitCheck {
  emailLimited: boolean;
  ipLimited: boolean;
}

/**
 * Counts `AuditLog` rows for the magic-link-requested action within the
 * rate-limit window, by email hash (`targetType`/`targetId` — uses the
 * existing `@@index([targetType, targetId])`) and, independently, by IP
 * hash (stored in `metadata.ipHash`, matched via Prisma's JSON `path`
 * filter — no supporting index; acceptable at this app's ~2,000-member
 * scale, revisit only if measured as a bottleneck).
 *
 * The caller (routes.ts) writes this request's own `AuditLog` row BEFORE
 * calling this function, so the current attempt is always included in both
 * counts — the correct boundary is therefore "count is strictly greater
 * than the max", not "count is at least the max": the 1st through
 * `MAGIC_LINK_RATE_LIMIT_MAX`-th requests in a window each see a count at
 * or below the max (allowed); the `(MAGIC_LINK_RATE_LIMIT_MAX + 1)`-th is
 * the first to see a count above it (limited).
 */
export async function checkMagicLinkRateLimit(
  prisma: PrismaClient,
  clock: Clock,
  keys: { emailHash: string; ipHash: string | undefined },
): Promise<RateLimitCheck> {
  const windowStart = new Date(clock.now().getTime() - MAGIC_LINK_RATE_LIMIT_WINDOW_MS);

  const emailCount = await prisma.auditLog.count({
    where: {
      action: MAGIC_LINK_REQUESTED_ACTION,
      targetType: EMAIL_HASH_TARGET_TYPE,
      targetId: keys.emailHash,
      createdAt: { gte: windowStart },
    },
  });

  let ipCount = 0;
  if (keys.ipHash !== undefined) {
    ipCount = await prisma.auditLog.count({
      where: {
        action: MAGIC_LINK_REQUESTED_ACTION,
        metadata: { path: ['ipHash'], equals: keys.ipHash },
        createdAt: { gte: windowStart },
      },
    });
  }

  return {
    emailLimited: emailCount > MAGIC_LINK_RATE_LIMIT_MAX,
    ipLimited: ipCount > MAGIC_LINK_RATE_LIMIT_MAX,
  };
}
