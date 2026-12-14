import { SseEventSchema, type SseEvent } from './events.js';

/**
 * Thrown by `SseStreamParser#push` when a complete frame fails validation.
 * `push`'s return value only ever carries the events parsed by a *fully
 * successful* call — when a frame partway through a batch is malformed, any
 * events already parsed earlier in that same call are not returned (the
 * throw skips `return events`) and are not retained in the buffer for a
 * later `push` (the malformed frame, and everything before it, has already
 * been consumed). Without this type those earlier events would simply be
 * lost. A caller that wants them must catch `SseParseError` and read
 * `.partialEvents` instead of relying on `push`'s return value.
 */
export class SseParseError extends Error {
  constructor(
    message: string,
    public readonly partialEvents: SseEvent[],
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'SseParseError';
  }
}

/**
 * Stateful, fragment-safe parser for the SSE wire protocol produced by
 * `encodeSseEvent`. Frames may arrive split across arbitrary chunk
 * boundaries (byte offsets, not line boundaries) — `push` buffers any
 * incomplete trailing frame internally and never throws on it; it throws
 * only when a *complete* frame's data fails `SseEventSchema` validation.
 *
 * All-or-nothing-per-push: on success `push` returns every event parsed
 * in that call. On failure it throws `SseParseError` instead of returning
 * anything — the triggering frame is invalid, but any events parsed
 * *earlier* in that same call are not lost: they are attached to the
 * error's `partialEvents` field, not the (never-reached) return value. Any
 * complete frames still sitting in the buffer *after* the malformed one are
 * untouched by the throw — call `push('')` to drain and parse them.
 */
export class SseStreamParser {
  private buffer = '';

  // Malformed frame is consumed (not retained): a retry can't usefully reprocess it, so
  // it and everything before it are gone from the buffer; complete frames queued after it
  // stay buffered and surface on the next push() (including push('') to drain them now).
  push(chunk: string): SseEvent[] {
    this.buffer += chunk;
    const events: SseEvent[] = [];

    let terminatorIndex = this.buffer.indexOf('\n\n');
    while (terminatorIndex !== -1) {
      const rawFrame = this.buffer.slice(0, terminatorIndex);
      this.buffer = this.buffer.slice(terminatorIndex + 2);

      let event: SseEvent | undefined;
      try {
        event = this.parseFrame(rawFrame);
      } catch (cause) {
        throw new SseParseError(
          `SSE frame failed validation: ${cause instanceof Error ? cause.message : String(cause)}`,
          events,
          cause,
        );
      }
      if (event) {
        events.push(event);
      }

      terminatorIndex = this.buffer.indexOf('\n\n');
    }

    return events;
  }

  private parseFrame(rawFrame: string): SseEvent | undefined {
    let eventType: string | undefined;
    let dataLine: string | undefined;

    for (const line of rawFrame.split('\n')) {
      if (line.startsWith(':')) {
        // Comment / heartbeat line (e.g. ": ping") — ignored.
        continue;
      }
      if (line.startsWith('event:')) {
        eventType = line.slice('event:'.length).trim();
      } else if (line.startsWith('data:')) {
        dataLine = line.slice('data:'.length).trim();
      }
    }

    if (eventType === undefined && dataLine === undefined) {
      // Neither an event: nor a data: line in this frame (e.g. a pure heartbeat/comment
      // frame) — nothing to emit, and nothing to validate.
      return undefined;
    }

    // A frame with only one of the two lines is malformed, not absent — let schema
    // validation reject it (a missing `type` or a missing/invalid `data` both fail
    // SseEventSchema.parse) rather than silently dropping it.
    const rawData: unknown = dataLine === undefined ? undefined : JSON.parse(dataLine);
    return SseEventSchema.parse({ type: eventType, data: rawData });
  }
}
