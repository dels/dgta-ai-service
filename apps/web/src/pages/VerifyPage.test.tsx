import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import VerifyPage from './VerifyPage.js';

function renderVerifyPage(token: string | null) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const search = token !== null ? `?token=${token}` : '';
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[`/auth/verify${search}`]}>
        <Routes>
          <Route path="/auth/verify" element={<VerifyPage />} />
          <Route path="/login" element={<div>Login-Seite</div>} />
          <Route path="/" element={<div>Startseite</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('VerifyPage', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('does not POST /api/auth/verify before the member clicks "Jetzt anmelden"', async () => {
    renderVerifyPage('a-real-token');

    // Give any accidental auto-submit effect a chance to fire.
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(fetch).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Jetzt anmelden' })).toBeInTheDocument();
  });

  it('shows the German "invalid or expired" message on a 401, without ever showing the server\'s raw detail text', async () => {
    vi.mocked(fetch).mockResolvedValue(
      new Response(
        JSON.stringify({ type: 'about:blank', title: 'Unauthorized', status: 401, detail: 'This link is invalid, expired, or has already been used.' }),
        { status: 401, headers: { 'Content-Type': 'application/problem+json' } },
      ),
    );
    renderVerifyPage('an-expired-token');

    fireEvent.click(screen.getByRole('button', { name: 'Jetzt anmelden' }));

    await waitFor(() => expect(screen.getByText('Dieser Anmeldelink ist ungültig oder abgelaufen.')).toBeInTheDocument());
    expect(screen.queryByText(/already been used/i)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Zurück zur Anmeldung' })).toBeInTheDocument();
  });

  it('shows "no token" guidance when the query string has no token at all', () => {
    renderVerifyPage(null);

    expect(
      screen.getByText('Es wurde kein Anmeldelink-Token gefunden. Bitte fordere einen neuen Anmeldelink an.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Jetzt anmelden' })).not.toBeInTheDocument();
  });
});
