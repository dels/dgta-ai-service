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

    if (eventType === undefined || dataLine === undefined) {
      // No event/data pair in this frame (e.g. a pure heartbeat) — nothing to emit.
      return undefined;
    }

    const rawData: unknown = JSON.parse(dataLine);
    return SseEventSchema.parse({ type: eventType, data: rawData });
  }
}
