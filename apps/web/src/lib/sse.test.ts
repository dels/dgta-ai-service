// @vitest-environment node
//
// Forced to the 'node' Vitest environment (rather than this project's jsdom
// default) deliberately: jsdom's ReadableStream/Uint8Array/Response are a
// separate realm from Node's, and feeding a jsdom-constructed stream through
// code written against Node's web-stream globals produces confusing
// "instanceof" failures that have nothing to do with the SSE parsing logic
// under test here.
import { encodeSseEvent, type SseEvent } from '@dgta/shared';
import { describe, expect, it } from 'vitest';
import { consumeSseStream } from './sse.js';

/** Builds a `Response` whose body is a `ReadableStream<Uint8Array>` that enqueues `chunks` one at a time. */
function responseFromChunks(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream);
}

/** Splits `text` into `n`-ish arbitrary-size pieces, deliberately not aligned to frame or line boundaries. */
function splitIntoChunks(text: string, sizes: number[]): string[] {
  const chunks: string[] = [];
  let offset = 0;
  for (const size of sizes) {
    chunks.push(text.slice(offset, offset + size));
    offset += size;
  }
  if (offset < text.length) {
    chunks.push(text.slice(offset));
  }
  return chunks;
}

async function collect(gen: AsyncGenerator<SseEvent>): Promise<SseEvent[]> {
  const events: SseEvent[] = [];
  for await (const event of gen) {
    events.push(event);
  }
  return events;
}

describe('consumeSseStream', () => {
  it('yields parsed SseEvent values as a ReadableStream of chunks arrives', async () => {
    const events: SseEvent[] = [
      { type: 'message.started', data: { messageId: 'm1' } },
      { type: 'message.delta', data: { delta: 'Hallo' } },
      { type: 'message.delta', data: { delta: ' Welt' } },
      { type: 'message.completed', data: { messageId: 'm1', content: 'Hallo Welt' } },
    ];
    const encoded = events.map((event) => encodeSseEvent(event)).join('');
    // Deliberately small, uneven chunk sizes that do not align with frame or
    // line boundaries, to prove the parser buffers partial frames correctly.
    const chunks = splitIntoChunks(encoded, [5, 17, 3, 40, 2]);

    const response = responseFromChunks(chunks);
    const result = await collect(consumeSseStream(response));

    expect(result).toEqual(events);
  });

  it('splits a chunk in the middle of a multi-byte UTF-8 character (German umlaut) without corrupting it', async () => {
    const event: SseEvent = {
      type: 'message.completed',
      data: { messageId: 'm1', content: 'Über Wörterbücher spricht man selten.' },
    };
    const encoded = encodeSseEvent(event);
    const encoder = new TextEncoder();
    const bytes = encoder.encode(encoded);
    // Find a byte offset that lands inside a multi-byte UTF-8 sequence (a
    // continuation byte, 0b10xxxxxx) and split there — this is the case a
    // naive per-chunk `TextDecoder().decode(chunk)` (no `{ stream: true }`,
    // no shared decoder instance across chunks) would corrupt.
    let splitIndex = -1;
    for (let i = 1; i < bytes.length; i++) {
      if ((bytes[i]! & 0b1100_0000) === 0b1000_0000) {
        splitIndex = i;
        break;
      }
    }
    expect(splitIndex).toBeGreaterThan(0);

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, splitIndex));
        controller.enqueue(bytes.slice(splitIndex));
        controller.close();
      },
    });
    const response = new Response(stream);

    const result = await collect(consumeSseStream(response));
    expect(result).toEqual([event]);
  });

  it('propagates a thrown error if the stream ends before message.completed', async () => {
    const events: SseEvent[] = [
      { type: 'message.started', data: { messageId: 'm1' } },
      { type: 'message.delta', data: { delta: 'Hallo' } },
    ];
    const encoded = events.map((event) => encodeSseEvent(event)).join('');
    const response = responseFromChunks([encoded]);

    await expect(collect(consumeSseStream(response))).rejects.toThrow(/ended before/i);
  });

  it('stops yielding and the generator ends cleanly once an AbortSignal fires', async () => {
    const events: SseEvent[] = [
      { type: 'message.started', data: { messageId: 'm1' } },
      { type: 'message.delta', data: { delta: 'Hallo' } },
    ];
    const encoded = events.map((event) => encodeSseEvent(event)).join('');
    const response = responseFromChunks([encoded]);
    const controller = new AbortController();
    controller.abort();

    const result = await collect(consumeSseStream(response, controller.signal));
    expect(result).toEqual([]);
  });
});
