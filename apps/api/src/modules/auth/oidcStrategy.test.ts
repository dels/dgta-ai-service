import { randomPKCECodeVerifier } from 'openid-client';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ManualClock } from '../../lib/clock.js';
import { getTestPrisma, resetTestDb } from '../../test/testPrisma.js';
import { loginAsTestUser, startMockOidcProvider, TEST_USER_EMAIL } from '../../test/mockOidcProvider.js';
import { OidcLoginRejectedError, OidcStrategy } from './oidcStrategy.js';

/**
 * A fresh mock IdP (and a fresh `resetTestDb()`) per test, rather than the
 * brief's literal `beforeAll`/`afterAll` sharing one instance across every
 * `it` — this project's DB-isolation convention
 * (`apps/api/src/test/testPrisma.ts`) requires `resetTestDb()` between
 * tests, and recreating the mock IdP alongside it keeps its in-memory
 * grant/session storage from ever leaking state across tests too (on top
 * of the DB). `afterEach` (not a manual `stop()` call at the end of each
 * `it`) guarantees the mock server's ephemeral port is always released even
 * when an assertion throws mid-test.
 */
let mockIdp: Awaited<ReturnType<typeof startMockOidcProvider>>;
let strategy: OidcStrategy;
let clock: ManualClock;

beforeEach(async () => {
  await resetTestDb();
  clock = new ManualClock(new Date('2026-01-01T00:00:00Z'));
  mockIdp = await startMockOidcProvider(undefined, clock);
  strategy = new OidcStrategy(getTestPrisma(), clock, {
    issuer: mockIdp.issuerUrl,
    clientId: mockIdp.clientId,
    clientSecret: mockIdp.clientSecret,
    redirectUri: mockIdp.redirectUri,
    allowInsecureRequests: true,
  });
  await strategy.init();
});

afterEach(async () => {
  await mockIdp.stop();
});

afterAll(async () => {
  await getTestPrisma().$disconnect();
});

describe('OidcStrategy', () => {
  it('completes a full authorization-code + PKCE round trip and creates a local user', async () => {
    const { url, state, nonce, codeVerifier } = await strategy.buildAuthorizationUrl();
    const { code, returnedState } = await loginAsTestUser(mockIdp.issuerUrl, url);
    expect(returnedState).toBe(state);

    const { userId } = await strategy.handleCallback({
      code,
      state: returnedState,
      expectedState: state,
      nonce,
      codeVerifier,
    });

    const user = await getTestPrisma().user.findUniqueOrThrow({ where: { id: userId } });
    expect(user.status).toBe('ACTIVE');
    expect(user.email).toBe(TEST_USER_EMAIL);

    const membership = await getTestPrisma().membership.findUniqueOrThrow({ where: { userId } });
    expect(membership.provider).toContain('oidc');
  });

  it('logging in twice with the same external identity reuses the same local user', async () => {
    const first = await strategy.buildAuthorizationUrl();
    const { code: code1, returnedState: returnedState1 } = await loginAsTestUser(mockIdp.issuerUrl, first.url);
    const { userId: userId1 } = await strategy.handleCallback({
      code: code1,
      state: returnedState1,
      expectedState: first.state,
      nonce: first.nonce,
      codeVerifier: first.codeVerifier,
    });

    const second = await strategy.buildAuthorizationUrl();
    const { code: code2, returnedState: returnedState2 } = await loginAsTestUser(mockIdp.issuerUrl, second.url);
    const { userId: userId2 } = await strategy.handleCallback({
      code: code2,
      state: returnedState2,
      expectedState: second.state,
      nonce: second.nonce,
      codeVerifier: second.codeVerifier,
    });

    expect(userId2).toBe(userId1);
    expect(await getTestPrisma().user.count()).toBe(1);
    expect(await getTestPrisma().membership.count()).toBe(1);
  });

  it('rejects a callback whose state does not match the one issued for this flow', async () => {
    const { url, nonce, codeVerifier } = await strategy.buildAuthorizationUrl();
    const { code } = await loginAsTestUser(mockIdp.issuerUrl, url);

    await expect(
      strategy.handleCallback({
        code,
        state: 'tampered-state',
        expectedState: 'original-state',
        nonce,
        codeVerifier,
      }),
    ).rejects.toThrow();

    // No side effect from the rejected attempt — a thrown callback must not
    // still have created a User/Membership row.
    expect(await getTestPrisma().user.count()).toBe(0);
  });

  it('rejects a callback whose nonce does not match the one issued for this flow', async () => {
    const { url, state, codeVerifier } = await strategy.buildAuthorizationUrl();
    const { code, returnedState } = await loginAsTestUser(mockIdp.issuerUrl, url);

    await expect(
      strategy.handleCallback({
        code,
        state: returnedState,
        expectedState: state,
        nonce: 'tampered-nonce',
        codeVerifier,
      }),
    ).rejects.toThrow();

    expect(await getTestPrisma().user.count()).toBe(0);
  });

  it('rejects a callback presenting the wrong PKCE code_verifier', async () => {
    const { url, state, nonce } = await strategy.buildAuthorizationUrl();
    const { code, returnedState } = await loginAsTestUser(mockIdp.issuerUrl, url);

    // Must be a syntactically VALID PKCE code_verifier (RFC 7636: 43-128
    // characters) that is simply the WRONG one — a too-short/malformed
    // string would be rejected as malformed before the PKCE comparison
    // against the authorization request's code_challenge ever runs, which
    // would make this test pass for the wrong reason.
    const wrongCodeVerifier = randomPKCECodeVerifier();

    await expect(
      strategy.handleCallback({
        code,
        state: returnedState,
        expectedState: state,
        nonce,
        codeVerifier: wrongCodeVerifier,
      }),
    ).rejects.toThrow();

    expect(await getTestPrisma().user.count()).toBe(0);
  });

  it('round-trips correctly even when OIDC_ISSUER is configured with a trailing slash', async () => {
    const trailingSlashStrategy = new OidcStrategy(getTestPrisma(), clock, {
      issuer: `${mockIdp.issuerUrl}/`,
      clientId: mockIdp.clientId,
      clientSecret: mockIdp.clientSecret,
      redirectUri: mockIdp.redirectUri,
      allowInsecureRequests: true,
    });
    await trailingSlashStrategy.init();

    const { url, state, nonce, codeVerifier } = await trailingSlashStrategy.buildAuthorizationUrl();
    const { code, returnedState } = await loginAsTestUser(mockIdp.issuerUrl, url);

    const { userId } = await trailingSlashStrategy.handleCallback({
      code,
      state: returnedState,
      expectedState: state,
      nonce,
      codeVerifier,
    });

    const user = await getTestPrisma().user.findUniqueOrThrow({ where: { id: userId } });
    expect(user.status).toBe('ACTIVE');
  });

  it('rejects a repeat login for an external identity whose local user has since been disabled', async () => {
    const first = await strategy.buildAuthorizationUrl();
    const { code: code1, returnedState: returnedState1 } = await loginAsTestUser(mockIdp.issuerUrl, first.url);
    const { userId } = await strategy.handleCallback({
      code: code1,
      state: returnedState1,
      expectedState: first.state,
      nonce: first.nonce,
      codeVerifier: first.codeVerifier,
    });

    await getTestPrisma().user.update({ where: { id: userId }, data: { status: 'DISABLED' } });

    const second = await strategy.buildAuthorizationUrl();
    const { code: code2, returnedState: returnedState2 } = await loginAsTestUser(mockIdp.issuerUrl, second.url);

    await expect(
      strategy.handleCallback({
        code: code2,
        state: returnedState2,
        expectedState: second.state,
        nonce: second.nonce,
        codeVerifier: second.codeVerifier,
      }),
    ).rejects.toThrow();

    const user = await getTestPrisma().user.findUniqueOrThrow({ where: { id: userId } });
    expect(user.status).toBe('DISABLED');
  });

  it('rejects a first-ever OIDC login whose email already belongs to a different local account, without linking it', async () => {
    await getTestPrisma().user.create({
      data: { email: TEST_USER_EMAIL, role: 'MEMBER', status: 'ACTIVE' },
    });

    const { url, state, nonce, codeVerifier } = await strategy.buildAuthorizationUrl();
    const { code, returnedState } = await loginAsTestUser(mockIdp.issuerUrl, url);

    await expect(
      strategy.handleCallback({ code, state: returnedState, expectedState: state, nonce, codeVerifier }),
    ).rejects.toThrow();

    // Still exactly the one pre-existing user — no new User/Membership row,
    // and the existing one was never given a Membership it didn't have.
    expect(await getTestPrisma().user.count()).toBe(1);
    expect(await getTestPrisma().membership.count()).toBe(0);
  });

  describe('email_verified (Fix 3 of the final whole-branch review, docs/decisions.md)', () => {
    it('rejects a login whose email_verified claim is explicitly false, and creates no User/Membership row', async () => {
      const unverifiedIdp = await startMockOidcProvider(undefined, clock, { emailVerified: false });
      try {
        const unverifiedStrategy = new OidcStrategy(getTestPrisma(), clock, {
          issuer: unverifiedIdp.issuerUrl,
          clientId: unverifiedIdp.clientId,
          clientSecret: unverifiedIdp.clientSecret,
          redirectUri: unverifiedIdp.redirectUri,
          allowInsecureRequests: true,
        });
        await unverifiedStrategy.init();

        const { url, state, nonce, codeVerifier } = await unverifiedStrategy.buildAuthorizationUrl();
        const { code, returnedState } = await loginAsTestUser(unverifiedIdp.issuerUrl, url);

        await expect(
          unverifiedStrategy.handleCallback({ code, state: returnedState, expectedState: state, nonce, codeVerifier }),
        ).rejects.toThrow(OidcLoginRejectedError);

        expect(await getTestPrisma().user.count()).toBe(0);
        expect(await getTestPrisma().membership.count()).toBe(0);
      } finally {
        await unverifiedIdp.stop();
      }
    });

    it('rejects a login whose claims omit email_verified entirely — fails closed (absent is treated as NOT verified, never silently trusted)', async () => {
      const omittedIdp = await startMockOidcProvider(undefined, clock, { emailVerified: 'omit' });
      try {
        const omittedStrategy = new OidcStrategy(getTestPrisma(), clock, {
          issuer: omittedIdp.issuerUrl,
          clientId: omittedIdp.clientId,
          clientSecret: omittedIdp.clientSecret,
          redirectUri: omittedIdp.redirectUri,
          allowInsecureRequests: true,
        });
        await omittedStrategy.init();

        const { url, state, nonce, codeVerifier } = await omittedStrategy.buildAuthorizationUrl();
        const { code, returnedState } = await loginAsTestUser(omittedIdp.issuerUrl, url);

        await expect(
          omittedStrategy.handleCallback({ code, state: returnedState, expectedState: state, nonce, codeVerifier }),
        ).rejects.toThrow(OidcLoginRejectedError);

        expect(await getTestPrisma().user.count()).toBe(0);
      } finally {
        await omittedIdp.stop();
      }
    });

    it('still accepts a login whose email_verified claim is explicitly true (the pre-existing, un-regressed happy path)', async () => {
      // Uses the shared beforeEach mockIdp/strategy (email_verified: true by default) — this is
      // the exact same flow the very first test in this file already exercises; restated here
      // explicitly, next to the two rejection cases above, so the three together read as one
      // complete decision table rather than leaving the accept case implicit.
      const { url, state, nonce, codeVerifier } = await strategy.buildAuthorizationUrl();
      const { code, returnedState } = await loginAsTestUser(mockIdp.issuerUrl, url);

      const { userId } = await strategy.handleCallback({ code, state: returnedState, expectedState: state, nonce, codeVerifier });

      const user = await getTestPrisma().user.findUniqueOrThrow({ where: { id: userId } });
      expect(user.status).toBe('ACTIVE');
    });
  });
});
