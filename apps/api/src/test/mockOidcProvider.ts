import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateKeyPairSync } from 'node:crypto';
import Provider from 'oidc-provider';
import type { Clock } from '../lib/clock.js';

/**
 * Test-only, fully in-process OpenID Connect identity provider (`oidc-provider`
 * 9.16.1), used exclusively by `oidcStrategy.test.ts` (and later route-level
 * tests) to exercise a real authorization-code + PKCE round trip without any
 * network call to a real IdP. Never imported from non-test code.
 */
export const TEST_USER_SUB = 'test-user-sub-001';
export const TEST_USER_EMAIL = 'test-member@example.test';

interface MockOidcProviderHandle {
  issuerUrl: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  stop(): Promise<void>;
}

/**
 * Minimal in-process storage adapter — `oidc-provider` ships its own
 * `MemoryAdapter`, but it's an internal module (`lib/adapters/memory_adapter.js`,
 * not part of the package's public `exports`), and passing no `adapter` at
 * all makes the library emit a `console.warn` on every boot ("a quick start
 * development-only in-memory adapter is used...") — this project's test
 * output must stay warning-free (see CLAUDE.md), so a tiny adapter
 * implementing the same documented `Adapter` contract (`upsert`/`find`/
 * `findByUid`/`findByUserCode`/`consume`/`destroy`/`revokeByGrantId`) is
 * supplied explicitly instead. Scoped to one `Map` per provider instance —
 * each test's `startMockOidcProvider(redirectUri, clock)` call gets its own,
 * isolated storage.
 */
class InMemoryAdapter {
  private readonly store = new Map<string, Record<string, unknown>>();
  private readonly byUid = new Map<string, string>();
  private readonly byUserCode = new Map<string, string>();
  private readonly byGrantId = new Map<string, Set<string>>();

  constructor(
    private readonly model: string,
    private readonly now: () => number,
  ) {}

  private key(id: string): string {
    return `${this.model}:${id}`;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- Adapter interface requires async methods even where no I/O happens.
  async upsert(id: string, payload: Record<string, unknown>): Promise<void> {
    const key = this.key(id);
    this.store.set(key, payload);

    if (this.model === 'Session' && typeof payload['uid'] === 'string') {
      this.byUid.set(payload['uid'], id);
    }
    if (typeof payload['userCode'] === 'string') {
      this.byUserCode.set(payload['userCode'], id);
    }
    if (typeof payload['grantId'] === 'string') {
      const grantId = payload['grantId'];
      const members = this.byGrantId.get(grantId) ?? new Set<string>();
      members.add(key);
      this.byGrantId.set(grantId, members);
    }
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async find(id: string): Promise<Record<string, unknown> | undefined> {
    return this.store.get(this.key(id));
  }

  async findByUid(uid: string): Promise<Record<string, unknown> | undefined> {
    const id = this.byUid.get(uid);
    return id !== undefined ? this.find(id) : undefined;
  }

  async findByUserCode(userCode: string): Promise<Record<string, unknown> | undefined> {
    const id = this.byUserCode.get(userCode);
    return id !== undefined ? this.find(id) : undefined;
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async consume(id: string): Promise<void> {
    // This epoch timestamp is the IdP's OWN internal bookkeeping (a field
    // this adapter writes into oidc-provider's storage format purely to
    // satisfy its `Adapter` contract — no test assertion ever reads it),
    // not "the current time" as this app's own business logic would use
    // it. Still, the project-wide Global Constraint bans a direct
    // `Date.now()`/`new Date()` call anywhere in `apps/api/src` outside
    // `lib/clock.ts`, with no carve-out for inert fields — so `now` is
    // injected (see `startMockOidcProvider`'s `clock` parameter) rather
    // than read directly here.
    const payload = this.store.get(this.key(id));
    if (payload) {
      payload['consumed'] = Math.floor(this.now() / 1000);
    }
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async destroy(id: string): Promise<void> {
    this.store.delete(this.key(id));
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async revokeByGrantId(grantId: string): Promise<void> {
    const keys = this.byGrantId.get(grantId);
    if (keys) {
      for (const key of keys) {
        this.store.delete(key);
      }
      this.byGrantId.delete(grantId);
    }
  }
}

function createInMemoryAdapterFactory(now: () => number): (model: string) => InMemoryAdapter {
  const instances = new Map<string, InMemoryAdapter>();
  return (model: string) => {
    let instance = instances.get(model);
    if (!instance) {
      instance = new InMemoryAdapter(model, now);
      instances.set(model, instance);
    }
    return instance;
  };
}

/**
 * A fresh signing keypair per provider instance — passing no `jwks` option
 * makes `oidc-provider` fall back to a shared, publicly-known "quick start"
 * keystore AND emit a `console.warn` every boot; generating a real one here
 * avoids both.
 */
function generateJwks(): { keys: Record<string, unknown>[] } {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = privateKey.export({ format: 'jwk' }) as Record<string, unknown>;
  return { keys: [{ ...jwk, use: 'sig', alg: 'RS256', kid: 'test-signing-key' }] };
}

function unknownArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/**
 * Drives the mock IdP's own documented interaction API
 * (`provider.interactionDetails` / `provider.interactionFinished` — see
 * `lib/actions/interaction.js`'s `devInteractions` feature, which calls the
 * exact same two methods) to resolve every login+consent prompt
 * automatically, with no HTML rendered and no human/browser involved. This
 * is the "custom interactions policy" mechanism the task brief asked for:
 * `features.devInteractions` is explicitly disabled below (to silence its
 * own `console.warn` about being a dev-only shortcut) and this handler
 * takes over its exact two routes (`GET /interaction/:uid` is the only path
 * reached — `oidc-provider`'s default `interactions.url` already points
 * here) by auto-approving whichever prompt (`login`, then `consent`) the
 * library's own interaction policy currently requires.
 */
async function handleInteraction(
  provider: Provider,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const { prompt, params, session } = await provider.interactionDetails(req, res);

  if (prompt.name === 'login') {
    await provider.interactionFinished(
      req,
      res,
      { login: { accountId: TEST_USER_SUB } },
      { mergeWithLastSubmission: false },
    );
    return;
  }

  if (prompt.name === 'consent') {
    const clientId = typeof params['client_id'] === 'string' ? params['client_id'] : '';
    const accountId = session?.accountId ?? TEST_USER_SUB;
    const grant = new provider.Grant({ accountId, clientId });

    const missingOIDCScope = unknownArray(prompt.details['missingOIDCScope']);
    if (missingOIDCScope.length > 0) {
      grant.addOIDCScope(missingOIDCScope.join(' '));
    }
    const missingOIDCClaims = unknownArray(prompt.details['missingOIDCClaims']);
    if (missingOIDCClaims.length > 0) {
      grant.addOIDCClaims(missingOIDCClaims);
    }

    const grantId = await grant.save();
    await provider.interactionFinished(
      req,
      res,
      { consent: { grantId } },
      { mergeWithLastSubmission: true },
    );
    return;
  }

  res.statusCode = 501;
  res.end(`mockOidcProvider: unexpected interaction prompt "${prompt.name}"`);
}

export async function startMockOidcProvider(
  redirectUri = 'http://localhost:3000/api/auth/oidc/callback',
  // Required, no `SystemClock`/real-wall-clock default: this project's
  // Global Constraint ("never rely on a real clock in tests") applies to
  // every test, not just this app's own business logic — only used for the
  // in-memory adapter's inert `consumed` bookkeeping field (see
  // `InMemoryAdapter.consume()` above), but it still must come from the
  // same injected `Clock` (typically the test's own `ManualClock`) the rest
  // of that test uses, never a fresh real-time source.
  clock: Clock,
  options: {
    /**
     * Controls the `email_verified` claim `findAccount`'s `claims()` returns (Fix 3 of the final
     * whole-branch review, docs/decisions.md — `oidcStrategy.ts` now rejects a login unless this
     * is exactly `true`). `true` (the default, matching every pre-existing test's expectation),
     * `false` (an IdP that explicitly reports an unverified email), or `'omit'` (an IdP that
     * leaves the claim out entirely — some real IdPs never set it at all, as opposed to ever
     * setting it `false`; `oidcStrategy.ts`'s doc comment explains why this fails closed too).
     */
    emailVerified?: boolean | 'omit';
  } = {},
): Promise<MockOidcProviderHandle> {
  const emailVerified = options.emailVerified ?? true;
  const clientId = 'test-client';
  const clientSecret = 'test-client-secret';

  // oidc-provider's `Provider` constructor needs the issuer URL up front,
  // but the issuer URL (an ephemeral port) isn't known until the server is
  // actually listening — bind first, construct the provider with the real
  // port, then attach the request listener.
  const server: Server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const issuerUrl = `http://127.0.0.1:${port}`;

  const provider = new Provider(issuerUrl, {
    clients: [
      {
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        // Matches `openid-client`'s own default `ClientAuthentication`
        // (`ClientSecretPost`) — left mismatched, the token endpoint
        // rejects every grant with `invalid_client`.
        token_endpoint_auth_method: 'client_secret_post',
      },
    ],
    pkce: {
      // The brief requires PKCE to be mandatory, not merely supported.
      required: () => true,
    },
    claims: {
      openid: ['sub'],
      email: ['email', 'email_verified'],
    },
    findAccount(_ctx, sub) {
      if (sub !== TEST_USER_SUB) {
        return undefined;
      }
      return {
        accountId: sub,
        claims() {
          return emailVerified === 'omit'
            ? { sub, email: TEST_USER_EMAIL }
            : { sub, email: TEST_USER_EMAIL, email_verified: emailVerified };
        },
      };
    },
    features: {
      // Disabled explicitly: leaving it enabled (the library's own
      // default) renders an HTML login/consent form and a `console.warn`
      // ("a quick start development-only feature devInteractions is
      // enabled...") on every boot. This mock drives the exact same
      // interaction API (`interactionDetails`/`interactionFinished`) from
      // `handleInteraction` above instead, with no HTML and no warning.
      devInteractions: { enabled: false },
      userinfo: { enabled: true },
    },
    jwks: generateJwks(),
    cookies: {
      keys: ['mock-oidc-provider-test-cookie-secret'],
    },
    adapter: createInMemoryAdapterFactory(() => clock.now().getTime()),
    // Explicit (rather than omitted): the library's own defaults are fine
    // for this short-lived, per-test provider, but leaving any of these
    // unset makes it print a `console.info` "NOTICE" on first use of each
    // one ("default ttl.X function called, you SHOULD change it...") —
    // this project's test output must stay free of unsolicited console
    // noise (see CLAUDE.md), so the defaults are simply restated here
    // explicitly instead of relying on the library's own fallback.
    ttl: {
      AccessToken: 60 * 60,
      IdToken: 60 * 60,
      Interaction: 60 * 60,
      Session: 14 * 24 * 60 * 60,
      Grant: 14 * 24 * 60 * 60,
    },
  });

  const koaCallback = provider.callback();
  server.removeAllListeners('request');
  server.on('request', (req, res) => {
    if ((req.url ?? '').startsWith('/interaction/')) {
      handleInteraction(provider, req, res).catch((err: unknown) => {
        res.statusCode = 500;
        res.end(`mockOidcProvider interaction handler failed: ${String(err)}`);
      });
      return;
    }
    void koaCallback(req, res);
  });

  return {
    issuerUrl,
    clientId,
    clientSecret,
    redirectUri,
    async stop() {
      // `closeAllConnections` first: undici/fetch keep-alive sockets from
      // `loginAsTestUser`'s requests otherwise keep the server's
      // `close()` callback from ever firing, hanging the test file's
      // `afterAll`.
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
      });
    },
  };
}

/**
 * Drives a full, non-interactive authorization-code + PKCE round trip
 * against the mock IdP started by {@link startMockOidcProvider}, given the
 * authorization URL an `OidcStrategy.buildAuthorizationUrl()` call
 * produced. No real browser is involved: this follows the same HTTP
 * redirect/cookie chain a browser would, using `fetch` with
 * `redirect: 'manual'` and a hand-rolled cookie jar (the mock IdP's own
 * session + interaction cookies), POSTing nothing — `handleInteraction`
 * above resolves every prompt the instant the `GET /interaction/:uid`
 * redirect lands, so there is no login form and no consent screen to
 * submit.
 */
export async function loginAsTestUser(
  issuerUrl: string,
  authorizationUrl: string,
): Promise<{ code: string; returnedState: string }> {
  const cookies = new Map<string, string>();

  function applySetCookies(res: Response): void {
    for (const raw of res.headers.getSetCookie()) {
      const [pair] = raw.split(';');
      if (!pair) {
        continue;
      }
      const eq = pair.indexOf('=');
      if (eq === -1) {
        continue;
      }
      cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }

  function cookieHeader(): string {
    return Array.from(cookies.entries())
      .map(([name, value]) => `${name}=${value}`)
      .join('; ');
  }

  async function step(url: string): Promise<Response> {
    const res = await fetch(url, { redirect: 'manual', headers: { cookie: cookieHeader() } });
    applySetCookies(res);
    return res;
  }

  function locationOf(res: Response): string {
    const location = res.headers.get('location');
    if (!location) {
      throw new Error(
        `mockOidcProvider.loginAsTestUser: expected a redirect but got ${res.status} with no Location header`,
      );
    }
    return new URL(location, issuerUrl).toString();
  }

  // 1. GET the authorization endpoint -> redirected into the login interaction.
  let res = await step(authorizationUrl);
  let next = locationOf(res);

  // 2. GET the login interaction -> handleInteraction auto-approves it and
  //    redirects back to the resume (`/auth/:uid`) route.
  res = await step(next);
  next = locationOf(res);

  // 3. GET the resume route -> consent is still required (no prior grant
  //    for this accountId/clientId pair) -> redirected into a NEW
  //    interaction uid for consent.
  res = await step(next);
  next = locationOf(res);

  // 4. GET the consent interaction -> handleInteraction auto-approves it
  //    too, and redirects back to the resume route again.
  res = await step(next);
  next = locationOf(res);

  // 5. GET the resume route once more -> both prompts are now resolved, so
  //    the provider issues the authorization code and redirects to our
  //    redirect_uri with ?code=...&state=....
  res = await step(next);
  const finalLocation = locationOf(res);
  const finalUrl = new URL(finalLocation);
  const code = finalUrl.searchParams.get('code');
  const returnedState = finalUrl.searchParams.get('state');

  if (!code || !returnedState) {
    throw new Error(`mockOidcProvider.loginAsTestUser: no code/state in final redirect: ${finalLocation}`);
  }

  return { code, returnedState };
}
