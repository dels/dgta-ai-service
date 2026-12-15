/** Minimal shape of `node:http`'s `Server` that graceful shutdown needs — kept narrow so tests can fake it without a real listening socket. */
export interface ServerLike {
  close(callback: (err?: Error) => void): void;
  closeAllConnections?(): void;
}

/** Minimal shape of `PrismaClient` that graceful shutdown needs. */
export interface PrismaLike {
  $disconnect(): Promise<void>;
}

/**
 * Minimal shape of `streamService.ts`'s `GenerationRegistry` that graceful shutdown needs — kept
 * narrow (same convention as `ServerLike`/`PrismaLike` above) so tests can fake it without
 * importing the real conversations module. Optional dependency: when omitted, shutdown behaves
 * exactly as before Fix 4 (server-close-then-disconnect only) — see server.ts, which always
 * passes a real one on the actual boot path.
 */
export interface GenerationRegistryLike {
  abortAll(): void;
  waitForIdle(): Promise<void>;
}

interface MinimalLogger {
  info: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

/**
 * Builds the process's graceful-shutdown sequence: stop accepting new
 * connections, abort every in-flight AI generation and wait for it to settle/persist, wait for
 * in-flight requests to finish (up to `timeoutMs`, after which they're force-closed), disconnect
 * Prisma, then exit — `0` on a clean drain, `1` if the drain timed out. Every dependency is
 * injected so the sequence is unit-testable with fake timers and fake server/prisma/registry
 * objects, without ever binding a real socket or opening a real DB connection (see
 * gracefulShutdown.test.ts).
 *
 * `generationRegistry` (Fix 4 of the final whole-branch review, docs/decisions.md): before this
 * fix, an ordinary, controlled shutdown (SIGTERM from a deploy, `tsx watch`'s reload, Ctrl-C) made
 * no attempt at all to abort or await a mid-stream AI generation — if the drain timeout elapsed
 * before it happened to finish on its own, `closeAllConnections()` forcibly destroyed its
 * connection with no abort and no settle/persist, leaving it `RUNNING` in the DB (and, with
 * `maxConcurrentGenerationsPerMember: 1`, locking that member out until an operator intervened by
 * hand) even though this process had full knowledge of and control over the shutdown. `abortAll()`
 * is called up front (in parallel with, not after, `server.close()` — no ordering dependency
 * between the two), and `waitForIdle()` is awaited alongside the server's own close, bounded by
 * the SAME timeout mechanism that already existed (not a second, independent one) — if the drain
 * times out, `timedOut` is still `true` regardless of which of `server.close()`/`waitForIdle()`
 * was still pending, so the existing "force-close and exit 1" behavior is unchanged in that case.
 * This does NOT reopen the separate, deliberately-deferred-to-Plan-3 orphan-generation-reaper gap
 * for an actual process CRASH (see streamService.ts's own doc comment) — a crash gives this
 * process no chance to run this sequence at all, which is a fundamentally different problem this
 * fix doesn't (and can't) address.
 */
export function createGracefulShutdown(deps: {
  server: ServerLike;
  prisma: PrismaLike;
  logger: MinimalLogger;
  timeoutMs: number;
  exit: (code: number) => void;
  generationRegistry?: GenerationRegistryLike;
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
    let resolveTimedOut!: () => void;
    const timedOutPromise = new Promise<void>((resolve) => {
      resolveTimedOut = resolve;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      deps.logger.error(
        { timeoutMs: deps.timeoutMs },
        'Graceful shutdown drain timed out; forcing remaining connections closed',
      );
      deps.server.closeAllConnections?.();
      resolveTimedOut();
    }, deps.timeoutMs);
    timer.unref?.();

    deps.generationRegistry?.abortAll();

    const serverClosed = new Promise<void>((resolve) => {
      deps.server.close((err) => {
        if (err) {
          deps.logger.error({ err }, 'Error while closing the HTTP server');
        }
        resolve();
      });
    });
    const generationsDrained = deps.generationRegistry?.waitForIdle() ?? Promise.resolve();

    // Bounded by the SAME timeout mechanism that already existed, not a second one: whichever
    // resolves first (the drain actually finishing, or the existing timer firing) ends this wait
    // — `timedOut` (read below, not which branch of this race won) remains the sole authority on
    // whether the drain succeeded, exactly as before this fix.
    await Promise.race([Promise.all([serverClosed, generationsDrained]), timedOutPromise]);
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
