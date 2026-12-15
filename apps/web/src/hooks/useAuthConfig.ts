import { AuthConfigResponseSchema } from '@dgta/shared';
import { useQuery } from '@tanstack/react-query';
import { apiGet } from '../lib/api.js';

/**
 * The server's ACTUAL current auth mode, from the unauthenticated `GET /api/auth/config` (Fix 8
 * of the final whole-branch review, docs/decisions.md). `LoginPage` uses this to decide whether to
 * render a magic-link form, an OIDC/SSO entry point, or both — never guessed at from a build-time
 * constant, since the same built SPA bundle may be deployed against a server configured either
 * way, and per the "No placeholder UI" Global Constraint, a form that would 404 on submit must
 * never render in the first place.
 */
export function useAuthConfig() {
  return useQuery({
    queryKey: ['auth-config'],
    queryFn: () => apiGet('/api/auth/config', AuthConfigResponseSchema),
    retry: false,
    staleTime: Infinity,
  });
}
