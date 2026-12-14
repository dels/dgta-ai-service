import { MeResponseSchema } from '@dgta/shared';
import { useQuery } from '@tanstack/react-query';
import { apiGet } from '../lib/api.js';

/**
 * The current member's identity, from `GET /api/auth/me`. A 401 (no/expired
 * session) is a normal, expected result here, not a transient failure — see
 * `retry: false`; `RequireAuth` reads `isError` to redirect to `/login`
 * rather than treating it as something to retry or alert on.
 */
export function useMe() {
  return useQuery({
    queryKey: ['me'],
    queryFn: () => apiGet('/api/auth/me', MeResponseSchema),
    retry: false,
  });
}
