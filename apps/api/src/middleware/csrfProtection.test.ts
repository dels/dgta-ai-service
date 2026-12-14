import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { issueCsrfToken } from '../lib/csrf.js';
import { problemDetailsMiddleware } from '../lib/errors.js';
import { csrfProtection } from './csrfProtection.js';

const CSRF_SECRET = 'a-fake-session-csrf-secret';

function appWithCsrf() {
  const app = express();
  app.use(express.json());
  // Simulates sessionMiddleware having already run and found a valid session.
  app.use((req, _res, next) => {
    if (req.get('x-simulate-session') === '1') {
      req.csrfSecret = CSRF_SECRET;
    }
    next();
  });
  app.use(csrfProtection({ exemptPaths: ['/exempt'] }));
  app.post('/mutate', (_req, res) => res.status(200).json({ ok: true }));
  app.post('/exempt', (_req, res) => res.status(200).json({ ok: true }));
  app.get('/read', (_req, res) => res.status(200).json({ ok: true }));
  app.use(problemDetailsMiddleware());
  return app;
}

describe('csrfProtection', () => {
  it('always allows GET requests through, even with no session and no token', async () => {
    const res = await request(appWithCsrf()).get('/read');
    expect(res.status).toBe(200);
  });

  it('allows an exempt path through even without a session or token', async () => {
    const res = await request(appWithCsrf()).post('/exempt');
    expect(res.status).toBe(200);
  });

  it('passes a mutating request through when there is no session at all (defers to requireAuth downstream)', async () => {
    const res = await request(appWithCsrf()).post('/mutate');
    expect(res.status).toBe(200);
  });

  it('rejects a mutating request with a session but no X-CSRF-Token header', async () => {
    const res = await request(appWithCsrf()).post('/mutate').set('X-Simulate-Session', '1');
    expect(res.status).toBe(403);
  });

  it('rejects a mutating request with a session and a wrong X-CSRF-Token header', async () => {
    const res = await request(appWithCsrf())
      .post('/mutate')
      .set('X-Simulate-Session', '1')
      .set('X-CSRF-Token', 'wrong-token');
    expect(res.status).toBe(403);
  });

  it('allows a mutating request with a session and the correct X-CSRF-Token header', async () => {
    const res = await request(appWithCsrf())
      .post('/mutate')
      .set('X-Simulate-Session', '1')
      .set('X-CSRF-Token', issueCsrfToken(CSRF_SECRET));
    expect(res.status).toBe(200);
  });
});
