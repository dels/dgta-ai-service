import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../app.js';
import { ManualClock } from '../../lib/clock.js';
import { testEnv } from '../../test/testEnv.js';

function fakePrisma(): PrismaClient {
  return { $queryRaw: () => Promise.resolve([{ ok: 1 }]) } as unknown as PrismaClient;
}

describe('GET /metrics', () => {
  it('returns 200 with Prometheus exposition-format content and the configured revision', async () => {
    const app = createApp({ env: testEnv({ GIT_HASH: 'deadbeef' }), clock: new ManualClock(new Date()), prisma: fakePrisma() });
    const res = await request(app).get('/metrics');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain');
    expect(res.text).toContain('build_info{revision="deadbeef"} 1');
  });

  it('records this very request itself once it completes', async () => {
    const app = createApp({ env: testEnv(), clock: new ManualClock(new Date()), prisma: fakePrisma() });
    await request(app).get('/health/live');
    const res = await request(app).get('/metrics');
    expect(res.text).toContain('http_request_duration_seconds_count{method="GET",route="/health/live",status_code="200"}');
  });
});
