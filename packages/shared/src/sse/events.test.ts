import { describe, expect, it } from 'vitest';
import { encodeSseEvent, SseEventSchema } from './events.js';

describe('SSE event protocol', () => {
  it('round-trips a message.delta event through encode + schema parse', () => {
    const event = { type: 'message.delta' as const, data: { delta: 'Hallo' } };
    const frame = encodeSseEvent(event);
    expect(frame).toBe('event: message.delta\ndata: {"delta":"Hallo"}\n\n');
    const [, jsonLine] = frame.split('\n');
    const parsedData: unknown = JSON.parse((jsonLine ?? '').slice(6));
    const parsed = SseEventSchema.parse({ type: 'message.delta', data: parsedData });
    expect(parsed).toEqual(event);
  });

  it('rejects an event with an unknown type', () => {
    expect(() => SseEventSchema.parse({ type: 'message.bogus', data: {} })).toThrow();
  });

  it('round-trips a message.started event', () => {
    const event = { type: 'message.started' as const, data: { messageId: 'm1' } };
    const frame = encodeSseEvent(event);
    expect(frame).toBe('event: message.started\ndata: {"messageId":"m1"}\n\n');
    const parsed = SseEventSchema.parse({ type: 'message.started', data: { messageId: 'm1' } });
    expect(parsed).toEqual(event);
  });

  it('round-trips a message.citation event, including optional fields', () => {
    const event = {
      type: 'message.citation' as const,
      data: { citation: { title: 'Doc', url: 'https://example.invalid/doc', snippet: 'An excerpt' } },
    };
    const frame = encodeSseEvent(event);
    expect(frame).toBe(
      'event: message.citation\ndata: {"citation":{"title":"Doc","url":"https://example.invalid/doc","snippet":"An excerpt"}}\n\n',
    );
    const parsed = SseEventSchema.parse({
      type: 'message.citation',
      data: { citation: { title: 'Doc', url: 'https://example.invalid/doc', snippet: 'An excerpt' } },
    });
    expect(parsed).toEqual(event);
  });

  it('round-trips a message.citation event without the optional fields', () => {
    const event = { type: 'message.citation' as const, data: { citation: { title: 'Doc' } } };
    const parsed = SseEventSchema.parse({ type: 'message.citation', data: { citation: { title: 'Doc' } } });
    expect(parsed).toEqual(event);
  });

  it('round-trips a message.completed event', () => {
    const event = { type: 'message.completed' as const, data: { messageId: 'm1', content: 'Hallo Welt' } };
    const frame = encodeSseEvent(event);
    expect(frame).toBe('event: message.completed\ndata: {"messageId":"m1","content":"Hallo Welt"}\n\n');
    const parsed = SseEventSchema.parse({ type: 'message.completed', data: { messageId: 'm1', content: 'Hallo Welt' } });
    expect(parsed).toEqual(event);
  });

  it('round-trips a message.cancelled event', () => {
    const event = { type: 'message.cancelled' as const, data: { messageId: 'm1' } };
    const frame = encodeSseEvent(event);
    expect(frame).toBe('event: message.cancelled\ndata: {"messageId":"m1"}\n\n');
    const parsed = SseEventSchema.parse({ type: 'message.cancelled', data: { messageId: 'm1' } });
    expect(parsed).toEqual(event);
  });

  it('round-trips a usage.updated event', () => {
    const event = { type: 'usage.updated' as const, data: { inputTokens: 10, outputTokens: 20 } };
    const frame = encodeSseEvent(event);
    expect(frame).toBe('event: usage.updated\ndata: {"inputTokens":10,"outputTokens":20}\n\n');
    const parsed = SseEventSchema.parse({ type: 'usage.updated', data: { inputTokens: 10, outputTokens: 20 } });
    expect(parsed).toEqual(event);
  });

  it('round-trips an error event', () => {
    const event = { type: 'error' as const, data: { title: 'Bad Request', detail: 'Something went wrong' } };
    const frame = encodeSseEvent(event);
    expect(frame).toBe('event: error\ndata: {"title":"Bad Request","detail":"Something went wrong"}\n\n');
    const parsed = SseEventSchema.parse({
      type: 'error',
      data: { title: 'Bad Request', detail: 'Something went wrong' },
    });
    expect(parsed).toEqual(event);
  });

  it('rejects a complete-looking event whose data is missing a required field', () => {
    expect(() => SseEventSchema.parse({ type: 'message.delta', data: {} })).toThrow();
  });
});
