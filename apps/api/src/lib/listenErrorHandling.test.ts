import { describe, expect, it, vi } from 'vitest';
import { attachListenErrorHandler, type ServerWithErrorEvent } from './listenErrorHandling.js';

describe('attachListenErrorHandler', () => {
  it('logs fatally and exits 1 when the server emits an error (e.g. EADDRINUSE)', () => {
    let errorListener: ((err: NodeJS.ErrnoException) => void) | undefined;
    const server: ServerWithErrorEvent = {
      on: (_event, listener) => {
        errorListener = listener;
      },
    };
    const fatal = vi.fn();
    const exit = vi.fn();

    attachListenErrorHandler({ server, logger: { fatal }, exit });

    const err = Object.assign(new Error('listen EADDRINUSE: address already in use :::3000'), {
      code: 'EADDRINUSE',
    });
    errorListener?.(err);

    expect(fatal).toHaveBeenCalledExactlyOnceWith({ err }, 'Failed to start HTTP server');
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });
});
