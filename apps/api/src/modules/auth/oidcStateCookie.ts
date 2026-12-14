import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

/**
 * httpOnly, single-use, pre-session cookie: carries the PKCE `code_verifier`
 * plus the `state`/`nonce` an OIDC login round trip needs between
 * `/oidc/login` (where they're generated) and `/oidc/callback` (where
 * they're consumed) — this is deliberately NOT stored in the DB (unlike a
 * real `Session` row): it is single-use, lives for minutes, and belongs to a
 * browser that doesn't have a user yet. See routes.ts for where this is set
 * and read.
 */
export const OIDC_STATE_COOKIE_NAME = 'dgta_oidc_state';

/** Short-lived: this cookie only needs to survive one redirect round trip to the IdP and back. */
export const OIDC_PRE_SESSION_TTL_MS = 1000 * 60 * 10; // 10 minutes

const OidcPreSessionStateSchema = z.object({
  state: z.string().min(1),
  nonce: z.string().min(1),
  codeVerifier: z.string().min(1),
  /** Epoch milliseconds (from the injected Clock, never `Date.now()` — see routes.ts). */
  expiresAt: z.number().int().positive(),
});

export type OidcPreSessionState = z.infer<typeof OidcPreSessionStateSchema>;

/**
 * This cookie is readable (and, without a signature, writable) by the
 * browser it's issued to — it is httpOnly against *script* access, but nothing
 * stops a client from editing the raw cookie value and resending it. Without
 * integrity protection, a client could forge its own `expiresAt` far in the
 * future, or inject an arbitrary `state`/`nonce`/`codeVerifier`. An HMAC
 * (keyed with `env.sessionSecret`, the same secret already trusted
 * server-side for sessions) over the JSON payload makes any tampering
 * detectable, following the same hand-rolled-HMAC pattern as `lib/csrf.ts`.
 */
function sign(secret: string, payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

export function encodeOidcStateCookie(secret: string, value: OidcPreSessionState): string {
  const payload = Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
  return `${payload}.${sign(secret, payload)}`;
}

/**
 * Returns `null` (never throws) for any malformed, tampered, or
 * schema-invalid cookie value — every caller treats that identically to "no
 * OIDC login in progress" (see routes.ts's `/oidc/callback`). Does NOT check
 * `expiresAt` itself; the caller compares it against its injected `Clock`
 * (this module has no Clock access, to keep it a pure, clock-agnostic
 * codec).
 */
export function decodeOidcStateCookie(secret: string, cookieValue: string): OidcPreSessionState | null {
  const separatorIndex = cookieValue.lastIndexOf('.');
  if (separatorIndex === -1) {
    return null;
  }

  const payload = cookieValue.slice(0, separatorIndex);
  const signature = cookieValue.slice(separatorIndex + 1);

  const expectedSignature = sign(secret, payload);
  const signatureBuf = Buffer.from(signature);
  const expectedBuf = Buffer.from(expectedSignature);
  if (signatureBuf.length !== expectedBuf.length || !timingSafeEqual(signatureBuf, expectedBuf)) {
    return null;
  }

  try {
    const decoded: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    const result = OidcPreSessionStateSchema.safeParse(decoded);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}
