import { describe, expect, it } from 'vitest';
import { generateOpaqueToken, hashToken } from './crypto.js';

describe('token helpers', () => {
  it('generates a sufficiently long, URL-safe token', () => {
    const token = generateOpaqueToken();
    expect(token.length).toBeGreaterThanOrEqual(32);
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('generates distinct tokens on each call', () => {
    expect(generateOpaqueToken()).not.toBe(generateOpaqueToken());
  });

  it('hashes deterministically for the same input', () => {
    expect(hashToken('same-input')).toBe(hashToken('same-input'));
  });

  it('produces different hashes for different inputs', () => {
    expect(hashToken('a')).not.toBe(hashToken('b'));
  });
});
