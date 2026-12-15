/**
 * A real, full browser navigation to the OIDC authorization-code redirect entry point —
 * deliberately NOT a `fetch()`/XHR, since OIDC's authorization-code redirect requires the browser
 * itself to navigate to the external IdP (see apps/api's `routes.ts`'s `/oidc/login`, which 302s
 * there). Factored into its own module (Fix 8 of the final whole-branch review,
 * docs/decisions.md) so `LoginPage.test.tsx` can `vi.mock` it directly instead of letting a real
 * `window.location.href` assignment run in jsdom, which logs a "Not implemented: navigation"
 * console error on every test run — this project's tests must stay warning-free.
 */
export function navigateToOidcLogin(): void {
  window.location.href = '/api/auth/oidc/login';
}
