import { beforeEach, describe, expect, it } from 'vitest';
import { ManualClock } from '../../lib/clock.js';
import { hashToken } from '../../lib/crypto.js';
import { getTestPrisma, resetTestDb } from '../../test/testPrisma.js';
import { SessionService } from './sessionService.js';

let clock: ManualClock;
let sessions: SessionService;
let userId: string;

beforeEach(async () => {
  await resetTestDb();
  clock = new ManualClock(new Date('2026-01-01T00:00:00Z'));
  sessions = new SessionService(getTestPrisma(), clock);
  const user = await getTestPrisma().user.create({
    data: { email: `u-${crypto.randomUUID()}@test.local`, role: 'MEMBER', status: 'ACTIVE' },
  });
  userId = user.id;
});

describe('SessionService', () => {
  it('creates a session that verify() resolves back to the same user', async () => {
    const { rawToken } = await sessions.create(userId, {});
    const result = await sessions.verify(rawToken);
    expect(result?.userId).toBe(userId);
  });

  it('rejects an unknown token', async () => {
    expect(await sessions.verify('not-a-real-token')).toBeNull();
  });

  it('rejects a token after its session has expired', async () => {
    const { rawToken } = await sessions.create(userId, {});
    clock.advance(1000 * 60 * 60 * 24 * 31); // 31 days
    expect(await sessions.verify(rawToken)).toBeNull();
  });

  it('rejects a token after revoke()', async () => {
    const { rawToken, sessionId } = await sessions.create(userId, {});
    await sessions.revoke(sessionId);
    expect(await sessions.verify(rawToken)).toBeNull();
  });

  it('revokeAllForUser invalidates every session for that user', async () => {
    const a = await sessions.create(userId, {});
    const b = await sessions.create(userId, {});
    await sessions.revokeAllForUser(userId);
    expect(await sessions.verify(a.rawToken)).toBeNull();
    expect(await sessions.verify(b.rawToken)).toBeNull();
  });

  it('never persists the raw token or the raw IP, only their hashes', async () => {
    const ip = '203.0.113.42';
    const { rawToken, sessionId } = await sessions.create(userId, { ip, userAgent: 'test-agent' });
    const row = await getTestPrisma().session.findUniqueOrThrow({ where: { id: sessionId } });
    expect(row.tokenHash).toBe(hashToken(rawToken));
    expect(row.tokenHash).not.toBe(rawToken);
    expect(row.ipHash).toBe(hashToken(ip));
    expect(row.ipHash).not.toBe(ip);
    expect(row.userAgent).toBe('test-agent');
  });

  it('computes expiresAt and createdAt from the injected Clock, not the real clock', async () => {
    const { expiresAt, sessionId } = await sessions.create(userId, {});
    const row = await getTestPrisma().session.findUniqueOrThrow({ where: { id: sessionId } });
    expect(row.createdAt.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(expiresAt.toISOString()).toBe('2026-01-31T00:00:00.000Z');
    expect(row.expiresAt.toISOString()).toBe('2026-01-31T00:00:00.000Z');
  });

  it('updates lastSeenAt (from the injected Clock) on a successful verify()', async () => {
    const { rawToken, sessionId } = await sessions.create(userId, {});
    clock.advance(1000 * 60 * 5); // 5 minutes
    await sessions.verify(rawToken);
    const row = await getTestPrisma().session.findUniqueOrThrow({ where: { id: sessionId } });
    expect(row.lastSeenAt.toISOString()).toBe('2026-01-01T00:05:00.000Z');
  });
});
