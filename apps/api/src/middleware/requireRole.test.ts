import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { problemDetailsMiddleware } from '../lib/errors.js';
import { requireRole } from './requireRole.js';

/**
 * No route in this task actually uses `requireRole` yet (no admin-only
 * endpoint exists in Plan 1's Task 6 scope) — exercised directly here
 * against a throwaway Express app, the same pattern errors.test.ts uses for
 * `problemDetailsMiddleware` in isolation.
 */
function appWithRole(role: 'MEMBER' | 'ADMIN') {
  const app = express();
  app.use((req, _res, next) => {
    const header = req.get('x-test-user');
    if (header) {
      const [id, userRole] = header.split(':');
      req.user = { id: id!, email: `${id}@test.local`, role: userRole as 'MEMBER' | 'ADMIN' };
    }
    next();
  });
  app.get('/admin-only', requireRole(role), (_req, res) => {
    res.status(200).json({ ok: true });
  });
  app.use(problemDetailsMiddleware());
  return app;
}

describe('requireRole', () => {
  it('responds 401 when no user is authenticated', async () => {
    const res = await request(appWithRole('ADMIN')).get('/admin-only');
    expect(res.status).toBe(401);
  });

  it('responds 403 when the authenticated user has a different role', async () => {
    const res = await request(appWithRole('ADMIN')).get('/admin-only').set('X-Test-User', 'u1:MEMBER');
    expect(res.status).toBe(403);
  });

  it('allows the request through when the authenticated user has the required role', async () => {
    const res = await request(appWithRole('ADMIN')).get('/admin-only').set('X-Test-User', 'u1:ADMIN');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });
});
