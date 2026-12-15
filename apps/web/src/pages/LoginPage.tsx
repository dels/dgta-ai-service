import { zodResolver } from '@hookform/resolvers/zod';
import { RequestMagicLinkSchema, type RequestMagicLink } from '@dgta/shared';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { Button } from '@/components/ui/button.js';
import { Input } from '@/components/ui/input.js';
import { useAuthConfig } from '@/hooks/useAuthConfig.js';
import { apiFetch } from '@/lib/api.js';
import { navigateTo } from '@/lib/navigation.js';

/** `/api/auth/oidc/login` — the server route that 302s the browser to the IdP's authorization
 * endpoint (see apps/api's `routes.ts`). A named constant (not inlined at the click handler) so
 * `LoginPage.test.tsx` can import and assert against the exact same value, rather than duplicating
 * the literal string. */
export const OIDC_LOGIN_PATH = '/api/auth/oidc/login';

/**
 * Deliberately shows the same confirmation regardless of whether the
 * address is actually registered — never reveals which emails exist in
 * this system (same non-enumeration posture as the API's own `/magic-link`
 * endpoint, see Task 6's interfaces note).
 */
const CONFIRMATION_MESSAGE = 'Falls diese E-Mail-Adresse bei uns registriert ist, wurde ein Anmeldelink verschickt.';

export default function LoginPage() {
  const [submitted, setSubmitted] = useState(false);
  const { data: authConfig, isPending: isAuthConfigPending, isError: isAuthConfigError } = useAuthConfig();
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<RequestMagicLink>({ resolver: zodResolver(RequestMagicLinkSchema) });

  const onSubmit = handleSubmit(async (data) => {
    try {
      await apiFetch('/api/auth/magic-link', { method: 'POST', body: data });
    } catch {
      // Deliberately swallowed, including a genuine network failure: the
      // confirmation message below is identical whether the request
      // succeeded, the address is unknown, or it was rate-limited — the UI
      // must never let a response difference leak whether an address is
      // registered. A real network outage still shows the same message;
      // the member's only recourse either way is to try again later, same
      // as if the address were simply unknown.
    }
    setSubmitted(true);
  });

  // Neither form renders until the server's real auth mode is known — per the "No placeholder
  // UI" Global Constraint, rendering a magic-link form that would 404 on submit (server in oidc
  // mode, see Fix 3 of the final whole-branch review: magic-link's routes are unmounted entirely
  // in that mode) would be exactly the placeholder-UI problem this fix exists to avoid. `AUTH_MODE`
  // is mutually exclusive (env.ts's `z.enum(['magic-link', 'oidc'])`), so exactly one of these two
  // renders once `authConfig` resolves, never both.
  const showMagicLinkForm = authConfig?.authMode === 'magic-link';
  const showSsoOption = authConfig?.authMode === 'oidc';

  return (
    <div className="flex min-h-dvh items-center justify-center p-4">
      <div className="w-full max-w-sm space-y-6">
        <div className="space-y-2 text-center">
          <h1 className="text-2xl font-semibold">DGTA KI-Assistent</h1>
          <p className="text-muted-foreground text-sm">Melde dich an, um fortzufahren.</p>
        </div>

        {isAuthConfigPending && (
          <p role="status" className="text-muted-foreground text-center text-sm">
            Anmeldeoptionen werden geladen …
          </p>
        )}

        {isAuthConfigError && (
          <p role="alert" className="text-destructive text-center text-sm">
            Die Anmeldeoptionen konnten nicht geladen werden. Bitte lade die Seite neu.
          </p>
        )}

        {showSsoOption && (
          <Button type="button" className="w-full" onClick={() => navigateTo(OIDC_LOGIN_PATH)}>
            Mit Single Sign-On anmelden
          </Button>
        )}

        {showMagicLinkForm &&
          (submitted ? (
            <p role="status" className="text-center text-sm">
              {CONFIRMATION_MESSAGE}
            </p>
          ) : (
            <form onSubmit={(event) => void onSubmit(event)} className="space-y-4" noValidate>
              <div className="space-y-2">
                <label htmlFor="email" className="text-sm font-medium">
                  E-Mail-Adresse
                </label>
                <Input
                  id="email"
                  type="email"
                  autoComplete="email"
                  placeholder="name@beispiel.de"
                  aria-invalid={errors.email ? 'true' : 'false'}
                  {...register('email')}
                />
                {errors.email && <p className="text-destructive text-sm">Bitte gib eine gültige E-Mail-Adresse ein.</p>}
              </div>
              <Button type="submit" className="w-full" disabled={isSubmitting}>
                Anmeldelink anfordern
              </Button>
            </form>
          ))}
      </div>
    </div>
  );
}
