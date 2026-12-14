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
 * failure, and — with nothing left on the event loop after the failed bind
 * — the process then exited **0** on its own within about a second, no
 * signal involved. A restart-on-failure policy (systemd `Restart=on-failure`,
 * compose `restart: on-failure`) reads exit code 0 as success and never
 * restarts, so that failure mode leaves the service down with no error
 * anywhere.
 *
 * This handler is attached in addition to that check, to cover a genuinely
 * later runtime `'error'` event (after the server is already listening
 * successfully): Express's `server.once('error', done)` registration is
 * still sitting on the server at that point, and `done` has already fired
 * once (for the earlier 'listening' event), so its `once()` wrapper is now
 * inert — the *first* such later error would otherwise be silently
 * swallowed, with no log line and no crash. This handler logs it at `fatal`
 * with full error context and exits deliberately with a nonzero code
 * instead.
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
