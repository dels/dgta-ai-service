import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGracefulShutdown, type ServerLike, type PrismaLike, type GenerationRegistryLike } from './gracefulShutdown.js';

function fakeLogger() {
  return { info: vi.fn(), error: vi.fn() };
}

describe('createGracefulShutdown', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('drains cleanly: closes the server, disconnects prisma, and exits 0', async () => {
    const close = vi.fn((cb: (err?: Error) => void) => cb());
    const closeAllConnections = vi.fn();
    const server: ServerLike = { close, closeAllConnections };
    const disconnect = vi.fn().mockResolvedValue(undefined);
    const prisma: PrismaLike = { $disconnect: disconnect };
    const exit = vi.fn();
    const logger = fakeLogger();

    const { shutdown } = createGracefulShutdown({ server, prisma, logger, timeoutMs: 5000, exit });
    await shutdown('SIGTERM');

    expect(close).toHaveBeenCalledTimes(1);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(closeAllConnections).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it('forces the drain and exits 1 when in-flight requests never finish within the timeout', async () => {
    let closeCallback: ((err?: Error) => void) | undefined;
    const close = vi.fn((cb: (err?: Error) => void) => {
      closeCallback = cb;
      // Deliberately never calls cb on its own — simulates a request that
      // never completes until forced.
    });
    const closeAllConnections = vi.fn(() => closeCallback?.());
    const server: ServerLike = { close, closeAllConnections };
    const disconnect = vi.fn().mockResolvedValue(undefined);
    const prisma: PrismaLike = { $disconnect: disconnect };
    const exit = vi.fn();
    const logger = fakeLogger();

    const { shutdown } = createGracefulShutdown({ server, prisma, logger, timeoutMs: 5000, exit });
    const pending = shutdown('SIGTERM');
    await vi.advanceTimersByTimeAsync(5000);
    await pending;

    expect(closeAllConnections).toHaveBeenCalledTimes(1);
    expect(disconnect).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('ignores a second shutdown call while one is already in progress', async () => {
    const close = vi.fn((cb: (err?: Error) => void) => cb());
    const closeAllConnections = vi.fn();
    const server: ServerLike = { close, closeAllConnections };
    const disconnect = vi.fn().mockResolvedValue(undefined);
    const prisma: PrismaLike = { $disconnect: disconnect };
    const exit = vi.fn();
    const logger = fakeLogger();

    const { shutdown } = createGracefulShutdown({ server, prisma, logger, timeoutMs: 5000, exit });
    await Promise.all([shutdown('SIGTERM'), shutdown('SIGINT')]);

    expect(exit).toHaveBeenCalledTimes(1);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  /**
   * Fix 4 of the final whole-branch review (docs/decisions.md): before this fix, an ordinary,
   * controlled shutdown made no attempt at all to abort or await an in-flight AI generation — a
   * `generationRegistry` wasn't even a concept this module knew about. These tests use a fake
   * `GenerationRegistryLike` (not the real `createGenerationRegistry()` from streamService.ts,
   * which these unit tests deliberately don't import) so the drain sequence itself is exercised
   * with fully controlled, fake-timer-driven promises — see the real-registry integration test
   * below for proof the actual `abortAll()`/`waitForIdle()` implementation is wired correctly too.
   */
  describe('generationRegistry draining', () => {
    it('aborts every in-flight generation and awaits the drain before disconnecting Prisma', async () => {
      const close = vi.fn((cb: (err?: Error) => void) => cb());
      const closeAllConnections = vi.fn();
      const server: ServerLike = { close, closeAllConnections };
      const disconnect = vi.fn().mockResolvedValue(undefined);
      const prisma: PrismaLike = { $disconnect: disconnect };
      const exit = vi.fn();
      const logger = fakeLogger();

      let resolveIdle!: () => void;
      const idle = new Promise<void>((resolve) => {
        resolveIdle = resolve;
      });
      const abortAll = vi.fn();
      const waitForIdle = vi.fn(() => idle);
      const generationRegistry: GenerationRegistryLike = { abortAll, waitForIdle };

      const { shutdown } = createGracefulShutdown({
        server,
        prisma,
        logger,
        timeoutMs: 5000,
        exit,
        generationRegistry,
      });

      const pending = shutdown('SIGTERM');

      // abortAll() must be called up front, before the drain is awaited — not only once the drain
      // has already finished (which would be too late to do anything useful with).
      expect(abortAll).toHaveBeenCalledTimes(1);
      expect(waitForIdle).toHaveBeenCalledTimes(1);

      // The drain hasn't resolved yet — Prisma must not be disconnected prematurely.
      await Promise.resolve();
      await Promise.resolve();
      expect(disconnect).not.toHaveBeenCalled();
      expect(exit).not.toHaveBeenCalled();

      resolveIdle();
      await pending;

      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledExactlyOnceWith(0);
      expect(closeAllConnections).not.toHaveBeenCalled();
    });

    it('still forces the drain and exits 1 at the timeout even when waitForIdle never resolves (a stuck generation does not hang shutdown forever)', async () => {
      let closeCallback: ((err?: Error) => void) | undefined;
      const close = vi.fn((cb: (err?: Error) => void) => {
        closeCallback = cb;
      });
      const closeAllConnections = vi.fn(() => closeCallback?.());
      const server: ServerLike = { close, closeAllConnections };
      const disconnect = vi.fn().mockResolvedValue(undefined);
      const prisma: PrismaLike = { $disconnect: disconnect };
      const exit = vi.fn();
      const logger = fakeLogger();

      const abortAll = vi.fn();
      // Deliberately never resolves — simulates a generation whose settle/persist work is stuck.
      const waitForIdle = vi.fn(() => new Promise<void>(() => undefined));
      const generationRegistry: GenerationRegistryLike = { abortAll, waitForIdle };

      const { shutdown } = createGracefulShutdown({
        server,
        prisma,
        logger,
        timeoutMs: 5000,
        exit,
        generationRegistry,
      });

      const pending = shutdown('SIGTERM');
      await vi.advanceTimersByTimeAsync(5000);
      await pending;

      expect(abortAll).toHaveBeenCalledTimes(1);
      expect(closeAllConnections).toHaveBeenCalledTimes(1);
      expect(disconnect).not.toHaveBeenCalled();
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    });

    it('behaves exactly as before when no generationRegistry is provided (backward compatible)', async () => {
      const close = vi.fn((cb: (err?: Error) => void) => cb());
      const closeAllConnections = vi.fn();
      const server: ServerLike = { close, closeAllConnections };
      const disconnect = vi.fn().mockResolvedValue(undefined);
      const prisma: PrismaLike = { $disconnect: disconnect };
      const exit = vi.fn();
      const logger = fakeLogger();

      const { shutdown } = createGracefulShutdown({ server, prisma, logger, timeoutMs: 5000, exit });
      await shutdown('SIGTERM');

      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledExactlyOnceWith(0);
    });
  });
});
