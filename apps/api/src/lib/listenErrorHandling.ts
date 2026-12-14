/**
 * Narrow shape of `node:http`'s `Server` that this module needs — kept
 * narrow so tests can fake it without a real listening socket.
 */
export interface ServerWithErrorEvent {
  on(event: 'error', listener: (err: NodeJS.ErrnoException) => void): unknown;
}

interface MinimalFatalLogger {
  fatal: (...args: unknown[]) => void;
}

/**
 * Express 5's `app.listen(port, callback)` wraps `callback` with `once()`
 * and registers that same wrapped function as **both** the server's
 * `'listening'` handler and its `'error'` handler (see
 * `express/lib/application.js`: `server.once('error', done)`, where `done`
 * is the exact function passed to `.listen()`). `server.ts`'s own callback
 * already checks its `error` argument and returns early without logging
 * "listening" on a bind failure — but confirmed empirically (manual
 * two-process repro: starting a second process on a port already held by a
 * live first process) that *before* that check was added, the callback
 * logged a misleading "HTTP server listening" on a real `EADDRINUSE`
 * failure, and the process then exited **0** on the next shutdown signal —
 * which a process manager reads as a clean shutdown, not a failed boot.
 *
 * This handler is attached in addition to that check, for two reasons:
 * because Express's `once()`-wrapping means a genuine late runtime error
 * (after the server is already listening successfully) would otherwise have
 * no listener at all, and as defense-in-depth for the boot-time case itself
 * — it logs the failure with full error context at `fatal` level and exits
 * deliberately with a nonzero code, rather than leaving the process either
 * silently misreporting its own health or, in the no-listener case, crashing
 * with an unhandled `'error'` event and no application-level explanation.
 */
export function attachListenErrorHandler(deps: {
  server: ServerWithErrorEvent;
  logger: MinimalFatalLogger;
  exit: (code: number) => void;
}): void {
  deps.server.on('error', (err) => {
    deps.logger.fatal({ err }, 'Failed to start HTTP server');
    deps.exit(1);
  });
}
