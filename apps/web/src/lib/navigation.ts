/**
 * A real, full browser navigation to the given path — deliberately NOT a `fetch()`/XHR. Used by
 * `LoginPage`'s SSO button to navigate to `/api/auth/oidc/login`: OIDC's authorization-code
 * redirect requires the browser itself to navigate there (see apps/api's `routes.ts`'s
 * `/oidc/login`, which 302s to the IdP). Factored into its own module, and taking the path as an
 * argument rather than hardcoding it here (Fix 8 of the final whole-branch review,
 * docs/decisions.md), so `LoginPage.test.tsx` can both `vi.mock` it (instead of letting a real
 * `window.location.href` assignment run in jsdom, which logs a "Not implemented: navigation"
 * console error on every test run) AND assert on the exact path passed — a typo in the hardcoded
 * path would otherwise be invisible to every test, since a zero-argument mock can't distinguish
 * "navigated somewhere" from "navigated to the right place".
 */
export function navigateTo(path: string): void {
  window.location.href = path;
}
