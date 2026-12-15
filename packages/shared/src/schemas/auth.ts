import { z } from 'zod';

export const RequestMagicLinkSchema = z.object({
  email: z.email(),
});

export type RequestMagicLink = z.infer<typeof RequestMagicLinkSchema>;

export const VerifyMagicLinkSchema = z.object({
  token: z.string().min(1),
});

export type VerifyMagicLink = z.infer<typeof VerifyMagicLinkSchema>;

export const MeResponseSchema = z.object({
  id: z.string(),
  email: z.email(),
  role: z.enum(['MEMBER', 'ADMIN']),
});

export type MeResponse = z.infer<typeof MeResponseSchema>;

/**
 * Response shape for the unauthenticated `GET /api/auth/config` endpoint (Fix 8 of the final
 * whole-branch review, docs/decisions.md): lets the SPA decide whether to render a magic-link
 * form, an OIDC/SSO entry point, or both, from the server's ACTUAL current `AUTH_MODE` — never
 * guessed at or assumed from a build-time constant, since the same built SPA bundle may be
 * deployed against a server configured either way.
 */
export const AuthConfigResponseSchema = z.object({
  authMode: z.enum(['magic-link', 'oidc']),
});

export type AuthConfigResponse = z.infer<typeof AuthConfigResponseSchema>;
