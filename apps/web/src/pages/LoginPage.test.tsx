import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { navigateTo } from '@/lib/navigation.js';
import LoginPage, { OIDC_LOGIN_PATH } from './LoginPage.js';

vi.mock('@/lib/navigation.js', () => ({
  navigateTo: vi.fn(),
}));

function renderLoginPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <LoginPage />
    </QueryClientProvider>,
  );
}

function mockAuthConfigResponse(body: unknown, status = 200) {
  vi.mocked(fetch).mockResolvedValue(
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }),
  );
}

describe('LoginPage', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('renders neither form while the auth config is still loading', () => {
    // Never resolves during this assertion — the GET is in flight.
    vi.mocked(fetch).mockReturnValue(new Promise(() => undefined));
    renderLoginPage();

    expect(screen.getByRole('status')).toHaveTextContent('Anmeldeoptionen werden geladen');
    expect(screen.queryByLabelText('E-Mail-Adresse')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mit Single Sign-On anmelden' })).not.toBeInTheDocument();
  });

  it('shows only the magic-link form when authMode is "magic-link" — no SSO button (no configured IdP to send the member to)', async () => {
    mockAuthConfigResponse({ authMode: 'magic-link' });
    renderLoginPage();

    await waitFor(() => expect(screen.getByLabelText('E-Mail-Adresse')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Mit Single Sign-On anmelden' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Anmeldelink anfordern' })).toBeInTheDocument();
  });

  it('shows only the SSO button when authMode is "oidc" — no magic-link form, which would 404 on submit since those routes are unmounted server-side', async () => {
    mockAuthConfigResponse({ authMode: 'oidc' });
    renderLoginPage();

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Mit Single Sign-On anmelden' })).toBeInTheDocument(),
    );
    expect(screen.queryByLabelText('E-Mail-Adresse')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Anmeldelink anfordern' })).not.toBeInTheDocument();
  });

  it('clicking the SSO button performs a real full-page navigation to /api/auth/oidc/login, never a fetch/XHR', async () => {
    mockAuthConfigResponse({ authMode: 'oidc' });
    renderLoginPage();

    const ssoButton = await screen.findByRole('button', { name: 'Mit Single Sign-On anmelden' });
    // Exactly one fetch call so far (the auth-config GET) — clicking must not add another.
    const fetchCallsBeforeClick = vi.mocked(fetch).mock.calls.length;

    fireEvent.click(ssoButton);

    // Asserts the EXACT path, not just "navigated somewhere" — a typo in the hardcoded path would
    // be invisible to a looser assertion, since the mock itself can't know what the real path
    // should be.
    expect(navigateTo).toHaveBeenCalledExactlyOnceWith(OIDC_LOGIN_PATH);
    expect(OIDC_LOGIN_PATH).toBe('/api/auth/oidc/login');
    expect(vi.mocked(fetch).mock.calls.length).toBe(fetchCallsBeforeClick);
  });

  it('shows a German error message and no forms when the auth config fails to load', async () => {
    mockAuthConfigResponse({ type: 'about:blank', title: 'Internal Server Error', status: 500 }, 500);
    renderLoginPage();

    await waitFor(() =>
      expect(screen.getByText('Die Anmeldeoptionen konnten nicht geladen werden. Bitte lade die Seite neu.')).toBeInTheDocument(),
    );
    expect(screen.queryByLabelText('E-Mail-Adresse')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mit Single Sign-On anmelden' })).not.toBeInTheDocument();
  });
});
