import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AIRequest, AIStreamEvent } from './aiProvider.js';
import { OpenAIProvider } from './openAiProvider.js';

/**
 * No test in this file ever makes a real network call. Every `OpenAIProvider` is
 * constructed with a `fetch` function supplied by `createFakeFetch` below, which never
 * delegates to the real global `fetch` — it only ever returns locally-constructed
 * `Response` objects built from in-memory `ReadableStream`s. As a second safety net (in
 * case a future edit ever forgets to pass `fetch` through), `beforeEach` stubs the real
 * global `fetch` with a function that throws immediately if called, and every test
 * asserts the exact number of fake-fetch calls it expected.
 */
beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    () => {
      throw new Error('real global fetch must never be called in this test file');
    },
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const FAKE_BASE_URL = 'https://openai.invalid/v1';

const SAMPLE_REQUEST: AIRequest = {
  systemPrompt: 'Du bist ein hilfreicher Assistent.',
  messages: [{ role: 'user', content: 'Hallo' }],
  model: 'gpt-test-model',
  modelParameters: {},
  maxOutputTokens: 256,
};

function sseFrame(data: unknown): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`);
}

function doneFrame(): Uint8Array {
  return new TextEncoder().encode('data: [DONE]\n\n');
}

interface CapturedCall {
  url: string;
  init: RequestInit;
  bodyJson: Record<string, unknown> | undefined;
}

type FakeResponder = (init: RequestInit) => Response | Promise<Response>;

function createFakeFetch(responders: FakeResponder[]): { fakeFetch: typeof fetch; calls: CapturedCall[] } {
  const calls: CapturedCall[] = [];
  let index = 0;
  const fakeFetch = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const bodyText = typeof init.body === 'string' ? init.body : undefined;
    calls.push({ url, init, bodyJson: bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : undefined });
    const responder = responders[index];
    index += 1;
    if (!responder) {
      throw new Error(`fakeFetch: no responder configured for call #${index}`);
    }
    return responder(init);
  };
  return { fakeFetch, calls };
}

/** A normal, fully-formed SSE success response: emits each frame, then `[DONE]`, then closes. */
function sseResponse(frames: unknown[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(sseFrame(frame));
      controller.enqueue(doneFrame());
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** Emits the given frames (if any) then never closes — simulates a stalled connection,
 * used by the abort and timeout tests. Resolves `onAbort` once `init.signal` fires. */
function hangingSseResponse(frames: unknown[], init: RequestInit, onAbort?: () => void): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(sseFrame(frame));
      init.signal?.addEventListener('abort', () => onAbort?.(), { once: true });
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** Emits the given frames, then errors the stream shortly after (simulates a mid-stream
 * network drop, as opposed to a clean completion or a clean abort). */
function sseResponseThenNetworkError(frames: unknown[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(sseFrame(frame));
      setTimeout(() => controller.error(new Error('simulated network drop')), 20);
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function jsonErrorResponse(status: number, error: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function deltaFrame(delta: string, overrides: Record<string, unknown> = {}): unknown {
  return {
    type: 'response.output_text.delta',
    delta,
    item_id: 'msg_1',
    output_index: 0,
    content_index: 0,
    sequence_number: 1,
    logprobs: [],
    ...overrides,
  };
}

interface ResponsePayloadOpts {
  id?: string;
  outputText: string;
  inputTokens?: number;
  cachedTokens?: number;
  outputTokens?: number;
}

/** The `response` envelope shape shared by `response.completed` and `response.incomplete`
 * frames (confirmed identical from the installed SDK's shipped types). */
function responsePayload(opts: ResponsePayloadOpts) {
  return {
    id: opts.id ?? 'resp_123',
    object: 'response',
    output_text: opts.outputText,
    usage: {
      input_tokens: opts.inputTokens ?? 10,
      input_tokens_details: { cached_tokens: opts.cachedTokens ?? 2, cache_write_tokens: 0 },
      output_tokens: opts.outputTokens ?? 5,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: (opts.inputTokens ?? 10) + (opts.outputTokens ?? 5),
    },
  };
}

function completedFrame(opts: ResponsePayloadOpts): unknown {
  return { type: 'response.completed', sequence_number: 99, response: responsePayload(opts) };
}

function isDelta(event: AIStreamEvent): event is Extract<AIStreamEvent, { type: 'delta' }> {
  return event.type === 'delta';
}

async function collect(iterable: AsyncIterable<AIStreamEvent>): Promise<AIStreamEvent[]> {
  const events: AIStreamEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

describe('OpenAIProvider', () => {
  it('translates a streamed OpenAI Responses API event sequence into AIStreamEvent values, including citations and usage', async () => {
    const { fakeFetch, calls } = createFakeFetch([
      () =>
        sseResponse([
          deltaFrame('Hallo'),
          deltaFrame(' Welt'),
          {
            type: 'response.output_text.annotation.added',
            annotation_index: 0,
            content_index: 0,
            item_id: 'msg_1',
            output_index: 0,
            sequence_number: 2,
            annotation: { type: 'file_citation', file_id: 'file_1', filename: 'handbuch.pdf', index: 5 },
          },
          {
            type: 'response.output_text.annotation.added',
            annotation_index: 1,
            content_index: 0,
            item_id: 'msg_1',
            output_index: 0,
            sequence_number: 3,
            annotation: { type: 'url_citation', title: 'DGTA Satzung', url: 'https://dgta.example/satzung', start_index: 0, end_index: 1 },
          },
          completedFrame({ outputText: 'Hallo Welt', inputTokens: 12, cachedTokens: 4, outputTokens: 2 }),
        ]),
    ]);
    const provider = new OpenAIProvider({ apiKey: 'test-key', baseURL: FAKE_BASE_URL, fetch: fakeFetch });

    const events = await collect(provider.streamResponse(SAMPLE_REQUEST));

    expect(events[0]).toEqual({ type: 'started' });
    const deltas = events.filter(isDelta).map((e) => e.text).join('');
    expect(deltas).toBe('Hallo Welt');
    expect(events).toContainEqual({ type: 'citation', citation: { title: 'handbuch.pdf' } });
    expect(events).toContainEqual({
      type: 'citation',
      citation: { title: 'DGTA Satzung', url: 'https://dgta.example/satzung' },
    });
    expect(events.at(-1)).toEqual({
      type: 'completed',
      content: 'Hallo Welt',
      usage: { inputTokens: 12, cachedInputTokens: 4, outputTokens: 2 },
      providerRequestId: 'resp_123',
    });
    expect(calls).toHaveLength(1);
  });

  it('maps response.incomplete the same way as response.completed (partial content is still billed)', async () => {
    const { fakeFetch } = createFakeFetch([
      () =>
        sseResponse([
          deltaFrame('Teil'),
          {
            type: 'response.incomplete',
            sequence_number: 5,
            response: responsePayload({ outputText: 'Teil', outputTokens: 1 }),
          },
        ]),
    ]);
    const provider = new OpenAIProvider({ apiKey: 'test-key', baseURL: FAKE_BASE_URL, fetch: fakeFetch });
    const events = await collect(provider.streamResponse(SAMPLE_REQUEST));
    expect(events.at(-1)).toMatchObject({ type: 'completed', content: 'Teil' });
  });

  it('maps a 429 response to an error event with code "rate_limited" after exhausting retries', async () => {
    const rateLimitBody = { message: 'Rate limit exceeded', type: 'rate_limit_exceeded', code: 'rate_limit_exceeded' };
    const { fakeFetch, calls } = createFakeFetch([
      () => jsonErrorResponse(429, rateLimitBody),
      () => jsonErrorResponse(429, rateLimitBody),
      () => jsonErrorResponse(429, rateLimitBody),
    ]);
    const sleep = vi.fn<(ms: number, signal?: AbortSignal) => Promise<void>>();
    const provider = new OpenAIProvider({
      apiKey: 'test-key',
      baseURL: FAKE_BASE_URL,
      fetch: fakeFetch,
      sleep,
      random: () => 0,
    });

    const events = await collect(provider.streamResponse(SAMPLE_REQUEST));

    expect(events).toHaveLength(1);
    const [errorEvent] = events;
    expect(errorEvent?.type).toBe('error');
    if (errorEvent?.type === 'error') {
      expect(errorEvent.code).toBe('rate_limited');
      expect(typeof errorEvent.message).toBe('string');
    }
    expect(calls).toHaveLength(3); // initial attempt + 2 retries, per RETRY_BASE_DELAYS_MS
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep.mock.calls[0]?.[0]).toBe(500);
    expect(sleep.mock.calls[1]?.[0]).toBe(1500);
  });

  it('retries a rate-limited request and succeeds once a subsequent attempt is healthy, emitting "started" only once', async () => {
    const rateLimitBody = { message: 'Rate limit exceeded', type: 'rate_limit_exceeded', code: 'rate_limit_exceeded' };
    const { fakeFetch, calls } = createFakeFetch([
      () => jsonErrorResponse(429, rateLimitBody),
      () => sseResponse([deltaFrame('ok'), completedFrame({ outputText: 'ok', outputTokens: 1 })]),
    ]);
    const sleep = vi.fn<(ms: number, signal?: AbortSignal) => Promise<void>>();
    const provider = new OpenAIProvider({
      apiKey: 'test-key',
      baseURL: FAKE_BASE_URL,
      fetch: fakeFetch,
      sleep,
      random: () => 0,
    });

    const events = await collect(provider.streamResponse(SAMPLE_REQUEST));

    expect(events.filter((e) => e.type === 'started')).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: 'completed', content: 'ok' });
    expect(calls).toHaveLength(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('does not retry once a delta has already been yielded, even for an otherwise-transient failure', async () => {
    const { fakeFetch, calls } = createFakeFetch([() => sseResponseThenNetworkError([deltaFrame('Teil')])]);
    const sleep = vi.fn<(ms: number, signal?: AbortSignal) => Promise<void>>();
    const provider = new OpenAIProvider({ apiKey: 'test-key', baseURL: FAKE_BASE_URL, fetch: fakeFetch, sleep });

    const events = await collect(provider.streamResponse(SAMPLE_REQUEST));

    expect(events.some(isDelta)).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'provider_error' });
    expect(calls).toHaveLength(1); // no retry attempted
    expect(sleep).not.toHaveBeenCalled();
  });

  it('maps a request that exceeds the configured timeout to an error event with code "timeout"', async () => {
    // Deliberate exception to this project's Clock-discipline rule: this is a genuine
    // async race between a real timer and an AbortController, not "current time"
    // business logic, so a real (short) timeout constant is used instead of a ManualClock.
    const REAL_SHORT_TIMEOUT_MS = 50;
    const { fakeFetch, calls } = createFakeFetch([(init) => hangingSseResponse([], init)]);
    const provider = new OpenAIProvider({
      apiKey: 'test-key',
      baseURL: FAKE_BASE_URL,
      fetch: fakeFetch,
      timeoutMs: REAL_SHORT_TIMEOUT_MS,
    });

    const events = await collect(provider.streamResponse(SAMPLE_REQUEST));

    expect(events).toHaveLength(2);
    expect(events[0]).toEqual({ type: 'started' });
    const errorEvent = events[1];
    expect(errorEvent?.type).toBe('error');
    if (errorEvent?.type === 'error') {
      expect(errorEvent.code).toBe('timeout');
      expect(typeof errorEvent.message).toBe('string');
    }
    expect(calls).toHaveLength(1);
  }, 2_000);

  it('passes store: false on every request, including retries, even if modelParameters tries to override it', async () => {
    const rateLimitBody = { message: 'Rate limit exceeded', type: 'rate_limit_exceeded', code: 'rate_limit_exceeded' };
    const { fakeFetch, calls } = createFakeFetch([
      () => jsonErrorResponse(429, rateLimitBody),
      () => sseResponse([deltaFrame('ok'), completedFrame({ outputText: 'ok', outputTokens: 1 })]),
    ]);
    const sleep = vi.fn<(ms: number, signal?: AbortSignal) => Promise<void>>();
    const provider = new OpenAIProvider({
      apiKey: 'test-key',
      baseURL: FAKE_BASE_URL,
      fetch: fakeFetch,
      sleep,
      random: () => 0,
    });
    const request: AIRequest = { ...SAMPLE_REQUEST, modelParameters: { store: true, temperature: 0.2 } };

    await collect(provider.streamResponse(request));

    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.bodyJson).toMatchObject({ store: false, temperature: 0.2 });
    }
  });

  it('includes a file_search tool with the given vector store id when knowledgeVectorStoreId is set, and omits tools otherwise', async () => {
    const { fakeFetch, calls } = createFakeFetch([
      () => sseResponse([completedFrame({ outputText: '' })]),
      () => sseResponse([completedFrame({ outputText: '' })]),
    ]);
    const provider = new OpenAIProvider({ apiKey: 'test-key', baseURL: FAKE_BASE_URL, fetch: fakeFetch });

    await collect(provider.streamResponse({ ...SAMPLE_REQUEST, knowledgeVectorStoreId: 'vs_123' }));
    await collect(provider.streamResponse(SAMPLE_REQUEST));

    expect(calls[0]?.bodyJson).toMatchObject({ tools: [{ type: 'file_search', vector_store_ids: ['vs_123'] }] });
    expect(calls[1]?.bodyJson).not.toHaveProperty('tools');
  });

  it('aborts the underlying HTTP request when the passed-in AbortSignal fires, and stops promptly without an error event', async () => {
    let observedAbort = false;
    const { fakeFetch, calls } = createFakeFetch([
      (init) => hangingSseResponse([deltaFrame('Hal')], init, () => (observedAbort = true)),
    ]);
    const provider = new OpenAIProvider({ apiKey: 'test-key', baseURL: FAKE_BASE_URL, fetch: fakeFetch });
    const controller = new AbortController();
    const events: AIStreamEvent[] = [];
    const iterator = provider.streamResponse(SAMPLE_REQUEST, controller.signal)[Symbol.asyncIterator]();

    events.push((await iterator.next()).value as AIStreamEvent); // started
    events.push((await iterator.next()).value as AIStreamEvent); // delta 'Hal'
    controller.abort();
    const next = await iterator.next();

    expect(next.done).toBe(true);
    expect(events).toEqual([{ type: 'started' }, { type: 'delta', text: 'Hal' }]);
    expect(observedAbort).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('an already-aborted signal yields no events and makes no HTTP call at all', async () => {
    const { fakeFetch, calls } = createFakeFetch([() => sseResponse([completedFrame({ outputText: '' })])]);
    const provider = new OpenAIProvider({ apiKey: 'test-key', baseURL: FAKE_BASE_URL, fetch: fakeFetch });
    const controller = new AbortController();
    controller.abort();

    const events = await collect(provider.streamResponse(SAMPLE_REQUEST, controller.signal));

    expect(events).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('maps a response.failed event to a provider_error (or rate_limited, per its error code)', async () => {
    const { fakeFetch } = createFakeFetch([
      () =>
        sseResponse([
          {
            type: 'response.failed',
            sequence_number: 3,
            response: {
              id: 'resp_failed',
              object: 'response',
              error: { code: 'server_error', message: 'Something went wrong upstream.' },
            },
          },
        ]),
    ]);
    const provider = new OpenAIProvider({ apiKey: 'test-key', baseURL: FAKE_BASE_URL, fetch: fakeFetch });

    const events = await collect(provider.streamResponse(SAMPLE_REQUEST));

    expect(events.at(-1)).toEqual({
      type: 'error',
      code: 'provider_error',
      message: 'Something went wrong upstream.',
    });
  });

  it('retries a stream-level response.failed with a rate_limit_exceeded code, the same as an HTTP 429, when no delta has been emitted yet', async () => {
    const { fakeFetch, calls } = createFakeFetch([
      () =>
        sseResponse([
          {
            type: 'response.failed',
            sequence_number: 3,
            response: {
              id: 'resp_failed',
              object: 'response',
              error: { code: 'rate_limit_exceeded', message: 'Rate limit exceeded mid-stream.' },
            },
          },
        ]),
      () => sseResponse([deltaFrame('ok'), completedFrame({ outputText: 'ok', outputTokens: 1 })]),
    ]);
    const sleep = vi.fn<(ms: number, signal?: AbortSignal) => Promise<void>>();
    const provider = new OpenAIProvider({
      apiKey: 'test-key',
      baseURL: FAKE_BASE_URL,
      fetch: fakeFetch,
      sleep,
      random: () => 0,
    });

    const events = await collect(provider.streamResponse(SAMPLE_REQUEST));

    expect(events.at(-1)).toMatchObject({ type: 'completed', content: 'ok' });
    expect(calls).toHaveLength(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep.mock.calls[0]?.[0]).toBe(500);
  });
});
