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

/** A frame carrying an explicit named SSE `event:` line ahead of its `data:` line — as
 * opposed to `sseFrame`, which only ever writes a bare `data:` frame. The installed
 * `openai` SDK's own generic SSE decoder treats these two wire forms very differently
 * for `event: error` specifically (see the two new tests below that use this), so a
 * fixture needs to be able to produce either one explicitly. */
function namedSseFrame(event: string, data: unknown): Uint8Array {
  return new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function doneFrame(): Uint8Array {
  return new TextEncoder().encode('data: [DONE]\n\n');
}

/** Frames passed to `sseResponse`/`hangingSseResponse` are usually plain JS values that
 * still need wrapping into a bare `data:` frame, but a test building a `namedSseFrame(...)`
 * has already produced the final wire bytes — pass those straight through unchanged. */
function toFrameBytes(frame: unknown): Uint8Array {
  return frame instanceof Uint8Array ? frame : sseFrame(frame);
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
      for (const frame of frames) controller.enqueue(toFrameBytes(frame));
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
      for (const frame of frames) controller.enqueue(toFrameBytes(frame));
      init.signal?.addEventListener('abort', () => onAbort?.(), { once: true });
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** Emits the given frames, then errors the stream (simulates a mid-stream network drop,
 * as opposed to a clean completion or a clean abort). Pull-based rather than timer-based:
 * the first `pull()` (triggered by the consumer's first read) synchronously enqueues every
 * frame, and only the next `pull()` (once those are drained) errors the stream — so there
 * is no real clock involved, and no race where a `setTimeout`-driven `controller.error()`
 * could fire before a slow/loaded consumer has actually read the already-enqueued frames. */
function sseResponseThenNetworkError(frames: unknown[]): Response {
  let pullCount = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pullCount += 1;
      if (pullCount === 1) {
        for (const frame of frames) controller.enqueue(toFrameBytes(frame));
        return;
      }
      controller.error(new Error('simulated network drop'));
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** Never resolves on its own — simulates a stalled connect/headers phase (the fetch call
 * itself never settles). Only resolves/rejects once `init.signal` fires, same as a real
 * `fetch()` call would when its signal aborts. Used to exercise the header-phase (as
 * opposed to body-phase) timeout and abort branches, which a response that resolves
 * immediately can never reach. */
function pendingThenAbortRejects(init: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    init.signal?.addEventListener(
      'abort',
      () => reject(new DOMException('The operation was aborted.', 'AbortError')),
      { once: true },
    );
  });
}

/** Emits each frame separated by a `gapMs` `setTimeout` delay, then `[DONE]` and closes —
 * real time unless the calling test is running under `vi.useFakeTimers()` (as the
 * inactivity-reset test below is), in which case the delay is virtual. Used to prove the
 * inactivity timeout resets per received item rather than bounding the whole attempt: with
 * `gapMs` well under `timeoutMs` but `frames.length * gapMs` well over it, a whole-attempt
 * timeout would fail this where a correct inactivity timeout succeeds. */
function sseResponseWithDelays(frames: unknown[], gapMs: number): Response {
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const frame of frames) {
        await new Promise((resolve) => setTimeout(resolve, gapMs));
        controller.enqueue(sseFrame(frame));
      }
      controller.enqueue(doneFrame());
      controller.close();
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

  it('maps a response.completed with no usage field at all to AIStreamEvent usage: undefined, never an all-zero fallback', async () => {
    // Fix 2 of the final whole-branch review (docs/decisions.md): the Responses API is
    // documented to always include `usage` on a terminal event, but the shipped type marks it
    // optional — this is the documented-as-possible edge case where it's genuinely absent.
    // `mapUsage` previously fell back to `{ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0
    // }`, which is numeric, not `undefined` — budgetService.ts's `settleGeneration` (`hasKnownUsage`)
    // treats a numeric 0 as "known usage of zero" and bills accordingly, completely bypassing its
    // own conservative full-reservation-charge safety net, which only engages on `undefined`.
    const { fakeFetch, calls } = createFakeFetch([
      () =>
        sseResponse([
          deltaFrame('Hallo'),
          {
            type: 'response.completed',
            sequence_number: 99,
            response: {
              id: 'resp_no_usage',
              object: 'response',
              output_text: 'Hallo',
              // Deliberately no `usage` key at all.
            },
          },
        ]),
    ]);
    const provider = new OpenAIProvider({ apiKey: 'test-key', baseURL: FAKE_BASE_URL, fetch: fakeFetch });

    const events = await collect(provider.streamResponse(SAMPLE_REQUEST));

    const completed = events.at(-1);
    expect(completed?.type).toBe('completed');
    expect(completed && completed.type === 'completed' ? completed.usage : 'MISSING-COMPLETED-EVENT').toBeUndefined();
    // `usage` must be ABSENT from the event object entirely, not merely `undefined`-valued — an
    // explicit `usage: undefined` key could still slip through a careless destructure/spread.
    expect(completed && completed.type === 'completed' ? 'usage' in completed : true).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it('maps response.incomplete the same way as response.completed (partial content is still billed)', async () => {
    const { fakeFetch, calls } = createFakeFetch([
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
    expect(calls).toHaveLength(1);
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

  it('surfaces a mid-stream network drop (a plain connection error, not an OpenAI.APIConnectionError) as provider_error without retrying', async () => {
    // NOTE: this is a plain `Error` thrown by the fake body's ReadableStream, which the SDK
    // re-throws unchanged — it is never classified as `OpenAI.APIConnectionError` (that
    // class wraps the SDK's *own* fetch-level failures specifically), so this case is
    // non-retried regardless of whether a delta was already emitted. The dedicated
    // "does not retry ... once a delta has already been yielded" test below is the one
    // that actually exercises the `!deltaEmitted` guard, using a failure type that WOULD
    // otherwise be retried.
    const { fakeFetch, calls } = createFakeFetch([() => sseResponseThenNetworkError([deltaFrame('Teil')])]);
    const sleep = vi.fn<(ms: number, signal?: AbortSignal) => Promise<void>>();
    const provider = new OpenAIProvider({ apiKey: 'test-key', baseURL: FAKE_BASE_URL, fetch: fakeFetch, sleep });

    const events = await collect(provider.streamResponse(SAMPLE_REQUEST));

    expect(events.some(isDelta)).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'provider_error' });
    expect(calls).toHaveLength(1); // no retry attempted
    expect(sleep).not.toHaveBeenCalled();
  });

  it('does not retry a rate-limited (otherwise-retryable) failure once a delta has already been yielded', async () => {
    // Uses a failure kind (`response.failed` with a `rate_limit_exceeded` code) that the
    // "retries a stream-level response.failed ..." test below proves IS retried when no
    // delta has been emitted yet — so this test genuinely exercises the `!deltaEmitted`
    // guard: if that guard were ever removed, this test would observe a second fetch call,
    // a `sleep` call, and a final `completed` event instead of the asserted outcome.
    const { fakeFetch, calls } = createFakeFetch([
      () =>
        sseResponse([
          deltaFrame('Teil'),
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
      () => sseResponse([deltaFrame('would-not-be-reached'), completedFrame({ outputText: 'would-not-be-reached' })]),
    ]);
    const sleep = vi.fn<(ms: number, signal?: AbortSignal) => Promise<void>>();
    const provider = new OpenAIProvider({ apiKey: 'test-key', baseURL: FAKE_BASE_URL, fetch: fakeFetch, sleep });

    const events = await collect(provider.streamResponse(SAMPLE_REQUEST));

    expect(events.some(isDelta)).toBe(true);
    expect(events.at(-1)).toEqual({
      type: 'error',
      code: 'rate_limited',
      message: 'Rate limit exceeded mid-stream.',
    });
    expect(calls).toHaveLength(1); // no retry attempted — a delta had already been yielded
    expect(sleep).not.toHaveBeenCalled();
  });

  describe('inactivity timeout handling (deterministic fake timers)', () => {
    // These four tests previously depended on real wall-clock timing (real `setTimeout`
    // races against real short-millisecond constants), which is more real-clock dependence
    // than this project's Clock-discipline rule intends to sanction, and created a genuine
    // flakiness risk under CI load (the inactivity-reset test's 9×15ms-real-gaps-under-a-
    // 100ms-real-timeout margin was especially tight). Now that `openAiProvider.ts`'s
    // inactivity-timeout mechanism is injectable (`setTimeoutFn`/`clearTimeoutFn`, mirroring
    // how `sleep`/`random` are already injectable for retry backoff), every one of them is
    // converted to `vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }) +
    // vi.advanceTimersByTimeAsync(...)` — scoped to only `setTimeout`/`clearTimeout` (not a
    // blanket `vi.useFakeTimers()`) so `queueMicrotask`, `performance.now()`, and the Node
    // stream/fetch internals the SDK itself relies on stay real and unaffected.
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    function fakeTimerFns(): {
      setTimeoutFn: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
      clearTimeoutFn: (handle: ReturnType<typeof setTimeout> | undefined) => void;
    } {
      // Wraps the (faked, since `vi.useFakeTimers` replaces the global binding) `setTimeout`/
      // `clearTimeout` rather than passing them directly, so each test can assert
      // `openAiProvider.ts` actually went through this injection point instead of a stray
      // direct call that happened to also hit the faked global.
      return {
        setTimeoutFn: vi.fn((callback: () => void, ms: number) => setTimeout(callback, ms)),
        clearTimeoutFn: vi.fn((handle: ReturnType<typeof setTimeout> | undefined) => clearTimeout(handle)),
      };
    }

    it('maps a request that exceeds the configured timeout to an error event with code "timeout"', async () => {
      const TIMEOUT_MS = 50;
      const { fakeFetch, calls } = createFakeFetch([(init) => hangingSseResponse([], init)]);
      const { setTimeoutFn, clearTimeoutFn } = fakeTimerFns();
      const provider = new OpenAIProvider({
        apiKey: 'test-key',
        baseURL: FAKE_BASE_URL,
        fetch: fakeFetch,
        timeoutMs: TIMEOUT_MS,
        setTimeoutFn,
        clearTimeoutFn,
      });

      let settled = false;
      const eventsPromise = collect(provider.streamResponse(SAMPLE_REQUEST));
      void eventsPromise.then(() => {
        settled = true;
      });

      // Proves the clock driving this test is virtual, not real: advancing to just short
      // of the timeout must not resolve the generator yet.
      await vi.advanceTimersByTimeAsync(TIMEOUT_MS - 1);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      const events = await eventsPromise;

      expect(events).toHaveLength(2);
      expect(events[0]).toEqual({ type: 'started' });
      const errorEvent = events[1];
      expect(errorEvent?.type).toBe('error');
      if (errorEvent?.type === 'error') {
        expect(errorEvent.code).toBe('timeout');
        expect(typeof errorEvent.message).toBe('string');
      }
      expect(calls).toHaveLength(1);
      expect(setTimeoutFn).toHaveBeenCalledWith(expect.any(Function), TIMEOUT_MS);
    });

    it('maps a timeout during the connect/headers phase (before any stream ever opens) to a "timeout" error with no preceding "started"', async () => {
      // This exercises the `catch` block's timeout branch specifically — the body-phase
      // test above exercises the "loop ended without a terminal event" branch — since
      // `pendingThenAbortRejects` never resolves to a Response at all, so
      // `client.responses.create(...)` itself rejects rather than the `for` loop timing out
      // while reading an already-open stream.
      const TIMEOUT_MS = 50;
      const { fakeFetch, calls } = createFakeFetch([pendingThenAbortRejects]);
      const { setTimeoutFn, clearTimeoutFn } = fakeTimerFns();
      const provider = new OpenAIProvider({
        apiKey: 'test-key',
        baseURL: FAKE_BASE_URL,
        fetch: fakeFetch,
        timeoutMs: TIMEOUT_MS,
        setTimeoutFn,
        clearTimeoutFn,
      });

      let settled = false;
      const eventsPromise = collect(provider.streamResponse(SAMPLE_REQUEST));
      void eventsPromise.then(() => {
        settled = true;
      });

      await vi.advanceTimersByTimeAsync(TIMEOUT_MS - 1);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      const events = await eventsPromise;

      // No "started" — the connection never actually opened, so there is nothing yet to
      // call "started". Consumers (Task 11/12) must handle a bare `error` with no preceding
      // `started` event.
      expect(events).toHaveLength(1);
      const [errorEvent] = events;
      expect(errorEvent?.type).toBe('error');
      if (errorEvent?.type === 'error') {
        expect(errorEvent.code).toBe('timeout');
      }
      expect(calls).toHaveLength(1);
    });

    it('resets the inactivity timeout on every received stream item, rather than bounding the whole attempt', async () => {
      // 10 frames spaced 15 virtual ms apart (150ms total) against a 100ms timeoutMs: a
      // whole-attempt timeout would fail this; a correct per-item-reset inactivity timeout
      // completes it, since no single gap between items ever approaches 100ms. Driving this
      // via the fake clock (rather than real 15ms waits) removes the CI-flakiness margin
      // entirely — there is no "tight" margin left to blow under load.
      const expectedContent = Array.from({ length: 9 }, (_, i) => `${i}`).join('');
      const frames: unknown[] = Array.from({ length: 9 }, (_, i) => deltaFrame(`${i}`));
      frames.push(completedFrame({ outputText: expectedContent, outputTokens: 9 }));
      const { fakeFetch, calls } = createFakeFetch([() => sseResponseWithDelays(frames, 15)]);
      const { setTimeoutFn, clearTimeoutFn } = fakeTimerFns();
      const provider = new OpenAIProvider({
        apiKey: 'test-key',
        baseURL: FAKE_BASE_URL,
        fetch: fakeFetch,
        timeoutMs: 100,
        setTimeoutFn,
        clearTimeoutFn,
      });

      const eventsPromise = collect(provider.streamResponse(SAMPLE_REQUEST));
      for (let i = 0; i < 10; i += 1) {
        await vi.advanceTimersByTimeAsync(15);
      }
      const events = await eventsPromise;

      expect(events.at(-1)).toMatchObject({ type: 'completed', content: expectedContent });
      expect(calls).toHaveLength(1);
    });

    it("does not trip the inactivity timeout just because this generator's own consumer is slow to pull the next event", async () => {
      // All frames are already buffered and ready the instant the fake fetch responds —
      // the only delay in this test is how long *we* (the consumer) wait between calling
      // `iterator.next()`, driven by the fake clock instead of a real 150ms wait. If the
      // timer were (incorrectly) re-armed right before `yield` rather than right before
      // `await iterator.next()`, this consumer-side delay alone would trip a 50ms
      // `timeoutMs` and this test would observe a spurious `timeout` error instead of
      // `completed`.
      const { fakeFetch, calls } = createFakeFetch([
        () => sseResponse([deltaFrame('a'), deltaFrame('b'), completedFrame({ outputText: 'ab', outputTokens: 2 })]),
      ]);
      const { setTimeoutFn, clearTimeoutFn } = fakeTimerFns();
      const provider = new OpenAIProvider({
        apiKey: 'test-key',
        baseURL: FAKE_BASE_URL,
        fetch: fakeFetch,
        timeoutMs: 50,
        setTimeoutFn,
        clearTimeoutFn,
      });
      const iterator = provider.streamResponse(SAMPLE_REQUEST)[Symbol.asyncIterator]();

      const events: AIStreamEvent[] = [];
      let result = await iterator.next();
      while (!result.done) {
        events.push(result.value);
        await vi.advanceTimersByTimeAsync(150); // slow consumer, well over timeoutMs — virtual time only
        result = await iterator.next();
      }

      expect(events.at(-1)).toMatchObject({ type: 'completed', content: 'ab' });
      expect(calls).toHaveLength(1);
    });
  });

  it('a caller abort during the connect/headers phase stops quietly with no events at all', async () => {
    const { fakeFetch, calls } = createFakeFetch([pendingThenAbortRejects]);
    const provider = new OpenAIProvider({ apiKey: 'test-key', baseURL: FAKE_BASE_URL, fetch: fakeFetch });
    const controller = new AbortController();
    const iterator = provider.streamResponse(SAMPLE_REQUEST, controller.signal)[Symbol.asyncIterator]();

    const pendingNext = iterator.next();
    // Let the microtask queue advance far enough for the generator to actually reach and
    // invoke the fake fetch (which then hangs, awaiting abort) before we abort — aborting
    // synchronously here would instead hit the earlier `if (signal?.aborted) return;`
    // guard at the very top of `streamResponse`, which is a different (also-tested) case.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toHaveLength(1);

    controller.abort();
    const result = await pendingNext;

    expect(result.done).toBe(true); // no "started" was ever yielded, and no error event either
  });

  it('aborts the underlying request if the consumer stops pulling right after "started" (early return/break, no AbortSignal involved)', async () => {
    // Regression test: `streamResponse`'s per-attempt AbortController must be aborted in a
    // `finally` reached by the consumer's own early exit, not only by an explicit
    // caller-supplied AbortSignal firing — otherwise a client disconnect mid-"started"
    // (e.g. Task 12's SSE route) would leak the open OpenAI connection indefinitely.
    let observedAbort = false;
    const { fakeFetch, calls } = createFakeFetch([
      (init) => hangingSseResponse([], init, () => (observedAbort = true)),
    ]);
    const provider = new OpenAIProvider({ apiKey: 'test-key', baseURL: FAKE_BASE_URL, fetch: fakeFetch });
    const iterator = provider.streamResponse(SAMPLE_REQUEST)[Symbol.asyncIterator]();

    const first = await iterator.next();
    expect(first.value).toEqual({ type: 'started' });
    await iterator.return?.();

    expect(observedAbort).toBe(true);
    expect(calls).toHaveLength(1);
  });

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

    expect(calls).toHaveLength(2);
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
    const { fakeFetch, calls } = createFakeFetch([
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
    expect(calls).toHaveLength(1); // server_error is not transient/retryable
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

  describe('top-level stream-error retry classification (named `event: error` SSE line)', () => {
    // The installed SDK's own generic SSE decoder (`core/streaming.ts`,
    // `Stream.fromSSEResponse`'s 'legacy' branch — the only mode the Responses API's
    // `create()` ever uses, since nothing in `resources/responses/responses.ts` sets
    // `__streamMode`) intercepts a top-level stream error delivered as a *named* SSE
    // `event: error` line (confirmed by reading that source — which wire form(s) a live
    // OpenAI server actually sends was not verified here), and does so *before* the frame's
    // JSON payload ever reaches this module's own translation switch, throwing a bare
    // `OpenAI.APIError` directly (not via `.generate()`, so it is never upgraded to
    // `RateLimitError`) — the two tests below prove `openAiProvider.ts`'s `catch` block
    // classifies that bare `APIError` using its embedded `.code` anyway, instead of always
    // treating it as non-retryable. `namedSseFrame` (unlike the plain `sseFrame` used
    // everywhere else in this file) is what lets these fixtures write that wire form.

    it('retries a named `event: error` SSE frame with a rate-limit code, the same as an HTTP 429, when no delta has been emitted yet', async () => {
      const errorPayload = {
        type: 'error',
        code: 'rate_limit_exceeded',
        message: 'Rate limit exceeded.',
        param: null,
        sequence_number: 1,
      };
      const { fakeFetch, calls } = createFakeFetch([
        () => sseResponse([namedSseFrame('error', errorPayload)]),
        () => sseResponse([deltaFrame('ok'), completedFrame({ outputText: 'ok', outputTokens: 1 })]),
      ]);
      const sleep = vi.fn<(ms: number, signal?: AbortSignal) => Promise<void>>();
      const setTimeoutFn = vi.fn((cb: () => void, ms: number) => setTimeout(cb, ms));
      const clearTimeoutFn = vi.fn((handle: ReturnType<typeof setTimeout> | undefined) => clearTimeout(handle));
      const provider = new OpenAIProvider({
        apiKey: 'test-key',
        baseURL: FAKE_BASE_URL,
        fetch: fakeFetch,
        sleep,
        random: () => 0,
        setTimeoutFn,
        clearTimeoutFn,
      });

      const events = await collect(provider.streamResponse(SAMPLE_REQUEST));

      expect(events.filter((e) => e.type === 'started')).toHaveLength(1);
      expect(events.at(-1)).toMatchObject({ type: 'completed', content: 'ok' });
      expect(calls).toHaveLength(2); // initial attempt (errors) + 1 retry
      expect(sleep).toHaveBeenCalledTimes(1);
      expect(sleep.mock.calls[0]?.[0]).toBe(500);
      // Proves the production code actually goes through the injected timer functions
      // (not a stray direct `setTimeout` call this injection point failed to cover).
      expect(setTimeoutFn).toHaveBeenCalledWith(expect.any(Function), expect.any(Number));
    });

    it('does not retry a named `event: error` SSE frame once a delta has already been yielded, and surfaces the expected error event', async () => {
      const errorPayload = {
        type: 'error',
        code: 'rate_limit_exceeded',
        message: 'Rate limit exceeded mid-stream.',
        param: null,
        sequence_number: 2,
      };
      const { fakeFetch, calls } = createFakeFetch([
        () => sseResponse([deltaFrame('Teil'), namedSseFrame('error', errorPayload)]),
        () => sseResponse([deltaFrame('would-not-be-reached'), completedFrame({ outputText: 'would-not-be-reached' })]),
      ]);
      const sleep = vi.fn<(ms: number, signal?: AbortSignal) => Promise<void>>();
      const provider = new OpenAIProvider({ apiKey: 'test-key', baseURL: FAKE_BASE_URL, fetch: fakeFetch, sleep });

      const events = await collect(provider.streamResponse(SAMPLE_REQUEST));

      expect(events.some(isDelta)).toBe(true);
      expect(events.at(-1)).toEqual({
        type: 'error',
        code: 'rate_limited',
        message: 'Rate limit exceeded mid-stream.',
      });
      expect(calls).toHaveLength(1); // no retry attempted — a delta had already been yielded
      expect(sleep).not.toHaveBeenCalled();
    });

    it('retries an unnamed data frame whose JSON payload has a top-level "error" key, the SDK\'s other bare-APIError interception form', async () => {
      // The same SDK decoder branch also intercepts a frame with NO `event:` line at all,
      // as long as its parsed JSON has a top-level `.error` key (as opposed to the
      // `ResponseErrorEvent` shape used above, which is flat — `code`/`message` directly
      // on the object, no nested `.error`). `sseFrame` (bare `data:`, no `event:` line)
      // is exactly what's needed to exercise this second wire form.
      const { fakeFetch, calls } = createFakeFetch([
        () => sseResponse([{ error: { code: 'rate_limit_exceeded', message: 'Rate limit exceeded.' } }]),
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
    });

    it('maps a bare, unnamed data frame of type "error" with no top-level "error" key to the expected error event (the case \'error\' switch branch — defense-in-depth for a wire form the SDK does not itself intercept)', async () => {
      const { fakeFetch, calls } = createFakeFetch([
        () =>
          sseResponse([
            { type: 'error', code: 'server_error', message: 'Unnamed error frame.', param: null, sequence_number: 1 },
          ]),
      ]);
      const provider = new OpenAIProvider({ apiKey: 'test-key', baseURL: FAKE_BASE_URL, fetch: fakeFetch });

      const events = await collect(provider.streamResponse(SAMPLE_REQUEST));

      expect(events.at(-1)).toEqual({ type: 'error', code: 'provider_error', message: 'Unnamed error frame.' });
      expect(calls).toHaveLength(1);
    });
  });
});
