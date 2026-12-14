import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from './app.js';
import { ManualClock } from './lib/clock.js';
import { testEnv } from './test/testEnv.js';

function fakePrisma(): PrismaClient {
  return { $queryRaw: () => Promise.resolve([{ ok: 1 }]) } as unknown as PrismaClient;
}

function app() {
  return createApp({ env: testEnv(), clock: new ManualClock(new Date()), prisma: fakePrisma() });
}

describe('createApp', () => {
  it('allows CORS requests from the configured APP_URL origin', async () => {
    const res = await request(app())
      .get('/health/live')
      .set('Origin', 'http://localhost:5173');
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:5173');
  });

  it('does not allow CORS requests from a foreign origin', async () => {
    const res = await request(app())
      .get('/health/live')
      .set('Origin', 'https://evil.example');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('sets a restrictive Content-Security-Policy header', async () => {
    const res = await request(app()).get('/health/live');
    const csp = res.headers['content-security-policy'];
    expect(csp).toBeDefined();
    expect(csp).toContain("default-src 'self'");
    // style-src allows exactly `'self'` plus four specific SHA-256 hashes,
    // one per <style>-element injection observed in a real browser against
    // the real built SPA (sonner's <Toaster>, Radix UI's ScrollArea
    // scrollbar-hiding rule, and react-remove-scroll-bar's body-scroll-lock
    // compensation style, added in Task 13's second fix round) — see this
    // file's own app.ts comment for the full evidence, including the one
    // hash's OS-dependent-content caveat. Deliberately NOT 'unsafe-inline'
    // (broader than necessary). Extracts the full style-src directive value
    // and asserts it exactly (not a substring check) — a `toContain` check
    // here would pass even if a future change silently widened or narrowed
    // the hash list, which is exactly what this test exists to catch.
    const styleSrcDirective = csp
      ?.split(';')
      .map((directive: string) => directive.trim())
      .find((directive: string) => directive.startsWith('style-src'));
    expect(styleSrcDirective).toBe(
      "style-src 'self' 'sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=' " +
        "'sha256-StEaX+se6YS7pqjzrzMIA0KaX9zF/8zAhvQXZAe5epY=' " +
        "'sha256-vGQdhYJbTuF+M8iCn1IZCHpdkiICocWHDq4qnQF4Rjw=' " +
        "'sha256-nzTgYzXYDNe6BAHiiI7NNlfK8n/auuOAhh2t92YvuXo='",
    );
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain("script-src 'self' 'unsafe-inline'");
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toContain('unsafe-eval');
  });

  it('rejects a JSON body larger than the configured 256kb limit with exactly 413, before routing', async () => {
    // POST to a path with no registered route handler on purpose: express.json()
    // runs before routing, so an oversized body on *any* path must still be
    // rejected with 413 rather than falling through to a 404.
    //
    // 300_000 chars (~300kb) exceeds both the configured 256kb limit AND
    // express.json()'s own default (100kb) — a strict `413` assertion alone
    // does not pin the *configured* 256kb value, since it would still pass
    // even if `limit: '256kb'` were deleted entirely (falling back to the
    // 100kb default would still reject a 300kb body with 413). The next
    // test below closes that gap with a body sized specifically between the
    // two limits.
    const res = await request(app())
      .post('/health/live')
      .set('Content-Type', 'application/json')
      .send({ big: 'x'.repeat(300_000) });
    expect(res.status).toBe(413);
    expect(res.headers['content-type']).toContain('application/problem+json');
  });

  it('accepts a JSON body between the default 100kb limit and the configured 256kb limit (pins the configured value, not just the default)', async () => {
    // ~150kb: comfortably above express.json()'s 100kb default (would 413
    // if `limit: '256kb'` were silently removed from app.ts) and comfortably
    // below the configured 256kb limit. No POST route exists at this path,
    // so a body this size parsing successfully surfaces as 404 (routing
    // failure), not 413 (parsing failure) — proving the body itself made it
    // past express.json() intact.
    const res = await request(app())
      .post('/health/live')
      .set('Content-Type', 'application/json')
      .send({ big: 'x'.repeat(150_000) });
    expect(res.status).toBe(404);
  });

  it('renders a route that throws as application/problem+json via the error middleware', async () => {
    // /health/ready's dependency-failure path exercises problemDetailsMiddleware
    // end-to-end through the real createApp wiring (not just errors.test.ts's
    // standalone app).
    const failingApp = createApp({
      env: testEnv(),
      clock: new ManualClock(new Date()),
      prisma: { $queryRaw: () => Promise.reject(new Error('boom')) } as unknown as PrismaClient,
    });
    const res = await request(failingApp).get('/health/ready');
    expect(res.status).toBe(503);
    expect(res.headers['content-type']).toContain('application/problem+json');
  });

  it('throws immediately when env.authMode is "oidc" but no oidcStrategy was provided', () => {
    // A misconfiguration, not an intentional mode: silently booting without
    // OIDC routes would make them 404 exactly like magic-link mode, hiding
    // the fact that AUTH_MODE=oidc was actually requested — see
    // oidcStrategy.test.ts/routes.test.ts for the cases where one IS
    // provided.
    expect(() =>
      createApp({
        env: testEnv({ AUTH_MODE: 'oidc' }),
        clock: new ManualClock(new Date()),
        prisma: fakePrisma(),
      }),
    ).toThrow(/oidcStrategy/);
  });
});
