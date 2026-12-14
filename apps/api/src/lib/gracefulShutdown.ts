/** Minimal shape of `node:http`'s `Server` that graceful shutdown needs — kept narrow so tests can fake it without a real listening socket. */
export interface ServerLike {
  close(callback: (err?: Error) => void): void;
  closeAllConnections?(): void;
}

/** Minimal shape of `PrismaClient` that graceful shutdown needs. */
export interface PrismaLike {
  $disconnect(): Promise<void>;
}

interface MinimalLogger {
  info: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

/**
 * Builds the process's graceful-shutdown sequence: stop accepting new
 * connections, wait for in-flight requests to finish (up to `timeoutMs`,
 * after which they're force-closed), disconnect Prisma, then exit — `0` on
 * a clean drain, `1` if the drain timed out. Every dependency is injected
 * so the sequence is unit-testable with fake timers and fake server/prisma
 * objects, without ever binding a real socket or opening a real DB
 * connection (see gracefulShutdown.test.ts).
 */
export function createGracefulShutdown(deps: {
  server: ServerLike;
  prisma: PrismaLike;
  logger: MinimalLogger;
  timeoutMs: number;
  exit: (code: number) => void;
}): { shutdown: (signal: string) => Promise<void> } {
  let shuttingDown = false;

  async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) {
      deps.logger.info({ signal }, 'Shutdown already in progress; ignoring repeated signal');
      return;
    }
    shuttingDown = true;
    deps.logger.info({ signal }, 'Received shutdown signal; draining in-flight requests');

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      deps.logger.error(
        { timeoutMs: deps.timeoutMs },
        'Graceful shutdown drain timed out; forcing remaining connections closed',
      );
      deps.server.closeAllConnections?.();
    }, deps.timeoutMs);
    timer.unref?.();

    await new Promise<void>((resolve) => {
      deps.server.close((err) => {
        if (err) {
          deps.logger.error({ err }, 'Error while closing the HTTP server');
        }
        resolve();
      });
    });
    clearTimeout(timer);

    if (timedOut) {
      deps.exit(1);
      return;
    }

    try {
      await deps.prisma.$disconnect();
    } catch (err) {
      deps.logger.error({ err }, 'Error disconnecting Prisma during shutdown');
    }
    deps.exit(0);
  }

  return { shutdown };
}
