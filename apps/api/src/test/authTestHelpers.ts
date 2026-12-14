import { MeResponseSchema, type MeResponse } from '@dgta/shared';
import type { Express } from 'express';
import request from 'supertest';
import { vi } from 'vitest';
import { CSRF_COOKIE_NAME } from '../middleware/session.js';
import type { Mailer } from '../modules/auth/mailer.js';

/**
 * A fake `Mailer` for any HTTP-level test that builds a real app via
 * `createApp` (see app.ts's `mailer?` deps field, Task 6) — without this,
 * every test that requests a magic link for a real, ACTIVE user would fall
 * through to the default real `SmtpMailer`, making the suite depend on a
 * live SMTP relay (Mailpit) being reachable. `.send` is a spy so a test (or
 * {@link loginViaMagicLink} below) can inspect what was "sent" to extract the
 * magic-link token.
 */
export type CapturingMailer = { send: ReturnType<typeof vi.fn> } & Mailer;

export function fakeMailer(): CapturingMailer {
  return { send: vi.fn().mockResolvedValue(undefined) };
}

/**
 * `superagent`'s (supertest's underlying client) `Response.headers` is typed
 * `any` — narrowing it here once, with an explicit `unknown` cast before the
 * `Array.isArray` check, keeps every call site out of
 * `@typescript-eslint/no-unsafe-*` territory instead of touching that untyped
 * value directly.
 */
export function setCookieHeaders(res: request.Response): string[] {
  const raw = res.headers['set-cookie'] as unknown;
  if (Array.isArray(raw)) {
    return raw as string[];
  }
  return typeof raw === 'string' ? [raw] : [];
}

/**
 * Builds a `Cookie:` request header value from a set of `Set-Cookie`
 * response header values (keeping only each cookie's `name=value` pair).
 * Used instead of `supertest.agent(...)`'s automatic cookie jar everywhere in
 * this codebase: that jar evaluates a cookie's `Expires` attribute against
 * the REAL wall clock, so a `ManualClock` fixed at any date other than
 * "right now" would silently have its cookie dropped by the jar before the
 * next request — caught empirically while first writing Task 6's
 * full-magic-link-cycle test. Carrying cookies by hand keeps every test on a
 * fully deterministic injected `Clock`, per this project's "never rely on a
 * real clock in tests" rule.
 */
export function cookieHeaderFrom(cookies: string[]): string {
  return cookies.map((c) => c.split(';')[0]).join('; ');
}

/** Extracts the magic-link token from the plain-text mail body (see magicLinkStrategy.test.ts's extractToken for why `text`, not `html`). */
export function extractToken(text: string): string {
  const match = text.match(/http:\/\/[^\s"'<>]+/);
  if (!match) {
    throw new Error(`No verify URL found in mail body: ${text}`);
  }
  const token = new URL(match[0]).searchParams.get('token');
  if (!token) {
    throw new Error(`Verify URL had no "token" query parameter: ${match[0]}`);
  }
  return token;
}

export interface LoggedInTestSession {
  /** Ready to attach via `.set('Cookie', cookieHeader)` on any subsequent request. */
  cookieHeader: string;
  /** Raw `Set-Cookie` header values from the `/verify` response (e.g. for asserting on cookie attributes directly). */
  cookies: string[];
  /** The `X-CSRF-Token` value to send on a mutating request (see csrfProtection.ts) — derived from the non-httpOnly `dgta_csrf` cookie. */
  csrfToken: string;
  /** Parsed `/verify` response body, already validated against `MeResponseSchema`. */
  me: MeResponse;
}

/**
 * Logs a test user in through the real magic-link HTTP flow — request a
 * link, extract its token from the captured mail, redeem it — and returns
 * everything a later request needs to act as that authenticated member.
 *
 * This is the second place (Task 8's assistants module) this exact flow is
 * needed; it was first written inline in Task 6's `auth/routes.test.ts` and
 * is extracted here so a third consumer never has to re-derive it.
 *
 * The caller is responsible for creating the underlying `User` row first
 * (role/status vary by test) and for building `app` with `mailer` as its
 * injected `Mailer` (`createApp({ ..., mailer })`) — this function only
 * drives the HTTP flow, it never touches Prisma directly.
 */
export async function loginViaMagicLink(
  app: Express,
  mailer: CapturingMailer,
  email: string,
): Promise<LoggedInTestSession> {
  const callsBefore = mailer.send.mock.calls.length;

  const requestRes = await request(app).post('/api/auth/magic-link').send({ email });
  if (requestRes.status !== 202) {
    throw new Error(
      `loginViaMagicLink: POST /api/auth/magic-link for "${email}" returned ${requestRes.status}, expected 202. ` +
        `Body: ${JSON.stringify(requestRes.body)}`,
    );
  }

  const call = mailer.send.mock.calls[callsBefore] as [{ text: string }] | undefined;
  if (!call) {
    throw new Error(
      `loginViaMagicLink: mailer.send was not called for "${email}" — is that user ACTIVE in the test database?`,
    );
  }
  const token = extractToken(call[0].text);

  const verifyRes = await request(app).post('/api/auth/verify').send({ token });
  if (verifyRes.status !== 200) {
    throw new Error(
      `loginViaMagicLink: POST /api/auth/verify for "${email}" returned ${verifyRes.status}, expected 200. ` +
        `Body: ${JSON.stringify(verifyRes.body)}`,
    );
  }

  const me = MeResponseSchema.parse(verifyRes.body);
  const cookies = setCookieHeaders(verifyRes);
  const cookieHeader = cookieHeaderFrom(cookies);
  const csrfCookie = cookies.find((c) => c.startsWith(`${CSRF_COOKIE_NAME}=`));
  if (!csrfCookie) {
    throw new Error(`loginViaMagicLink: no "${CSRF_COOKIE_NAME}" cookie found in the /verify response.`);
  }
  const csrfToken = csrfCookie.split(';')[0]!.split('=')[1]!;

  return { cookieHeader, cookies, csrfToken, me };
}
