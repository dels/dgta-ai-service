import { SseEventSchema, type SseEvent } from './events.js';

/**
 * Stateful, fragment-safe parser for the SSE wire protocol produced by
 * `encodeSseEvent`. Frames may arrive split across arbitrary chunk
 * boundaries (byte offsets, not line boundaries) — `push` buffers any
 * incomplete trailing frame internally and never throws on it; it throws
 * only when a *complete* frame's data fails `SseEventSchema` validation.
 */
export class SseStreamParser {
  private buffer = '';

  push(chunk: string): SseEvent[] {
    this.buffer += chunk;
    const events: SseEvent[] = [];

    let terminatorIndex = this.buffer.indexOf('\n\n');
    while (terminatorIndex !== -1) {
      const rawFrame = this.buffer.slice(0, terminatorIndex);
      this.buffer = this.buffer.slice(terminatorIndex + 2);

      const event = this.parseFrame(rawFrame);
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
