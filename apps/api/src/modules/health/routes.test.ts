import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../app.js';
import { ManualClock } from '../../lib/clock.js';
import { testEnv } from '../../test/testEnv.js';
import { createGenerationRegistry } from '../conversations/streamService.js';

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

  it('GET /health/live and /health/ready both default revision to "unknown" when GIT_HASH is unset', async () => {
    const app = createApp({ env: testEnv(), clock: new ManualClock(new Date()), prisma: fakePrisma() });
    const live = await request(app).get('/health/live');
    const ready = await request(app).get('/health/ready');
    expect(live.body).toMatchObject({ revision: 'unknown' });
    expect(ready.body).toMatchObject({ revision: 'unknown' });
  });

  it('GET /health/live and /health/ready both report the configured GIT_HASH as revision', async () => {
    const app = createApp({
      env: testEnv({ GIT_HASH: 'a1b2c3d4' }),
      clock: new ManualClock(new Date()),
      prisma: fakePrisma(),
    });
    const live = await request(app).get('/health/live');
    const ready = await request(app).get('/health/ready');
    expect(live.body).toMatchObject({ revision: 'a1b2c3d4' });
    expect(ready.body).toMatchObject({ revision: 'a1b2c3d4' });
  });

  it('GET /health/live reports 0 activeGenerations for a fresh registry', async () => {
    const app = createApp({ env: testEnv(), clock: new ManualClock(new Date()), prisma: fakePrisma() });
    const res = await request(app).get('/health/live');
    expect(res.body).toMatchObject({ activeGenerations: 0 });
  });

  it('GET /health/live reports the real in-flight count from the shared GenerationRegistry', async () => {
    const generationRegistry = createGenerationRegistry();
    const app = createApp({
      env: testEnv(),
      clock: new ManualClock(new Date()),
      prisma: fakePrisma(),
      generationRegistry,
    });
    let resolve!: () => void;
    generationRegistry.trackInFlight(new Promise<void>((r) => { resolve = r; }));

    const res = await request(app).get('/health/live');
    expect(res.body).toMatchObject({ activeGenerations: 1 });

    resolve();
    await generationRegistry.waitForIdle();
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
