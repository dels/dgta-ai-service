/**
 * Canonical email normalization used everywhere an email is looked up
 * (magic-link request/verify) or used as a rate-limit key (AuditLog
 * targetId hash). `User.email` is a case-sensitive Postgres `@unique`
 * column — without normalizing both at write time (seed, user creation)
 * and at read time (every lookup here), a mixed-case address could fail to
 * match its own stored row.
 */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}
