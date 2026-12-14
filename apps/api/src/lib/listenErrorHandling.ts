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
 * Express 5's `app.listen(port, callback)` invokes `callback` as soon as
 * `listen()` is called — confirmed empirically (two processes started
 * against the same port both logged "listening", even though only one was
 * actually bound per `lsof`) — it is **not** gated on the underlying
 * `net.Server` actually succeeding to bind. A real bind failure (most
 * commonly `EADDRINUSE`) instead surfaces later, asynchronously, as an
 * `'error'` event on the returned `Server`. Without this handler, that event
 * has no listener, which makes Node crash the process anyway (an unhandled
 * `'error'` event on an `EventEmitter` throws) — but silently, with no
 * application-level log line explaining why, and the process would already
 * have logged a misleading "HTTP server listening" moments before. This
 * attaches an explicit handler so the failure is logged with context and
 * exits deliberately with a nonzero code, instead of an unexplained crash.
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
