import { zodResolver } from '@hookform/resolvers/zod';
import { RequestMagicLinkSchema, type RequestMagicLink } from '@dgta/shared';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { Button } from '@/components/ui/button.js';
import { Input } from '@/components/ui/input.js';
import { apiFetch } from '@/lib/api.js';

/**
 * Deliberately shows the same confirmation regardless of whether the
 * address is actually registered — never reveals which emails exist in
 * this system (same non-enumeration posture as the API's own `/magic-link`
 * endpoint, see Task 6's interfaces note).
 */
const CONFIRMATION_MESSAGE = 'Falls diese E-Mail-Adresse bei uns registriert ist, wurde ein Anmeldelink verschickt.';

export default function LoginPage() {
  const [submitted, setSubmitted] = useState(false);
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

  return (
    <div className="flex min-h-dvh items-center justify-center p-4">
      <div className="w-full max-w-sm space-y-6">
        <div className="space-y-2 text-center">
          <h1 className="text-2xl font-semibold">DGTA KI-Assistent</h1>
          <p className="text-muted-foreground text-sm">Melde dich mit deiner E-Mail-Adresse an.</p>
        </div>

        {submitted ? (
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
        )}
      </div>
    </div>
  );
}
