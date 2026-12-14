import { describe, expect, it } from 'vitest';
import { issueCsrfToken, verifyCsrfToken } from './csrf.js';

describe('CSRF synchronizer token', () => {
  it('a token issued for a secret verifies against that same secret', () => {
    const secret = 'session-csrf-secret';
    expect(verifyCsrfToken(secret, issueCsrfToken(secret))).toBe(true);
  });

  it('rejects a token issued for a different secret', () => {
    const token = issueCsrfToken('secret-a');
    expect(verifyCsrfToken('secret-b', token)).toBe(false);
  });

  it('rejects garbage input without throwing', () => {
    expect(verifyCsrfToken('secret', 'not-a-real-token')).toBe(false);
  });

  it('rejects an empty submitted token without throwing', () => {
    expect(verifyCsrfToken('secret', '')).toBe(false);
  });
});
