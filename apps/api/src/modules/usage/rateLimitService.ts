import type { PrismaClient } from '@prisma/client';
import type { Clock } from '../../lib/clock.js';

export interface CheckRateLimitParams {
  userId: string;
  perMinuteLimit: number;
  perDayLimit: number;
  perMonthLimit: number;
}

export type CheckRateLimitResult = { allowed: true } | { allowed: false; retryAfterSeconds?: number };

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;

function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function startOfUtcMonth(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

function startOfNextUtcMonth(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
}

/** Always at least 1 second — never tells a caller to retry "in 0 seconds". */
function secondsUntil(now: Date, target: Date): number {
  return Math.max(1, Math.ceil((target.getTime() - now.getTime()) / 1000));
}

/**
 * Counts the member's `Generation` rows in three windows and rejects on whichever is exceeded
 * first (checked in minute → day → month order — an arbitrary but deterministic precedence, since
 * a caller exceeding more than one window at once only needs a single rejection reason).
 *
 * The per-minute window is a SLIDING 60-second window from `clock.now()`. The per-day and
 * per-month windows are UTC CALENDAR boundaries (midnight UTC today / the 1st of the UTC month at
 * 00:00), per spec — not sliding 24h/30d windows. All three read `clock.now()` exactly once up
 * front so the three window boundaries and the three counts are all computed against the same
 * instant.
 */
export async function checkRateLimit(
  prisma: PrismaClient,
  clock: Clock,
  params: CheckRateLimitParams,
): Promise<CheckRateLimitResult> {
  const now = clock.now();

  const minuteWindowStart = new Date(now.getTime() - MINUTE_MS);
  const dayWindowStart = startOfUtcDay(now);
  const monthWindowStart = startOfUtcMonth(now);

  const [minuteCount, dayCount, monthCount] = await Promise.all([
    prisma.generation.count({ where: { userId: params.userId, createdAt: { gte: minuteWindowStart } } }),
    prisma.generation.count({ where: { userId: params.userId, createdAt: { gte: dayWindowStart } } }),
    prisma.generation.count({ where: { userId: params.userId, createdAt: { gte: monthWindowStart } } }),
  ]);

  if (minuteCount >= params.perMinuteLimit) {
    // Sliding window: the earliest soon-to-expire request in the window determines when a slot
    // frees up, not a fixed calendar boundary.
    const oldestInWindow = await prisma.generation.findFirst({
      where: { userId: params.userId, createdAt: { gte: minuteWindowStart } },
      orderBy: { createdAt: 'asc' },
    });
    const retryAfterSeconds = oldestInWindow
      ? secondsUntil(now, new Date(oldestInWindow.createdAt.getTime() + MINUTE_MS))
      : 60;
    return { allowed: false, retryAfterSeconds };
  }

  if (dayCount >= params.perDayLimit) {
    return { allowed: false, retryAfterSeconds: secondsUntil(now, new Date(dayWindowStart.getTime() + DAY_MS)) };
  }

  if (monthCount >= params.perMonthLimit) {
    return { allowed: false, retryAfterSeconds: secondsUntil(now, startOfNextUtcMonth(now)) };
  }

  return { allowed: true };
}
