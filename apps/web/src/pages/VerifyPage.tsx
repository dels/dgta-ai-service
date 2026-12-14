import { MeResponseSchema } from '@dgta/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { Button } from '@/components/ui/button.js';
import { apiPost, ApiError } from '@/lib/api.js';

/**
 * Deliberately does NOT auto-submit on mount, even though `token` is right
 * there in the query string — an auto-submitting GET-equivalent-on-load
 * page is exactly as vulnerable to a mail client's link-prefetcher burning
 * the one-time token as a bare GET API endpoint would have been. The
 * member must click "Jetzt anmelden" themselves.
 */
export default function VerifyPage() {
  const [searchParams] = useSearchParams();
  const token = searchParams.get('token');
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<'idle' | 'submitting' | 'error'>('idle');

  const handleVerify = async () => {
    if (!token) return;
    setStatus('submitting');
    try {
      const me = await apiPost('/api/auth/verify', { token }, MeResponseSchema);
      queryClient.setQueryData(['me'], me);
      void navigate('/', { replace: true });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setStatus('error');
        return;
      }
      setStatus('error');
    }
  };

  return (
    <div className="flex min-h-dvh items-center justify-center p-4">
      <div className="w-full max-w-sm space-y-6 text-center">
        <h1 className="text-2xl font-semibold">Anmeldung bestätigen</h1>

        {!token && (
          <p className="text-destructive text-sm">
            Es wurde kein Anmeldelink-Token gefunden. Bitte fordere einen neuen Anmeldelink an.
          </p>
        )}

        {token && status !== 'error' && (
          <div className="space-y-4">
            <p className="text-muted-foreground text-sm">
              Klicke auf "Jetzt anmelden", um deine Anmeldung abzuschließen.
            </p>
            <Button className="w-full" onClick={() => void handleVerify()} disabled={status === 'submitting'}>
              Jetzt anmelden
            </Button>
          </div>
        )}

        {status === 'error' && (
          <p className="text-destructive text-sm">Dieser Anmeldelink ist ungültig oder abgelaufen.</p>
        )}

        {(!token || status === 'error') && (
          <Link to="/login" className="text-primary text-sm underline underline-offset-4">
            Zurück zur Anmeldung
          </Link>
        )}
      </div>
    </div>
  );
}
