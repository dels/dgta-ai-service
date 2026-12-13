import { describe, expect, it } from 'vitest';
import { SHARED_PACKAGE_NAME } from './index.js';

describe('SHARED_PACKAGE_NAME', () => {
  it('identifies this package for consumers that import it', () => {
    expect(SHARED_PACKAGE_NAME).toBe('@dgta/shared');
  });
});
