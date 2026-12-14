import { SseParseError, SseStreamParser, type SseEvent } from '@dgta/shared';

/**
 * Thrown by {@link consumeSseStream} when the HTTP response body ends
 * without a terminal `message.completed`/`message.cancelled`/`error` event
 * — a genuinely unexpected disconnect (network drop, server crash mid
 * stream), as opposed to a clean cancellation (which the caller signals via
 * `signal`, not by the stream simply ending).
 */
export class SseStreamEndedError extends Error {
  constructor() {
    super('The SSE stream ended before a message.completed, message.cancelled, or error event arrived.');
    this.name = 'SseStreamEndedError';
  }
}

const TERMINAL_EVENT_TYPES = new Set<SseEvent['type']>(['message.completed', 'message.cancelled', 'error']);

/**
 * Reads `response.body` incrementally and yields each `SseEvent` as soon as
 * a complete frame is available — never buffers the whole response before
 * yielding anything, so a caller can render streamed text token-by-token.
 *
 * Does NOT re-implement SSE parsing: every frame goes through
 * `@dgta/shared`'s `SseStreamParser`/`SseEventSchema`, the exact parser the
 * server's own tests already proved correct (see Task 5's interfaces note).
 *
 * UTF-8 decoding uses a single shared `TextDecoder` instance across chunks,
 * with `{ stream: true }` — required because a chunk boundary from the
 * network can land in the middle of a multi-byte UTF-8 sequence (German
 * copy is full of umlauts); decoding each chunk independently would corrupt
 * exactly that byte sequence.
 *
 * If a frame fails schema validation, `SseParseError.partialEvents` (every
 * event successfully parsed earlier in that same parser call) is yielded
 * before re-throwing — recovering as much of the stream as possible rather
 * than discarding it wholesale (see Task 5's interfaces note on
 * `SseParseError`).
 *
 * `signal`, if provided and already aborted (or aborted mid-stream), ends
 * the generator immediately/early with no error — the caller's own
 * `cancel()` is a deliberate, successful stop, not a stream failure.
 */
export async function* consumeSseStream(response: Response, signal?: AbortSignal): AsyncGenerator<SseEvent> {
  if (signal?.aborted) {
    return;
  }
  if (!response.body) {
    throw new Error('consumeSseStream: response has no readable body.');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  const parser = new SseStreamParser();
  let sawTerminalEvent = false;

  const onAbort = () => {
    void reader.cancel().catch(() => {
      // Nothing useful to do with a failed cancel of an already-ending stream.
    });
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    while (true) {
      if (signal?.aborted) {
        return;
      }

      let readResult: ReadableStreamReadResult<Uint8Array>;
      try {
        readResult = await reader.read();
      } catch (err) {
        if (signal?.aborted) {
          return;
        }
        throw err;
      }
      const { done, value } = readResult;

      if (done) {
        break;
      }

      const chunk = decoder.decode(value, { stream: true });
      let events: SseEvent[];
      try {
        events = parser.push(chunk);
      } catch (err) {
        if (err instanceof SseParseError) {
          for (const event of err.partialEvents) {
            if (TERMINAL_EVENT_TYPES.has(event.type)) {
              sawTerminalEvent = true;
            }
            yield event;
          }
        }
        throw err;
      }

      for (const event of events) {
        if (TERMINAL_EVENT_TYPES.has(event.type)) {
          sawTerminalEvent = true;
        }
        yield event;
      }
    }

    if (signal?.aborted) {
      return;
    }
    if (!sawTerminalEvent) {
      throw new SseStreamEndedError();
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}
