import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGracefulShutdown, type ServerLike, type PrismaLike } from './gracefulShutdown.js';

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
});
