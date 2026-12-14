import { describe, expect, it } from 'vitest';
import { encodeSseEvent } from './events.js';
import { SseParseError, SseStreamParser } from './parser.js';

describe('SseStreamParser', () => {
  it('parses a single complete frame delivered in one push', () => {
    const parser = new SseStreamParser();
    const events = parser.push(encodeSseEvent({ type: 'message.delta', data: { delta: 'a' } }));
    expect(events).toEqual([{ type: 'message.delta', data: { delta: 'a' } }]);
  });

  it('buffers a frame split across two pushes and emits it once complete', () => {
    const parser = new SseStreamParser();
    const frame = encodeSseEvent({ type: 'message.delta', data: { delta: 'ab' } });
    const mid = Math.floor(frame.length / 2);
    expect(parser.push(frame.slice(0, mid))).toEqual([]);
    expect(parser.push(frame.slice(mid))).toEqual([{ type: 'message.delta', data: { delta: 'ab' } }]);
  });

  it('parses correctly when the frame is split at every possible byte offset', () => {
    const events = [
      { type: 'message.started' as const, data: { messageId: 'm1' } },
      { type: 'message.delta' as const, data: { delta: 'Hallo Welt' } },
      { type: 'message.completed' as const, data: { messageId: 'm1', content: 'Hallo Welt' } },
    ];
    const fullStream = events.map(encodeSseEvent).join('');
    for (let offset = 0; offset <= fullStream.length; offset++) {
      const parser = new SseStreamParser();
      const first = parser.push(fullStream.slice(0, offset));
      const second = parser.push(fullStream.slice(offset));
      expect([...first, ...second]).toEqual(events);
    }
  });

  it('parses correctly when the frame is split at every possible byte offset for non-ASCII payloads', () => {
    const events = [
      { type: 'message.started' as const, data: { messageId: 'm1' } },
      { type: 'message.delta' as const, data: { delta: 'Grüße' } },
      { type: 'message.delta' as const, data: { delta: ' Welt 👋' } },
      { type: 'message.completed' as const, data: { messageId: 'm1', content: 'Grüße Welt 👋' } },
    ];
    const fullStream = events.map(encodeSseEvent).join('');
    for (let offset = 0; offset <= fullStream.length; offset++) {
      const parser = new SseStreamParser();
      const first = parser.push(fullStream.slice(0, offset));
      const second = parser.push(fullStream.slice(offset));
      expect([...first, ...second]).toEqual(events);
    }
  });

  it('parses correctly when the stream is pushed one character at a time', () => {
    const events = [
      { type: 'message.started' as const, data: { messageId: 'm1' } },
      { type: 'message.delta' as const, data: { delta: 'Hallo' } },
      { type: 'message.delta' as const, data: { delta: ' Welt' } },
      { type: 'message.completed' as const, data: { messageId: 'm1', content: 'Hallo Welt' } },
    ];
    const fullStream = events.map(encodeSseEvent).join('');
    const parser = new SseStreamParser();
    const received: unknown[] = [];
    for (const char of fullStream) {
      received.push(...parser.push(char));
    }
    expect(received).toEqual(events);
  });

  it('ignores heartbeat comment lines (": ping") without emitting an event', () => {
    const parser = new SseStreamParser();
    expect(parser.push(': ping\n\n')).toEqual([]);
  });

  it('throws on a complete frame whose data fails schema validation', () => {
    const parser = new SseStreamParser();
    expect(() => parser.push('event: message.delta\ndata: {"wrongField":1}\n\n')).toThrow();
  });

  it('throws on a complete frame whose data line is malformed JSON', () => {
    const parser = new SseStreamParser();
    expect(() => parser.push('event: message.delta\ndata: {not json\n\n')).toThrow();
  });

  it('throws on a complete frame that has an event line but no data line', () => {
    const parser = new SseStreamParser();
    expect(() => parser.push('event: message.delta\n\n')).toThrow();
  });

  it('throws on a complete frame that has a data line but no event line', () => {
    const parser = new SseStreamParser();
    expect(() => parser.push('data: {"delta":"a"}\n\n')).toThrow();
  });

  it('recovers after a bad frame: a subsequent valid frame still parses', () => {
    const parser = new SseStreamParser();
    expect(() => parser.push('event: message.delta\ndata: {"wrongField":1}\n\n')).toThrow();
    const events = parser.push(encodeSseEvent({ type: 'message.delta', data: { delta: 'ok' } }));
    expect(events).toEqual([{ type: 'message.delta', data: { delta: 'ok' } }]);
  });

  it('recovers an earlier valid frame via SseParseError when a later frame in the same push is malformed', () => {
    const parser = new SseStreamParser();
    const validFrame = encodeSseEvent({ type: 'message.delta', data: { delta: 'ok' } });
    const malformedFrame = 'event: message.delta\ndata: {"wrongField":1}\n\n';

    let thrown: unknown;
    try {
      parser.push(validFrame + malformedFrame);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(SseParseError);
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as SseParseError).partialEvents).toEqual([
      { type: 'message.delta', data: { delta: 'ok' } },
    ]);
    // The original schema-validation error stays accessible via `.cause`.
    expect((thrown as SseParseError).cause).toBeDefined();
  });

  it('wraps a JSON.parse failure (not just schema validation) in SseParseError, preserving the SyntaxError as .cause', () => {
    const parser = new SseStreamParser();
    const validFrame = encodeSseEvent({ type: 'message.delta', data: { delta: 'ok' } });
    const malformedJsonFrame = 'event: message.delta\ndata: {not json\n\n';

    let thrown: unknown;
    try {
      parser.push(validFrame + malformedJsonFrame);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(SseParseError);
    expect((thrown as SseParseError).partialEvents).toEqual([
      { type: 'message.delta', data: { delta: 'ok' } },
    ]);
    expect((thrown as SseParseError).cause).toBeInstanceOf(SyntaxError);
  });

  it('leaves frames after the malformed one buffered, recoverable by draining with push(\'\')', () => {
    const parser = new SseStreamParser();
    const firstValid = encodeSseEvent({ type: 'message.delta', data: { delta: 'before' } });
    const malformedFrame = 'event: message.delta\ndata: {"wrongField":1}\n\n';
    const secondValid = encodeSseEvent({ type: 'message.delta', data: { delta: 'after' } });

    let thrown: unknown;
    try {
      parser.push(firstValid + malformedFrame + secondValid);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(SseParseError);
    expect((thrown as SseParseError).partialEvents).toEqual([
      { type: 'message.delta', data: { delta: 'before' } },
    ]);
    // The frame queued after the malformed one was never discarded — draining recovers it.
    expect(parser.push('')).toEqual([{ type: 'message.delta', data: { delta: 'after' } }]);
  });

  it('recovers both earlier valid frames via SseParseError when a third frame in the same push is malformed', () => {
    const parser = new SseStreamParser();
    const firstValidFrame = encodeSseEvent({ type: 'message.started', data: { messageId: 'm1' } });
    const secondValidFrame = encodeSseEvent({ type: 'message.delta', data: { delta: 'ok' } });
    const malformedFrame = 'event: message.delta\ndata: {"wrongField":1}\n\n';

    let thrown: unknown;
    try {
      parser.push(firstValidFrame + secondValidFrame + malformedFrame);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(SseParseError);
    expect((thrown as SseParseError).partialEvents).toEqual([
      { type: 'message.started', data: { messageId: 'm1' } },
      { type: 'message.delta', data: { delta: 'ok' } },
    ]);
  });
});
