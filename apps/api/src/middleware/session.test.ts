import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { ManualClock } from '../lib/clock.js';
import { problemDetailsMiddleware } from '../lib/errors.js';
import { SessionService } from '../modules/auth/sessionService.js';
import { getTestPrisma, resetTestDb } from '../test/testPrisma.js';
import { CSRF_COOKIE_NAME, SESSION_COOKIE_NAME, sessionMiddleware } from './session.js';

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

function appWithSessionMiddleware() {
  const app = express();
  app.use(
    // cookie-parser is wired at app.ts level; a minimal hand-rolled
    // substitute here keeps this a focused unit test of sessionMiddleware
    // alone rather than re-pulling in the whole app.
    (req, _res, next) => {
      const cookieHeader = req.headers.cookie;
      const parsed: Record<string, string> = {};
      if (cookieHeader) {
        for (const part of cookieHeader.split(';')) {
          const [key, value] = part.trim().split('=');
          if (key && value !== undefined) {
            parsed[key] = decodeURIComponent(value);
          }
        }
      }
      req.cookies = parsed;
      next();
    },
  );
  app.use(sessionMiddleware({ sessions, prisma: getTestPrisma() }));
  app.get('/whoami', (req, res) => {
    res.status(200).json({ user: req.user ?? null });
  });
  app.use(problemDetailsMiddleware());
  return app;
}

describe('sessionMiddleware', () => {
  it('leaves req.user undefined (and never touches the DB) when no session cookie is present', async () => {
    const res = await request(appWithSessionMiddleware()).get('/whoami');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ user: null });
  });

  it('leaves req.user undefined for an unknown/garbage session cookie', async () => {
    const res = await request(appWithSessionMiddleware())
      .get('/whoami')
      .set('Cookie', `${SESSION_COOKIE_NAME}=not-a-real-token`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ user: null });
  });

  it('attaches req.user for a valid session cookie', async () => {
    const { rawToken } = await sessions.create(userId, {});
    const res = await request(appWithSessionMiddleware())
      .get('/whoami')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${rawToken}`);
    expect(res.status).toBe(200);
    const body = res.body as { user: { id: string } | null };
    expect(body.user?.id).toBe(userId);
  });

  it('leaves req.user undefined and clears both cookies for a cryptographically valid session whose user has been disabled', async () => {
    const { rawToken } = await sessions.create(userId, {});
    await getTestPrisma().user.update({ where: { id: userId }, data: { status: 'DISABLED' } });

    const res = await request(appWithSessionMiddleware())
      .get('/whoami')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${rawToken}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ user: null });
    const setCookie = res.headers['set-cookie'] as unknown;
    const cookies = Array.isArray(setCookie) ? (setCookie as string[]) : [];
    expect(cookies.some((c) => c.startsWith(`${SESSION_COOKIE_NAME}=;`))).toBe(true);
    expect(cookies.some((c) => c.startsWith(`${CSRF_COOKIE_NAME}=;`))).toBe(true);
  });
});
