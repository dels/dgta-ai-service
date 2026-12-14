import { beforeEach, describe, expect, it } from 'vitest';
import { ManualClock } from '../../lib/clock.js';
import { getTestPrisma, resetTestDb } from '../../test/testPrisma.js';
import {
  checkMagicLinkRateLimit,
  EMAIL_HASH_TARGET_TYPE,
  MAGIC_LINK_RATE_LIMIT_MAX,
  MAGIC_LINK_RATE_LIMIT_WINDOW_MS,
  MAGIC_LINK_REQUESTED_ACTION,
} from './rateLimit.js';

let clock: ManualClock;

beforeEach(async () => {
  await resetTestDb();
  clock = new ManualClock(new Date('2026-01-01T00:00:00Z'));
});

/** Writes one AuditLog row the same shape routes.ts writes on every magic-link request attempt. */
async function recordAttempt(opts: { emailHash: string; ipHash: string; createdAt: Date }): Promise<void> {
  await getTestPrisma().auditLog.create({
    data: {
      action: MAGIC_LINK_REQUESTED_ACTION,
      targetType: EMAIL_HASH_TARGET_TYPE,
      targetId: opts.emailHash,
      metadata: { ipHash: opts.ipHash },
      createdAt: opts.createdAt,
    },
  });
}

describe('checkMagicLinkRateLimit', () => {
  it('does not limit when there are no prior attempts', async () => {
    const result = await checkMagicLinkRateLimit(getTestPrisma(), clock, {
      emailHash: 'email-a',
      ipHash: 'ip-a',
    });
    expect(result).toEqual({ emailLimited: false, ipLimited: false });
  });

  it(`does not limit at exactly ${MAGIC_LINK_RATE_LIMIT_MAX} prior attempts for the same email+ip`, async () => {
    for (let i = 0; i < MAGIC_LINK_RATE_LIMIT_MAX; i += 1) {
      await recordAttempt({ emailHash: 'email-a', ipHash: 'ip-a', createdAt: clock.now() });
    }
    const result = await checkMagicLinkRateLimit(getTestPrisma(), clock, {
      emailHash: 'email-a',
      ipHash: 'ip-a',
    });
    expect(result).toEqual({ emailLimited: false, ipLimited: false });
  });

  it(`limits by email once more than ${MAGIC_LINK_RATE_LIMIT_MAX} attempts exist for that email`, async () => {
    for (let i = 0; i < MAGIC_LINK_RATE_LIMIT_MAX + 1; i += 1) {
      await recordAttempt({ emailHash: 'email-a', ipHash: `ip-${i}`, createdAt: clock.now() });
    }
    const result = await checkMagicLinkRateLimit(getTestPrisma(), clock, {
      emailHash: 'email-a',
      ipHash: 'ip-fresh',
    });
    expect(result.emailLimited).toBe(true);
  });

  it(`limits by IP once more than ${MAGIC_LINK_RATE_LIMIT_MAX} attempts exist for that IP, independent of the email used each time`, async () => {
    for (let i = 0; i < MAGIC_LINK_RATE_LIMIT_MAX + 1; i += 1) {
      await recordAttempt({ emailHash: `email-${i}`, ipHash: 'ip-a', createdAt: clock.now() });
    }
    const result = await checkMagicLinkRateLimit(getTestPrisma(), clock, {
      emailHash: 'email-fresh',
      ipHash: 'ip-a',
    });
    expect(result.ipLimited).toBe(true);
    expect(result.emailLimited).toBe(false);
  });

  it('does not limit by IP when ipHash is undefined (e.g. req.ip unavailable)', async () => {
    for (let i = 0; i < MAGIC_LINK_RATE_LIMIT_MAX + 5; i += 1) {
      await recordAttempt({ emailHash: `email-${i}`, ipHash: 'ip-a', createdAt: clock.now() });
    }
    const result = await checkMagicLinkRateLimit(getTestPrisma(), clock, {
      emailHash: 'email-fresh-2',
      ipHash: undefined,
    });
    expect(result.ipLimited).toBe(false);
  });

  it('ignores attempts outside the rate-limit window (uses the injected Clock, not DB-default timestamps)', async () => {
    for (let i = 0; i < MAGIC_LINK_RATE_LIMIT_MAX + 1; i += 1) {
      await recordAttempt({ emailHash: 'email-old', ipHash: 'ip-old', createdAt: clock.now() });
    }
    clock.advance(MAGIC_LINK_RATE_LIMIT_WINDOW_MS + 1);
    const result = await checkMagicLinkRateLimit(getTestPrisma(), clock, {
      emailHash: 'email-old',
      ipHash: 'ip-old',
    });
    expect(result).toEqual({ emailLimited: false, ipLimited: false });
  });
});
