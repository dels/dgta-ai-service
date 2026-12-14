/**
 * Narrow marker interface shared by every login strategy (magic-link now,
 * OIDC later in this plan). There is deliberately no single polymorphic
 * `authenticate()` call here: magic-link is a request/verify flow, OIDC is
 * a redirect/callback flow, and forcing both into one shape would either
 * leak one strategy's concerns into the other or degrade to `unknown`
 * params. The actual shared surface both strategies land on is
 * `SessionService` — each strategy resolves a `userId`, then hands off to
 * `SessionService.create` the same way.
 */
export interface AuthStrategy {
  readonly id: string;
}
