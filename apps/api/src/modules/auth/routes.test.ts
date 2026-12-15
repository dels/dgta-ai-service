import { MeResponseSchema } from '@dgta/shared';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app.js';
import { ManualClock } from '../../lib/clock.js';
import {
  cookieHeaderFrom,
  extractToken,
  fakeMailer,
  loginViaMagicLink,
  setCookieHeaders,
} from '../../test/authTestHelpers.js';
import { loginAsTestUser, startMockOidcProvider } from '../../test/mockOidcProvider.js';
import { testEnv } from '../../test/testEnv.js';
import { getTestPrisma, resetTestDb } from '../../test/testPrisma.js';
import type { Mailer } from './mailer.js';
import { OIDC_STATE_COOKIE_NAME } from './oidcStateCookie.js';
import { OidcStrategy } from './oidcStrategy.js';
import { MAGIC_LINK_RATE_LIMIT_MAX } from './rateLimit.js';

/**
 * `fakeMailer`, `setCookieHeaders`, `cookieHeaderFrom`, and `extractToken`
 * used to be defined inline in this file; they now live in
 * `apps/api/src/test/authTestHelpers.ts` (Task 8), which also added
 * `loginViaMagicLink` wrapping the full request-link -> verify -> cookie
 * flow (named deliberately distinctly from `mockOidcProvider.ts`'s unrelated
 * `loginAsTestUser`, imported separately below, to avoid a collision the
 * first draft of this extraction ran into). The full-cycle test below still
 * drives the magic-link flow manually: it specifically asserts on every
 * intermediate step (status codes, cookie flags, the re-verify-fails
 * behavior, CSRF enforcement), so collapsing it into the helper would lose
 * the very assertions it exists to make. The two simpler expiry/disabled
 * tests further down only need the end state (a valid cookie header) and
 * have been switched to the helper.
 */
function appWith(opts: { mailer?: Mailer; clock?: ManualClock } = {}) {
  return createApp({
    env: testEnv(),
    clock: opts.clock ?? new ManualClock(new Date('2026-01-01T00:00:00Z')),
    prisma: getTestPrisma(),
    mailer: opts.mailer ?? fakeMailer(),
  });
}

/** Every mock IdP started by `oidcAppWith` below, stopped in `afterEach`. */
let mockIdpsToStop: Array<Awaited<ReturnType<typeof startMockOidcProvider>>> = [];

afterEach(async () => {
  await Promise.all(mockIdpsToStop.map((idp) => idp.stop()));
  mockIdpsToStop = [];
});

/**
 * Builds a `createApp({ ..., authMode: 'oidc' })` instance wired to a fresh
 * mock IdP (not the default magic-link `appWith()` above). `clock` is
 * shared between the `OidcStrategy`'s pre-session-cookie TTL math and the
 * app itself, so a test can advance it to exercise expiry without any real
 * waiting. The mock IdP this starts is stopped automatically — see
 * `mockIdpsToStop`/`afterEach` above.
 */
async function oidcAppWith(
  clock: ManualClock = new ManualClock(new Date('2026-01-01T00:00:00Z')),
  mockIdpOptions: { emailVerified?: boolean | 'omit' } = {},
) {
  const mockIdp = await startMockOidcProvider('http://localhost:5173/api/auth/oidc/callback', clock, mockIdpOptions);
  mockIdpsToStop.push(mockIdp);

  const strategy = new OidcStrategy(getTestPrisma(), clock, {
    issuer: mockIdp.issuerUrl,
    clientId: mockIdp.clientId,
    clientSecret: mockIdp.clientSecret,
    redirectUri: mockIdp.redirectUri,
    allowInsecureRequests: true,
  });
  await strategy.init();

  const env = testEnv({
    AUTH_MODE: 'oidc',
    OIDC_ISSUER: mockIdp.issuerUrl,
    OIDC_CLIENT_ID: mockIdp.clientId,
    OIDC_CLIENT_SECRET: mockIdp.clientSecret,
  });

  const app = createApp({ env, clock, prisma: getTestPrisma(), oidcStrategy: strategy });
  return { app, mockIdp, env };
}

beforeEach(async () => {
  await resetTestDb();
});

describe('GET /api/auth/config (Fix 8 of the final whole-branch review, docs/decisions.md)', () => {
  it('reports authMode: "magic-link" with no session/cookie required', async () => {
    const app = appWith();
    const res = await request(app).get('/api/auth/config');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ authMode: 'magic-link' });
  });

  it('reports authMode: "oidc" when the server is configured for it', async () => {
    const { app } = await oidcAppWith();
    const res = await request(app).get('/api/auth/config');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ authMode: 'oidc' });
  });
});

describe('POST /api/auth/magic-link', () => {
  it('responds 202 with an identical body regardless of whether the email exists (no user enumeration)', async () => {
    const mailer = fakeMailer();
    const app = appWith({ mailer });
    await getTestPrisma().user.create({ data: { email: 'known@test.local', role: 'MEMBER', status: 'ACTIVE' } });

    const resKnown = await request(app).post('/api/auth/magic-link').send({ email: 'known@test.local' });
    const resUnknown = await request(app).post('/api/auth/magic-link').send({ email: 'unknown@test.local' });

    expect(resKnown.status).toBe(202);
    expect(resUnknown.status).toBe(202);
    expect(resKnown.body).toEqual(resUnknown.body);
    expect(resKnown.headers['content-type']).toBe(resUnknown.headers['content-type']);
    expect(resKnown.headers['content-length']).toBe(resUnknown.headers['content-length']);
    // The known address did get a real mail attempt; the unknown one didn't
    // — confirms the test actually distinguishes the two paths internally,
    // even though the HTTP response is indistinguishable.
    expect(mailer.send).toHaveBeenCalledTimes(1);
  });

  it('responds identically for a PENDING user and a DISABLED user as for an unknown address', async () => {
    const mailer = fakeMailer();
    const app = appWith({ mailer });
    await getTestPrisma().user.create({ data: { email: 'pending@test.local', role: 'MEMBER', status: 'PENDING' } });
    await getTestPrisma().user.create({ data: { email: 'disabled@test.local', role: 'MEMBER', status: 'DISABLED' } });

    const resUnknown = await request(app).post('/api/auth/magic-link').send({ email: 'unknown-2@test.local' });
    const resPending = await request(app).post('/api/auth/magic-link').send({ email: 'pending@test.local' });
    const resDisabled = await request(app).post('/api/auth/magic-link').send({ email: 'disabled@test.local' });

    expect(resPending.status).toBe(202);
    expect(resDisabled.status).toBe(202);
    expect(resPending.body).toEqual(resUnknown.body);
    expect(resDisabled.body).toEqual(resUnknown.body);
    expect(mailer.send).not.toHaveBeenCalled();
  });

  it('responds 202 even when the mailer rejects for a known, active user (mail-transport failure is not an enumeration oracle)', async () => {
    const failingMailer: { send: ReturnType<typeof vi.fn> } & Mailer = {
      send: vi.fn().mockRejectedValue(new Error('SMTP connection refused')),
    };
    const app = appWith({ mailer: failingMailer });
    await getTestPrisma().user.create({ data: { email: 'smtp-down@test.local', role: 'MEMBER', status: 'ACTIVE' } });

    const res = await request(app).post('/api/auth/magic-link').send({ email: 'smtp-down@test.local' });
    expect(res.status).toBe(202);
  });

  it('rejects an invalid email with 400', async () => {
    const app = appWith();
    const res = await request(app).post('/api/auth/magic-link').send({ email: 'not-an-email' });
    expect(res.status).toBe(400);
  });

  it('rate-limits repeated concurrent requests for the same email beyond the configured threshold', async () => {
    const app = appWith();
    const email = 'ratelimited@test.local';
    const responses = await Promise.all(
      Array.from({ length: 10 }, () => request(app).post('/api/auth/magic-link').send({ email })),
    );
    // Only asserting *some* 429 shows up: with all 10 requests fired
    // concurrently, the insert-then-count check means every response COULD
    // legitimately be 429 (all 10 AuditLog inserts can land before any
    // count() runs) — asserting "some 202" too would be a flaky assertion on
    // request scheduling, not on the rate limiter. The sequential test right
    // below already proves the 202 path deterministically.
    expect(responses.some((r) => r.status === 429)).toBe(true);
  });

  it('rate-limits by email: exactly the (MAX+1)-th sequential request for the same email is 429', async () => {
    const app = appWith();
    const email = 'sequential@test.local';

    for (let i = 0; i < MAGIC_LINK_RATE_LIMIT_MAX; i += 1) {
      const res = await request(app).post('/api/auth/magic-link').send({ email });
      expect(res.status).toBe(202);
    }
    const tripped = await request(app).post('/api/auth/magic-link').send({ email });
    expect(tripped.status).toBe(429);
  });

  it('rate-limits by IP across distinct emails: the (MAX+1)-th sequential request from the same client is 429 even with a fresh email each time', async () => {
    const app = appWith();

    for (let i = 0; i < MAGIC_LINK_RATE_LIMIT_MAX; i += 1) {
      const res = await request(app).post('/api/auth/magic-link').send({ email: `distinct-${i}@test.local` });
      expect(res.status).toBe(202);
    }
    const tripped = await request(app)
      .post('/api/auth/magic-link')
      .send({ email: `distinct-${MAGIC_LINK_RATE_LIMIT_MAX}@test.local` });
    expect(tripped.status).toBe(429);
  });

  it('honors TRUSTED_PROXY_HOPS when resolving the client IP for rate limiting: the real (leftmost) client IP is what gets limited, not the internal proxy hops appended after it', async () => {
    // Simulates the real chain this app expects in production: the
    // outermost (public-facing) host nginx hop resets X-Forwarded-For to
    // host nginx (the outermost, public-facing hop), then edge, then web's
    // nginx each append their own address — 3 total reverse-proxy hops
    // between the true client and this process, matching
    // TRUSTED_PROXY_HOPS=3 below. Verified empirically (not assumed) that
    // Express's `trust proxy` counts the DIRECT TCP peer (here: the test
    // harness's own connection, standing in for web's nginx) as the
    // nearest trusted hop automatically, so the value equals the total
    // hop count, not "hop count minus the nearest one".
    const app = createApp({
      env: testEnv({ TRUSTED_PROXY_HOPS: '3' }),
      clock: new ManualClock(new Date('2026-01-01T00:00:00Z')),
      prisma: getTestPrisma(),
      mailer: fakeMailer(),
    });
    const xffFor = (clientIp: string) => `${clientIp}, 10.0.0.1, 10.0.0.2`;

    for (let i = 0; i < MAGIC_LINK_RATE_LIMIT_MAX; i += 1) {
      const res = await request(app)
        .post('/api/auth/magic-link')
        .set('X-Forwarded-For', xffFor('203.0.113.9'))
        .send({ email: `trust-proxy-${i}@test.local` });
      expect(res.status).toBe(202);
    }
    const tripped = await request(app)
      .post('/api/auth/magic-link')
      .set('X-Forwarded-For', xffFor('203.0.113.9'))
      .send({ email: `trust-proxy-${MAGIC_LINK_RATE_LIMIT_MAX}@test.local` });
    expect(tripped.status).toBe(429);

    // A DIFFERENT true client IP, behind the exact same internal proxy
    // hops, gets its own fresh bucket — proving the limiter keys off the
    // resolved leftmost client address, not the raw header or the proxy
    // addresses nearest the server.
    const freshClient = await request(app)
      .post('/api/auth/magic-link')
      .set('X-Forwarded-For', xffFor('203.0.113.200'))
      .send({ email: 'trust-proxy-fresh-client@test.local' });
    expect(freshClient.status).toBe(202);
  });

  it('is not fooled by a client-forged leading X-Forwarded-For entry: a forged prefix beyond the trusted hop count is ignored, not treated as the client', async () => {
    const app = createApp({
      env: testEnv({ TRUSTED_PROXY_HOPS: '3' }),
      clock: new ManualClock(new Date('2026-01-01T00:00:00Z')),
      prisma: getTestPrisma(),
      mailer: fakeMailer(),
    });
    // A real client ("203.0.113.9") who tries to forge a spoofed leading
    // entry ("9.9.9.9") before the chain still ends up correctly resolved
    // to their own real IP: proxy-addr walks in exactly TRUSTED_PROXY_HOPS
    // entries from the right and stops there, so the forged prefix just
    // sits unused beyond that boundary. If this ever resolved to "9.9.9.9"
    // instead, a single attacker could mint an unlimited number of
    // independent rate-limit buckets for themselves.
    const forgedXff = '9.9.9.9, 203.0.113.9, 10.0.0.1, 10.0.0.2';

    for (let i = 0; i < MAGIC_LINK_RATE_LIMIT_MAX; i += 1) {
      const res = await request(app)
        .post('/api/auth/magic-link')
        .set('X-Forwarded-For', forgedXff)
        .send({ email: `trust-proxy-forged-${i}@test.local` });
      expect(res.status).toBe(202);
    }
    const tripped = await request(app)
      .post('/api/auth/magic-link')
      .set('X-Forwarded-For', forgedXff)
      .send({ email: `trust-proxy-forged-${MAGIC_LINK_RATE_LIMIT_MAX}@test.local` });
    expect(tripped.status).toBe(429);
  });

  it('writes an AuditLog row with a hashed (not raw) email and IP for every attempt, timestamped from the injected Clock', async () => {
    const app = appWith();
    await request(app).post('/api/auth/magic-link').send({ email: 'audited@test.local' });

    const rows = await getTestPrisma().auditLog.findMany({ where: { action: 'auth.magic_link_requested' } });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.targetId).not.toContain('audited@test.local');
    expect(rows[0]?.createdAt.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    const metadata = rows[0]?.metadata as { ipHash?: string } | null;
    expect(metadata?.ipHash).toBeDefined();
    expect(metadata?.ipHash).not.toContain('127.0.0.1');
    expect(metadata?.ipHash).not.toContain('::ffff:127.0.0.1');
  });
});

describe('GET /api/auth/me', () => {
  it('returns 401 when no session cookie is present', async () => {
    const app = appWith();
    const res = await request(app).get('/api/auth/me');
    expect(res.status).toBe(401);
  });
});

describe('requireAuth / CSRF integration on auth endpoints', () => {
  it('POST /api/auth/logout with no session returns 401 (and never reaches the CSRF check)', async () => {
    const app = appWith();
    const res = await request(app).post('/api/auth/logout');
    expect(res.status).toBe(401);
  });
});

describe('full magic-link cycle: request-link -> verify -> /me -> logout -> /me 401', () => {
  it('request-link -> verify -> cookie-based /me -> logout -> /me 401', async () => {
    const mailer = fakeMailer();
    const clock = new ManualClock(new Date('2026-01-01T00:00:00Z'));
    const app = appWith({ mailer, clock });

    await getTestPrisma().user.create({ data: { email: 'cycle@test.local', role: 'MEMBER', status: 'ACTIVE' } });

    const requestRes = await request(app).post('/api/auth/magic-link').send({ email: 'cycle@test.local' });
    expect(requestRes.status).toBe(202);
    expect(mailer.send).toHaveBeenCalledTimes(1);

    const [msg] = mailer.send.mock.calls[0] as [{ text: string }];
    const token = extractToken(msg.text);

    const verifyRes = await request(app).post('/api/auth/verify').send({ token });
    expect(verifyRes.status).toBe(200);
    // Parsing with the shared Zod schema (rather than `expect(...).toEqual({
    // id: expect.any(String), ... })`) both validates the response shape
    // and sidesteps `@typescript-eslint/no-unsafe-assignment` on superagent's
    // untyped `Response.body` — `.parse()`'s return type is the schema's
    // real inferred type, not `any`.
    const verifiedMe = MeResponseSchema.parse(verifyRes.body);
    expect(verifiedMe.email).toBe('cycle@test.local');
    expect(verifiedMe.role).toBe('MEMBER');

    const cookies = setCookieHeaders(verifyRes);
    expect(cookies.length).toBeGreaterThan(0);
    const sessionCookie = cookies.find((c) => c.startsWith('dgta_session='));
    const csrfCookie = cookies.find((c) => c.startsWith('dgta_csrf='));
    expect(sessionCookie).toBeDefined();
    expect(sessionCookie).toContain('HttpOnly');
    expect(sessionCookie).toContain('SameSite=Lax');
    expect(csrfCookie).toBeDefined();
    expect(csrfCookie).not.toContain('HttpOnly');

    const authedCookieHeader = cookieHeaderFrom(cookies);
    const csrfToken = csrfCookie!.split(';')[0]!.split('=')[1]!;

    // Re-verifying the same (now-consumed) token must fail.
    const reverifyRes = await request(app).post('/api/auth/verify').send({ token });
    expect(reverifyRes.status).toBe(401);

    const meRes = await request(app).get('/api/auth/me').set('Cookie', authedCookieHeader);
    expect(meRes.status).toBe(200);
    const me = MeResponseSchema.parse(meRes.body);
    expect(me.email).toBe('cycle@test.local');
    expect(me.role).toBe('MEMBER');

    // Logout without the CSRF header is rejected.
    const logoutNoCsrf = await request(app).post('/api/auth/logout').set('Cookie', authedCookieHeader);
    expect(logoutNoCsrf.status).toBe(403);

    // Logout with a wrong CSRF header is rejected.
    const logoutWrongCsrf = await request(app)
      .post('/api/auth/logout')
      .set('Cookie', authedCookieHeader)
      .set('X-CSRF-Token', 'wrong-token');
    expect(logoutWrongCsrf.status).toBe(403);

    // Logout with the correct CSRF header succeeds and clears the session.
    const logoutRes = await request(app)
      .post('/api/auth/logout')
      .set('Cookie', authedCookieHeader)
      .set('X-CSRF-Token', csrfToken);
    expect(logoutRes.status).toBe(204);

    const meAfterLogout = await request(app).get('/api/auth/me').set('Cookie', authedCookieHeader);
    expect(meAfterLogout.status).toBe(401);
  });

  it('a session expires after 30 days (injected Clock advanced, no real waiting): /me returns 401 past that point', async () => {
    const mailer = fakeMailer();
    const clock = new ManualClock(new Date('2026-01-01T00:00:00Z'));
    const app = appWith({ mailer, clock });

    await getTestPrisma().user.create({ data: { email: 'expiring@test.local', role: 'MEMBER', status: 'ACTIVE' } });
    const { cookieHeader } = await loginViaMagicLink(app, mailer, 'expiring@test.local');

    const meBeforeExpiry = await request(app).get('/api/auth/me').set('Cookie', cookieHeader);
    expect(meBeforeExpiry.status).toBe(200);

    clock.advance(1000 * 60 * 60 * 24 * 31); // 31 days — same app instance, same Clock

    const meAfterExpiry = await request(app).get('/api/auth/me').set('Cookie', cookieHeader);
    expect(meAfterExpiry.status).toBe(401);
  });

  it('a session whose user has since been disabled is treated as unauthenticated and its cookies are cleared', async () => {
    const mailer = fakeMailer();
    const clock = new ManualClock(new Date('2026-01-01T00:00:00Z'));
    const app = appWith({ mailer, clock });

    await getTestPrisma().user.create({ data: { email: 'soon-disabled@test.local', role: 'MEMBER', status: 'ACTIVE' } });
    const { cookieHeader } = await loginViaMagicLink(app, mailer, 'soon-disabled@test.local');

    await getTestPrisma().user.update({ where: { email: 'soon-disabled@test.local' }, data: { status: 'DISABLED' } });

    const meRes = await request(app).get('/api/auth/me').set('Cookie', cookieHeader);
    expect(meRes.status).toBe(401);
    const cookies = setCookieHeaders(meRes);
    expect(cookies.some((c) => c.startsWith('dgta_session=;'))).toBe(true);
  });
});

describe('OIDC auth routes', () => {
  it('GET /api/auth/oidc/login 404s when env.authMode is "magic-link" (the default) — no dead-end UI entry point', async () => {
    const app = appWith();
    const res = await request(app).get('/api/auth/oidc/login');
    expect(res.status).toBe(404);
  });

  it('GET /api/auth/oidc/callback 404s when env.authMode is "magic-link" (the default)', async () => {
    const app = appWith();
    const res = await request(app).get('/api/auth/oidc/callback');
    expect(res.status).toBe(404);
  });

  it('in oidc mode, GET /api/auth/oidc/login redirects to the IdP authorization endpoint and sets the pre-session cookie', async () => {
    const { app, mockIdp } = await oidcAppWith();

    const res = await request(app).get('/api/auth/oidc/login');

    expect(res.status).toBe(302);
    expect(res.headers['location']).toContain(mockIdp.issuerUrl);
    const cookies = setCookieHeaders(res);
    expect(cookies.some((c) => c.startsWith(`${OIDC_STATE_COOKIE_NAME}=`))).toBe(true);
  });

  it('completes a full OIDC login round trip through the real routes: login -> mock IdP -> callback sets a real session and creates a user', async () => {
    const { app, mockIdp, env } = await oidcAppWith();

    const loginRes = await request(app).get('/api/auth/oidc/login');
    const authorizationUrl = loginRes.headers['location'] as string;
    const preSessionCookie = cookieHeaderFrom(setCookieHeaders(loginRes));

    const { code, returnedState } = await loginAsTestUser(mockIdp.issuerUrl, authorizationUrl);

    const callbackRes = await request(app)
      .get('/api/auth/oidc/callback')
      .query({ code, state: returnedState })
      .set('Cookie', preSessionCookie);

    expect(callbackRes.status).toBe(303);
    expect(callbackRes.headers['location']).toBe(env.appUrl);

    const sessionCookies = setCookieHeaders(callbackRes);
    expect(sessionCookies.some((c) => c.startsWith('dgta_session='))).toBe(true);
    expect(sessionCookies.some((c) => c.startsWith('dgta_csrf='))).toBe(true);
    // The single-use pre-session cookie must be cleared on the way out.
    expect(sessionCookies.some((c) => c.startsWith(`${OIDC_STATE_COOKIE_NAME}=;`))).toBe(true);

    const user = await getTestPrisma().user.findFirstOrThrow();
    expect(user.status).toBe('ACTIVE');

    const meRes = await request(app)
      .get('/api/auth/me')
      .set('Cookie', cookieHeaderFrom(sessionCookies));
    expect(meRes.status).toBe(200);
  });

  it('callback with no pre-session cookie at all is rejected (400), not treated as a valid but empty login', async () => {
    const { app } = await oidcAppWith();
    const res = await request(app).get('/api/auth/oidc/callback').query({ code: 'irrelevant', state: 'irrelevant' });
    expect(res.status).toBe(400);
  });

  it('callback with a tampered/garbage pre-session cookie is rejected (400)', async () => {
    const { app } = await oidcAppWith();
    const res = await request(app)
      .get('/api/auth/oidc/callback')
      .query({ code: 'irrelevant', state: 'irrelevant' })
      .set('Cookie', `${OIDC_STATE_COOKIE_NAME}=not-a-valid-signed-cookie-value`);
    expect(res.status).toBe(400);
  });

  it('callback with an expired pre-session cookie is rejected (400) — injected Clock advanced, no real waiting', async () => {
    const clock = new ManualClock(new Date('2026-01-01T00:00:00Z'));
    const { app } = await oidcAppWith(clock);

    const loginRes = await request(app).get('/api/auth/oidc/login');
    const preSessionCookie = cookieHeaderFrom(setCookieHeaders(loginRes));

    clock.advance(1000 * 60 * 11); // past the 10-minute pre-session TTL

    const callbackRes = await request(app)
      .get('/api/auth/oidc/callback')
      .query({ code: 'irrelevant', state: 'irrelevant' })
      .set('Cookie', preSessionCookie);

    expect(callbackRes.status).toBe(400);
  });

  it('callback whose state parameter does not match the pre-session cookie is rejected (401), with no session cookie set', async () => {
    const { app, mockIdp } = await oidcAppWith();

    const loginRes = await request(app).get('/api/auth/oidc/login');
    const authorizationUrl = loginRes.headers['location'] as string;
    const preSessionCookie = cookieHeaderFrom(setCookieHeaders(loginRes));

    // A real, successfully-completed IdP login — the attack this models is
    // a callback request whose `state` query param has been tampered with
    // in transit (or replayed with a mismatched one), not a failure at the
    // IdP itself.
    const { code } = await loginAsTestUser(mockIdp.issuerUrl, authorizationUrl);

    const callbackRes = await request(app)
      .get('/api/auth/oidc/callback')
      .query({ code, state: 'tampered-state-value' })
      .set('Cookie', preSessionCookie);

    expect(callbackRes.status).toBe(401);
    const cookies = setCookieHeaders(callbackRes);
    expect(cookies.some((c) => c.startsWith('dgta_session='))).toBe(false);
  });

  it('rejects a callback with 401 when the IdP reports email_verified: false (Fix 3 of the final whole-branch review, docs/decisions.md)', async () => {
    const { app, mockIdp } = await oidcAppWith(undefined, { emailVerified: false });

    const loginRes = await request(app).get('/api/auth/oidc/login');
    const authorizationUrl = loginRes.headers['location'] as string;
    const preSessionCookie = cookieHeaderFrom(setCookieHeaders(loginRes));

    const { code, returnedState } = await loginAsTestUser(mockIdp.issuerUrl, authorizationUrl);

    const callbackRes = await request(app)
      .get('/api/auth/oidc/callback')
      .query({ code, state: returnedState })
      .set('Cookie', preSessionCookie);

    expect(callbackRes.status).toBe(401);
    const cookies = setCookieHeaders(callbackRes);
    expect(cookies.some((c) => c.startsWith('dgta_session='))).toBe(false);
    expect(await getTestPrisma().user.count()).toBe(0);
  });
});

describe('magic-link routes are unmounted when env.authMode is "oidc" (Fix 3 of the final whole-branch review, docs/decisions.md)', () => {
  it('POST /api/auth/magic-link 404s in oidc mode', async () => {
    const { app } = await oidcAppWith();
    const res = await request(app).post('/api/auth/magic-link').send({ email: 'someone@example.com' });
    expect(res.status).toBe(404);
  });

  it('POST /api/auth/verify 404s in oidc mode', async () => {
    const { app } = await oidcAppWith();
    const res = await request(app).post('/api/auth/verify').send({ token: 'irrelevant' });
    expect(res.status).toBe(404);
  });
});
