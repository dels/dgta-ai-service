import { act, renderHook, waitFor } from '@testing-library/react';
import { encodeSseEvent } from '@dgta/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useStreamingMessage } from './useStreamingMessage.js';

/** A `ReadableStream<Uint8Array>` the test can push bytes into (and close) on demand, to observe intermediate hook state between frames. */
function controllableStream(): {
  stream: ReadableStream<Uint8Array>;
  push: (text: string) => void;
  close: () => void;
} {
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
    },
  });
  return {
    stream,
    push: (text: string) => streamController!.enqueue(encoder.encode(text)),
    close: () => streamController!.close(),
  };
}

function sseResponse(stream: ReadableStream<Uint8Array>): Response {
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

describe('useStreamingMessage', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('accumulates delta text into a growing `content` value and sets `status` to "streaming" then "completed"', async () => {
    const { stream, push, close } = controllableStream();
    vi.mocked(fetch).mockResolvedValue(sseResponse(stream));

    const { result } = renderHook(() => useStreamingMessage('conv-1'));

    act(() => {
      result.current.send({ content: 'Hallo', idempotencyKey: '11111111-1111-4111-8111-111111111111' });
    });

    await waitFor(() => expect(result.current.status).toBe('streaming'));

    push(encodeSseEvent({ type: 'message.started', data: { messageId: 'm1' } }));
    await waitFor(() => expect(result.current.messageId).toBe('m1'));

    push(encodeSseEvent({ type: 'message.delta', data: { delta: 'Hallo' } }));
    await waitFor(() => expect(result.current.content).toBe('Hallo'));

    push(encodeSseEvent({ type: 'message.delta', data: { delta: ' Welt' } }));
    await waitFor(() => expect(result.current.content).toBe('Hallo Welt'));

    push(encodeSseEvent({ type: 'message.completed', data: { messageId: 'm1', content: 'Hallo Welt' } }));
    close();
    await waitFor(() => expect(result.current.status).toBe('completed'));

    expect(result.current.content).toBe('Hallo Welt');
  });

  it('sets `status` to "error" and exposes a German message when the server sends an error event', async () => {
    const { stream, push, close } = controllableStream();
    vi.mocked(fetch).mockResolvedValue(sseResponse(stream));

    const { result } = renderHook(() => useStreamingMessage('conv-1'));

    act(() => {
      result.current.send({ content: 'Hallo', idempotencyKey: '22222222-2222-4222-8222-222222222222' });
    });
    await waitFor(() => expect(result.current.status).toBe('streaming'));

    push(encodeSseEvent({ type: 'error', data: { title: 'Upstream fehlgeschlagen', detail: 'provider_error' } }));
    close();

    await waitFor(() => expect(result.current.status).toBe('error'));
    expect(result.current.errorTitle).toBe('Upstream fehlgeschlagen');
  });

  it('maps a pre-flight 402 rejection (before any SSE bytes) to a German error message without ever starting SSE consumption', async () => {
    vi.mocked(fetch).mockResolvedValue(
      new Response(
        JSON.stringify({
          type: 'about:blank',
          title: 'Payment Required',
          status: 402,
          detail: 'Rejected: member_budget_exceeded.',
        }),
        { status: 402, headers: { 'Content-Type': 'application/problem+json' } },
      ),
    );

    const { result } = renderHook(() => useStreamingMessage('conv-1'));

    act(() => {
      result.current.send({ content: 'Hallo', idempotencyKey: '33333333-3333-4333-8333-333333333333' });
    });

    await waitFor(() => expect(result.current.status).toBe('error'));
    expect(result.current.errorTitle).toMatch(/budget/i);
    expect(result.current.content).toBe('');
  });

  it('calling `cancel()` aborts the underlying fetch and the hook transitions to a "cancelled" status', async () => {
    const { stream, push } = controllableStream();
    vi.mocked(fetch).mockResolvedValue(sseResponse(stream));

    const { result } = renderHook(() => useStreamingMessage('conv-1'));

    act(() => {
      result.current.send({ content: 'Hallo', idempotencyKey: '44444444-4444-4444-8444-444444444444' });
    });
    await waitFor(() => expect(result.current.status).toBe('streaming'));

    push(encodeSseEvent({ type: 'message.started', data: { messageId: 'm1' } }));
    await waitFor(() => expect(result.current.messageId).toBe('m1'));

    act(() => {
      result.current.cancel();
    });

    await waitFor(() => expect(result.current.status).toBe('cancelled'));

    const firstCallArgs = vi.mocked(fetch).mock.calls[0]!;
    const signal = (firstCallArgs[1] as RequestInit).signal;
    expect(signal?.aborted).toBe(true);
  });
});
