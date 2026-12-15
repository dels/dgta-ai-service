import { describe, expect, it } from 'vitest';
import { createGenerationRegistry } from './streamService.js';

describe('GenerationRegistry.activeCount', () => {
  it('is 0 for a fresh registry', () => {
    const registry = createGenerationRegistry();
    expect(registry.activeCount()).toBe(0);
  });

  it('counts a tracked in-flight promise until it settles', async () => {
    const registry = createGenerationRegistry();
    let resolve!: () => void;
    const pending = new Promise<void>((r) => {
      resolve = r;
    });

    registry.trackInFlight(pending);
    expect(registry.activeCount()).toBe(1);

    resolve();
    await registry.waitForIdle();
    expect(registry.activeCount()).toBe(0);
  });

  it('counts multiple concurrent in-flight promises independently', async () => {
    const registry = createGenerationRegistry();
    let resolveA!: () => void;
    let resolveB!: () => void;
    const a = new Promise<void>((r) => {
      resolveA = r;
    });
    const b = new Promise<void>((r) => {
      resolveB = r;
    });

    registry.trackInFlight(a);
    registry.trackInFlight(b);
    expect(registry.activeCount()).toBe(2);

    resolveA();
    await Promise.resolve();
    await Promise.resolve();
    expect(registry.activeCount()).toBe(1);

    resolveB();
    await registry.waitForIdle();
    expect(registry.activeCount()).toBe(0);
  });

  it('a promise that rejects is still removed from the count once settled', async () => {
    const registry = createGenerationRegistry();
    let reject!: (err: Error) => void;
    const pending = new Promise<void>((_, r) => {
      reject = r;
    });

    registry.trackInFlight(pending);
    expect(registry.activeCount()).toBe(1);

    reject(new Error('boom'));
    await registry.waitForIdle();
    expect(registry.activeCount()).toBe(0);
  });
});
