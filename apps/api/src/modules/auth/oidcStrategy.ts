import * as client from 'openid-client';
import { Prisma, type PrismaClient } from '@prisma/client';
import type { Clock } from '../../lib/clock.js';
import { hashToken } from '../../lib/crypto.js';
import { normalizeEmail } from '../../lib/email.js';
import type { AuthStrategy } from './authStrategy.js';

export interface OidcStrategyConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  /**
   * Lets the test-only mock IdP (always `http://127.0.0.1:<port>`) be
   * discovered without `openid-client`'s default HTTPS-only restriction.
   * Explicit, never inferred from the issuer URL's scheme, so this is only
   * ever set for the mock IdP in tests. A non-`https://` `env.OIDC_ISSUER`
   * is rejected outright at startup in production by `env.ts`'s
   * production-only `superRefine` check (`OIDC_ISSUER must use https://
   * in production`) — that is the actual, admin-friendly enforcement
   * point. `openid-client`'s own `oauth4webapi` dependency also throws if
   * an insecure request is attempted without this flag, but that is a
   * secondary, library-internal backstop, not where the real protection
   * lives. This flag should never be `true` in production.
   */
  allowInsecureRequests?: boolean;
}

export interface MinimalLogger {
  error: (obj: Record<string, unknown>, msg: string) => void;
}

const noopLogger: MinimalLogger = { error: () => undefined };

/**
 * Thrown for any OIDC login attempt that must be REJECTED as the client's
 * fault — a tampered/invalid/expired authorization response (bad `state`/
 * `nonce`/PKCE `code_verifier`, a token-exchange failure, a missing ID
 * token/email claim), a disabled local account, or an email collision with
 * a different existing account — as distinct from an unexpected
 * infrastructure failure (the IdP unreachable, the database down), which is
 * left to bubble up unwrapped and is treated as a genuine 500 by the route
 * handler (see routes.ts's `/oidc/callback`, which maps only this specific
 * error type to 401 — mirroring `MagicLinkStrategy.verify()` returning
 * `null` for "invalid, expired, or already used", mapped to a generic 401
 * there too, deliberately never disclosing which specific reason applied).
 */
export class OidcLoginRejectedError extends Error {}

/** Scope requested on every authorization request — `email` so the ID token/userinfo carries the claim this strategy needs to create/find a local `User`. */
const OIDC_SCOPE = 'openid email';

/**
 * Prefixes `Membership.provider` with the issuer (not just the literal
 * string `"oidc"`): a `sub` claim is only guaranteed unique *within* one
 * issuer (OIDC spec, Core 1.0 §8), so two different identity providers
 * could coincidentally issue the same `sub` to different people. Binding
 * the stored provider identifier to this specific issuer keeps the
 * `(provider, externalId)` uniqueness guarantee meaningful even if this
 * app's `OIDC_ISSUER` is ever repointed at a different IdP later (the old
 * provider's memberships stay keyed under the old issuer, never silently
 * colliding with the new one's `sub` values).
 */
function providerIdFor(issuer: string): string {
  return `oidc:${issuer}`;
}

function isUniqueConstraintViolationOn(err: unknown, fields: string[]): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') {
    return false;
  }
  const target: unknown = err.meta?.['target'];
  if (Array.isArray(target)) {
    return fields.every((field) => target.includes(field));
  }
  if (typeof target === 'string') {
    return fields.every((field) => target.includes(field));
  }
  return false;
}

/**
 * OIDC (OpenID Connect) authorization-code + PKCE login strategy — the
 * alternative to `MagicLinkStrategy` selected by `env.authMode === 'oidc'`.
 * One instance is bound to exactly one issuer/client, created once at
 * startup; `init()` performs discovery once, then `buildAuthorizationUrl`/
 * `handleCallback` are called per login attempt.
 *
 * Unlike magic-link's admin-allow-list model (a `User` row must already
 * exist and be `ACTIVE` before a link is even sent), a *first-ever* login
 * for a never-seen `sub` creates a brand-new `User` with `status: 'ACTIVE'`
 * immediately — OIDC implies the identity provider already vouches for this
 * person. This is a deliberate, reversible choice: if OIDC ever needs the
 * same allow-list gate magic-link has, change the one `status: 'ACTIVE'`
 * literal in `upsertUser` below to `'PENDING'`; nothing else in this file or
 * the HTTP routes needs to change.
 */
export class OidcStrategy implements AuthStrategy {
  readonly id = 'oidc';

  private config: client.Configuration | undefined;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly clock: Clock,
    private readonly oidcConfig: OidcStrategyConfig,
    private readonly logger: MinimalLogger = noopLogger,
  ) {}

  /** Performs OIDC discovery (`/.well-known/openid-configuration`) once. Must resolve before any other method is called. */
  async init(): Promise<void> {
    const server = new URL(this.oidcConfig.issuer);
    this.config = await client.discovery(
      server,
      this.oidcConfig.clientId,
      this.oidcConfig.clientSecret,
      undefined,
      this.oidcConfig.allowInsecureRequests ? { execute: [client.allowInsecureRequests] } : undefined,
    );
  }

  private get discoveredConfig(): client.Configuration {
    if (!this.config) {
      throw new Error('OidcStrategy.init() must be called (and awaited) before use');
    }
    return this.config;
  }

  /**
   * The issuer value as the discovery document itself reports it (via
   * `serverMetadata().issuer`), NOT the raw `oidcConfig.issuer` string this
   * strategy was constructed with. These can differ in exactly one way that
   * matters: a trailing slash. `new URL('https://idp.example.com').href`
   * (what `init()` passes to `discovery()`) and oidc-provider's own
   * `this.issuer` field are both stored/compared WITHOUT a trailing slash,
   * but nothing stops an admin from entering `OIDC_ISSUER=https://idp.
   * example.com/` in `.env`. `oauth4webapi`'s `validateAuthResponse` (which
   * `authorizationCodeGrant` calls) compares the authorization response's
   * `iss` parameter against `as.issuer` with strict `!==`, no normalization
   * — if this method used the raw configured string for the `iss` param
   * below and it carried a trailing slash the real discovery document
   * doesn't, EVERY login would fail with "unexpected iss response parameter
   * value", even though discovery itself succeeded. Using the
   * already-normalized, already-matching value discovery actually returned
   * avoids that entirely. Verified with a dedicated test using
   * `issuer: mockIdp.issuerUrl + '/'`.
   */
  private get issuer(): string {
    return this.discoveredConfig.serverMetadata().issuer;
  }

  async buildAuthorizationUrl(): Promise<{
    url: string;
    state: string;
    nonce: string;
    codeVerifier: string;
  }> {
    const config = this.discoveredConfig;

    // Fresh, unguessable per attempt — reusing any of these across two login
    // attempts would weaken the CSRF/replay protection they exist for.
    const codeVerifier = client.randomPKCECodeVerifier();
    const codeChallenge = await client.calculatePKCECodeChallenge(codeVerifier);
    const state = client.randomState();
    const nonce = client.randomNonce();

    const url = client.buildAuthorizationUrl(config, {
      redirect_uri: this.oidcConfig.redirectUri,
      scope: OIDC_SCOPE,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      state,
      nonce,
    });

    return { url: url.href, state, nonce, codeVerifier };
  }

  async handleCallback(params: {
    code: string;
    state: string;
    expectedState: string;
    nonce: string;
    codeVerifier: string;
  }): Promise<{ userId: string }> {
    const config = this.discoveredConfig;

    // `openid-client`'s `authorizationCodeGrant` reads the authorization
    // response from a "current URL" (or a raw Request) rather than taking
    // individually-named parameters — this strategy's own public interface
    // intentionally stays HTTP-layer-agnostic (see the route handler in
    // routes.ts, which is what actually touches `req`), so a synthetic URL
    // equivalent to the one the browser's real callback GET request would
    // have produced is reconstructed from `redirectUri` + the values the
    // route handler already extracted from the real request.
    //
    // `iss` is required here because oidc-provider's discovery document
    // advertises `authorization_response_iss_parameter_supported: true`
    // (RFC 9207) — `openid-client` then REQUIRES the authorization
    // response to carry a matching `iss`, or it throws
    // `response parameter "iss" (issuer) missing` before even checking
    // `state`. It is supplied from this strategy's own pinned, *normalized*
    // issuer (the `this.issuer` getter — see its doc comment for why that's
    // not simply `this.oidcConfig.issuer`), not from request input: each
    // `OidcStrategy` instance is bound to exactly one trusted issuer at
    // construction time (there is no multi-issuer routing for one instance
    // to be confused about), so this carries the same mix-up-attack
    // protection RFC 9207's check exists for, without needing to extend
    // this method's public parameter list for a value this strategy
    // already knows.
    const currentUrl = new URL(this.oidcConfig.redirectUri);
    currentUrl.searchParams.set('code', params.code);
    currentUrl.searchParams.set('state', params.state);
    currentUrl.searchParams.set('iss', this.issuer);

    // `expectedState`/`expectedNonce` checks below are `openid-client`'s own
    // — it compares `currentUrl`'s `state` against `checks.expectedState`
    // (throwing on any mismatch, including the deliberately-tampered-state
    // test case) and validates the ID token's `nonce` against
    // `checks.expectedNonce`. `iss`/`aud`/`exp`/`iat` claim presence,
    // type, and value are ALSO validated automatically by this same call
    // (confirmed directly in `oauth4webapi`'s `validateJwt`/
    // `validateIdTokenClaims`, which `openid-client` 6.9.1 wraps) — none of
    // that claim validation is re-implemented here. The ID token's
    // cryptographic *signature* is deliberately NOT verified by default,
    // however (confirmed from the same source, plus `openid-client`'s own
    // `enableNonRepudiationChecks` jsdoc) — a code-flow ID token obtained
    // directly from the token endpoint over TLS relies on that TLS channel
    // to authenticate the issuer instead (OIDC Core 1.0 §3.1.3.7 explicitly
    // permits this), rather than on a signature check. This strategy does
    // not call `enableNonRepudiationChecks`, matching that default; in
    // production this trust model only holds if `OIDC_ISSUER` is `https://`
    // — enforced at startup by `env.ts`'s production-only `superRefine`
    // check (see `OidcStrategyConfig.allowInsecureRequests`'s doc comment
    // above for why this is the actual enforcement point, not this file).
    //
    // Any failure during this exchange (a bad state/nonce/PKCE verifier, an
    // invalid/expired/already-consumed code, a rejected `iss`, a malformed
    // token response, …) is the CLIENT's fault, not a server bug — wrapped
    // as `OidcLoginRejectedError` so the route handler can map it to a 401,
    // the same way `MagicLinkStrategy.verify()`'s "invalid/expired" case is
    // a 401 rather than a 500.
    let tokens;
    try {
      tokens = await client.authorizationCodeGrant(config, currentUrl, {
        pkceCodeVerifier: params.codeVerifier,
        expectedState: params.expectedState,
        expectedNonce: params.nonce,
        idTokenExpected: true,
      });
    } catch (err) {
      throw new OidcLoginRejectedError('OIDC authorization code exchange failed', { cause: err });
    }

    const claims = tokens.claims();
    if (!claims) {
      throw new OidcLoginRejectedError('OIDC callback did not include an ID token');
    }

    const sub = claims.sub;
    let email: string | undefined;
    // Tracked from the SAME claims source `email` itself came from (the ID token, or the
    // userinfo fallback below) — never defaulted independently, since an IdP that nests `email`
    // in userinfo very likely nests `email_verified` there too, and checking the wrong source
    // would silently read "claim not present here" rather than the IdP's real answer.
    let emailVerified: unknown;

    if (typeof claims.email === 'string') {
      email = claims.email;
      emailVerified = claims.email_verified;
    }

    // oidc-provider (like many real IdPs) defaults `conformIdTokenClaims:
    // true`, which keeps scope-requested claims like `email` out of the
    // authorization-code-flow ID token and only returns them from the
    // userinfo endpoint — fall back to it rather than assuming every IdP
    // puts `email` directly in the ID token.
    if (email === undefined) {
      const userInfo = await client.fetchUserInfo(config, tokens.access_token, sub);
      const userInfoEmail: unknown = userInfo['email'];
      if (typeof userInfoEmail === 'string') {
        email = userInfoEmail;
        emailVerified = userInfo['email_verified'];
      }
    }

    if (email === undefined) {
      throw new OidcLoginRejectedError('OIDC identity provider did not return an email claim for this user');
    }

    // Standard OIDC `email_verified` claim (OIDC Core 1.0 §5.1): accepted ONLY when it is
    // explicitly `true`. This app's CLAUDE.md forbids replacing a missing security decision with
    // an insecure default, so both of the other two cases this `!== true` check covers are
    // rejected, not just the obvious one:
    //  - `false`: the IdP explicitly told us this address is unverified — accepting it would let
    //    an attacker who merely controls an unverified mailbox at the IdP register someone else's
    //    real email and create a local `User` row for it before the real owner ever logs in (the
    //    account-confusion path this whole fix closes).
    //  - absent entirely (`undefined`): some real IdPs never set this claim at all rather than
    //    ever setting it `false` — genuinely ambiguous whether that should mean "trust it" or
    //    "don't", documented here as a judgment call rather than silently picked: this fails
    //    closed (treats absent the same as `false`) per the same CLAUDE.md rule, at the cost of
    //    rejecting every login from an IdP that simply never reports this claim. An operator
    //    integrating such an IdP needs a different, explicit decision (and likely a config
    //    escape hatch) that is out of scope for this fix — see docs/follow-ups.md.
    if (emailVerified !== true) {
      throw new OidcLoginRejectedError(
        'OIDC identity provider did not confirm this email address is verified (email_verified was not true)',
      );
    }

    return this.upsertUser(sub, normalizeEmail(email));
  }

  private async upsertUser(sub: string, email: string): Promise<{ userId: string }> {
    const provider = providerIdFor(this.issuer);

    const existing = await this.prisma.membership.findUnique({
      where: { provider_externalId: { provider, externalId: sub } },
      include: { user: true },
    });

    if (existing) {
      // Same no-re-enabling-on-login rule as magic-link's `verify()`: a
      // disabled member's external identity must not silently regain
      // access just by completing the IdP's login flow again.
      if (existing.user.status !== 'ACTIVE') {
        throw new OidcLoginRejectedError('This account has been disabled.');
      }
      await this.prisma.user.update({
        where: { id: existing.userId },
        data: { lastLoginAt: this.clock.now() },
      });
      return { userId: existing.userId };
    }

    const now = this.clock.now();
    try {
      const user = await this.prisma.user.create({
        data: {
          email,
          status: 'ACTIVE',
          createdAt: now,
          updatedAt: now,
          lastLoginAt: now,
          membership: {
            create: { provider, externalId: sub, createdAt: now, updatedAt: now },
          },
        },
      });
      return { userId: user.id };
    } catch (err) {
      // Two concurrent first-logins for the same external identity racing
      // each other on the `(provider, externalId)` unique constraint: the
      // loser re-reads rather than erroring, since the winner's row is the
      // correct outcome either way.
      if (isUniqueConstraintViolationOn(err, ['provider', 'externalId'])) {
        const membership = await this.prisma.membership.findUniqueOrThrow({
          where: { provider_externalId: { provider, externalId: sub } },
        });
        return { userId: membership.userId };
      }

      // A P2002 on `User.email` means this email already belongs to a
      // different local account (an existing magic-link member, or the
      // seeded admin) — auto-linking this OIDC identity to that account by
      // email match alone would be an account-takeover vector (anyone who
      // can get that address registered at the IdP could silently take
      // over the existing local account), so this fails closed instead of
      // linking. This is a deliberate open product decision, not an oversight — tracked in
      // docs/follow-ups.md ("OIDC email-collision account linking") pending a real
      // account-linking flow in a later plan.
      if (isUniqueConstraintViolationOn(err, ['email'])) {
        this.logger.error(
          { emailHash: hashToken(email) },
          'OIDC login email collides with an existing local account; rejecting rather than auto-linking',
        );
        throw new OidcLoginRejectedError(
          'This email address is already associated with a different account.',
          { cause: err },
        );
      }

      // Anything else (a genuine, unexpected database failure) is NOT a
      // rejected login — bubble it up unwrapped so the route treats it as
      // a real 500, not a 401.
      throw err;
    }
  }
}
