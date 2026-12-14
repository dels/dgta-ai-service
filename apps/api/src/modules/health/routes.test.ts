import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../app.js';
import { ManualClock } from '../../lib/clock.js';
import { testEnv } from '../../test/testEnv.js';

function fakePrisma(overrides: Partial<{ $queryRaw: () => Promise<unknown> }> = {}): PrismaClient {
  return {
    $queryRaw: overrides.$queryRaw ?? (() => Promise.resolve([{ ok: 1 }])),
  } as unknown as PrismaClient;
}

describe('health routes', () => {
  it('GET /health/live always returns 200', async () => {
    const app = createApp({ env: testEnv(), clock: new ManualClock(new Date()), prisma: fakePrisma() });
    const res = await request(app).get('/health/live');
    expect(res.status).toBe(200);
  });

  it('GET /health/ready returns 200 when the database responds', async () => {
    const app = createApp({ env: testEnv(), clock: new ManualClock(new Date()), prisma: fakePrisma() });
    const res = await request(app).get('/health/ready');
    expect(res.status).toBe(200);
  });

  it('GET /health/ready returns 503 with a problem-details body when the database is unreachable, without leaking the underlying error', async () => {
    const app = createApp({
      env: testEnv(),
      clock: new ManualClock(new Date()),
      prisma: fakePrisma({ $queryRaw: () => Promise.reject(new Error('connection refused at 10.0.0.5:5432')) }),
    });
    const res = await request(app).get('/health/ready');
    expect(res.status).toBe(503);
    expect(res.headers['content-type']).toContain('application/problem+json');
    const body = res.body as { title?: string; status?: number };
    expect(body).toMatchObject({ status: 503 });
    expect(JSON.stringify(body)).not.toContain('10.0.0.5');
  });
});
