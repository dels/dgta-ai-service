import OpenAI from 'openai';
import type { ResponseCreateParamsStreaming, ResponseUsage } from 'openai/resources/responses/responses';
import type { AIProvider, AIRequest, AIStreamEvent } from './aiProvider.js';

/**
 * Exponential backoff base delays (ms) for the limited pre-visible-response retry policy
 * (spec: "Verwende begrenzte Retries ... ausschließlich vor Beginn einer sichtbaren
 * Antwort" — retry only before any `delta` has been yielded; once one has, surface the
 * error instead of retrying). Actual delay = base + up to 20% jitter.
 */
const RETRY_BASE_DELAYS_MS = [500, 1500];
const JITTER_RATIO = 0.2;

/** Default inactivity timeout: aborts and maps to a `timeout` error if no new data at all
 * (not even a single SSE frame, including the initial connect/headers phase) arrives
 * within this window. The timer is reset every time a new stream item is received (see
 * `streamResponse`'s manual iterator loop below) — a long legitimate answer that keeps
 * producing output steadily never trips this, and a slow *consumer* (e.g. Task 12's SSE
 * route applying backpressure) can't spuriously trip it either, since the timer only runs
 * while actually awaiting the next item from OpenAI, not while this generator is
 * suspended at a `yield` waiting for its own caller. Task 11 may want to make this
 * per-assistant-configurable. */
const DEFAULT_TIMEOUT_MS = 30_000;

/** Sentinel distinguishing "we aborted because our own timeout fired" from "the caller's
 * AbortSignal fired" when both ultimately abort the same per-attempt AbortController. */
const TIMEOUT_REASON = Symbol('openai-provider-timeout');

/** Internal-only: lets a terminal *stream-level* failure flow through the exact same
 * retry-eligibility decision in the `catch` block below, instead of duplicating that
 * decision at each call site. Three distinct situations get normalized into this one
 * type before classification:
 *  1. A `response.failed` stream item.
 *  2. An unnamed top-level `error` *data* item (`case 'error'` below) — a defense-in-depth
 *     branch: see its own comment for why real OpenAI servers very likely never take this
 *     path (the installed SDK intercepts both of its real wire forms earlier — see (3)).
 *  3. A bare `OpenAI.APIError` that the installed SDK's own generic SSE decoder throws
 *     directly (not via `APIError.generate()`) for a named `event: error` SSE line, or for
 *     an unnamed data frame whose JSON payload has a top-level `.error` key — see the
 *     `catch` block below for where this is recognized and normalized. */
class OpenAIStreamFailureError extends Error {
  constructor(
    readonly code: 'rate_limited' | 'provider_error',
    message: string,
  ) {
    super(message);
  }
}

/** Maps an OpenAI error `code` string to this module's narrower retry-eligibility
 * classification. Shared by every path that can surface a terminal OpenAI error code, so
 * the `'rate_limit_exceeded'` check lives in exactly one place instead of being
 * duplicated at each call site (`response.failed`, the `case 'error'` data item, and a
 * bare `OpenAI.APIError` recognized in the `catch` block below). */
function classifyErrorCode(code: string | null | undefined): 'rate_limited' | 'provider_error' {
  return code === 'rate_limit_exceeded' ? 'rate_limited' : 'provider_error';
}

export interface OpenAIProviderOptions {
  apiKey: string;
  /** Override only used by tests / non-standard deployments (e.g. Azure-fronted gateway). */
  baseURL?: string;
  /** Injection point for a stubbed HTTP layer in tests — see openAiProvider.test.ts. Never
   * omit this in a test; omitting it falls back to the real global `fetch`. */
  fetch?: typeof fetch;
  /** Inactivity timeout in ms, reset on every received stream item (see DEFAULT_TIMEOUT_MS
   * doc above). */
  timeoutMs?: number;
  /** Injectable delay function for retry backoff — real `setTimeout` by default. Tests can
   * inject a fast/fake one to avoid slowing the suite down with real waits. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Injectable jitter source (expected range [0, 1)) — tests inject `() => 0` for
   * deterministic backoff assertions. */
  random?: () => number;
  /** Injectable timer-start function for the inactivity timeout — real global
   * `setTimeout` by default (looked up at call time inside `defaultSetTimeoutFn`, not
   * captured at construction, so a test's `vi.useFakeTimers()` takes effect regardless of
   * call order relative to this constructor). Tests inject a spy wrapping the faked
   * global so real-wall-clock waits are eliminated, mirroring how `sleep`/`random` are
   * already injectable for retry backoff. */
  setTimeoutFn?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  /** Injectable timer-cancel function paired with `setTimeoutFn` above. */
  clearTimeoutFn?: (handle: ReturnType<typeof setTimeout> | undefined) => void;
}

function defaultSetTimeoutFn(callback: () => void, ms: number): ReturnType<typeof setTimeout> {
  return setTimeout(callback, ms);
}

function defaultClearTimeoutFn(handle: ReturnType<typeof setTimeout> | undefined): void {
  clearTimeout(handle);
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      resolve();
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function buildRequestBody(request: AIRequest): ResponseCreateParamsStreaming {
  const input = request.messages.map((message) => ({ role: message.role, content: message.content }));
  const tools = request.knowledgeVectorStoreId
    ? [{ type: 'file_search' as const, vector_store_ids: [request.knowledgeVectorStoreId] }]
    : undefined;

  // SAFETY: `modelParameters` is an intentionally-open, caller-controlled bag of
  // provider-specific knobs (temperature, top_p, ...) whose shape this module doesn't
  // validate — that's the AssistantVersion admin UI's job (Plan 2). Every field that
  // matters for correctness/safety (`model`, `input`, `instructions`,
  // `max_output_tokens`, `stream`, `store`) is re-asserted *after* the spread below, so a
  // caller-supplied value can never silently override one of those.
  const base = {
    ...request.modelParameters,
    model: request.model,
    instructions: request.systemPrompt,
    input,
    max_output_tokens: request.maxOutputTokens,
    ...(tools ? { tools } : {}),
    stream: true as const,
    // `store: false` only means this response isn't retrievable later via
    // GET /responses/{id} — it is NOT a privacy guarantee by itself (provider-side
    // retention / zero-data-retention enrollment is a separate, org-level setting; see
    // the Global Constraints note in the plan). Always set explicitly and placed last so
    // nothing above (including a caller's `modelParameters`) can override it.
    store: false as const,
  };
  return base;
}

function mapUsage(
  usage: ResponseUsage | undefined,
): { inputTokens: number; cachedInputTokens: number; outputTokens: number } | undefined {
  if (!usage) {
    // The Responses API is documented to always include `usage` on a terminal
    // `response.completed`/`response.incomplete` event, but the type marks it optional — this
    // branch is the known, documented-as-possible edge case where a real response completes with
    // no usage data. Returning `undefined` (NOT an all-zero object) is deliberate: a numeric `0`
    // would be indistinguishable from "the provider reported zero usage" to
    // `budgetService.ts`'s `settleGeneration` (`hasKnownUsage`), which only engages its
    // conservative full-reservation charge on `undefined` — see this module's caller
    // (streamService.ts) for where that charge actually gets applied, and the `AIStreamEvent`
    // doc comment (aiProvider.ts) for the full reasoning. Fixed as part of Fix 2 of the final
    // whole-branch review (docs/decisions.md); this branch firing in production is still rare
    // and worth investigating (streamService.ts logs a warning when it does), never silently
    // trusted.
    return undefined;
  }
  return {
    inputTokens: usage.input_tokens,
    cachedInputTokens: usage.input_tokens_details.cached_tokens,
    outputTokens: usage.output_tokens,
  };
}

/** Maps a Responses API `file_search`/web-search annotation to this module's citation
 * shape. `snippet` is never populated here — getting it requires requesting
 * `include: ['file_search_call.results']` separately, which is Plan 2's (RAG wiring)
 * concern, not this task's. Annotation kinds this app doesn't have a UI for yet
 * (container-file citations, file-path references) are skipped (return undefined) rather
 * than guessed at. */
function mapCitation(
  annotation: { type: string; filename?: string; title?: string; url?: string } | null | undefined,
): { title: string; url?: string; snippet?: string } | undefined {
  if (!annotation) return undefined;
  if (annotation.type === 'file_citation' && annotation.filename) {
    return { title: annotation.filename };
  }
  if (annotation.type === 'url_citation' && annotation.title && annotation.url) {
    return { title: annotation.title, url: annotation.url };
  }
  return undefined;
}

/**
 * Wraps the `openai` SDK's Responses API streaming to translate OpenAI's real stream
 * event types (`response.output_text.delta`, `response.completed`, etc. — confirmed
 * against the installed `openai@7.74.0` SDK's own shipped type declarations, not assumed
 * from documentation) into this module's `AIStreamEvent` union.
 */
export class OpenAIProvider implements AIProvider {
  readonly id = 'openai' as const;
  private readonly client: OpenAI;
  private readonly timeoutMs: number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly random: () => number;
  private readonly setTimeoutFn: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimeoutFn: (handle: ReturnType<typeof setTimeout> | undefined) => void;

  constructor(options: OpenAIProviderOptions) {
    this.client = new OpenAI({
      apiKey: options.apiKey,
      baseURL: options.baseURL,
      fetch: options.fetch,
      // This provider implements its own narrowly-scoped retry policy (pre-visible-
      // response only, see RETRY_BASE_DELAYS_MS) — disable the SDK's own generic retries
      // so the two policies can't stack or race each other.
      maxRetries: 0,
    });
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.sleep = options.sleep ?? defaultSleep;
    this.random = options.random ?? Math.random;
    this.setTimeoutFn = options.setTimeoutFn ?? defaultSetTimeoutFn;
    this.clearTimeoutFn = options.clearTimeoutFn ?? defaultClearTimeoutFn;
  }

  async *streamResponse(request: AIRequest, signal?: AbortSignal): AsyncIterable<AIStreamEvent> {
    if (signal?.aborted) {
      return;
    }

    const body = buildRequestBody(request);
    let startedEmitted = false;
    let deltaEmitted = false;
    let content = '';
    let attempt = 0;

    while (true) {
      const requestController = new AbortController();
      const onCallerAbort = () => requestController.abort(signal?.reason);
      signal?.addEventListener('abort', onCallerAbort, { once: true });
      // Armed/disarmed below around every point this attempt is waiting on OpenAI (the
      // initial connect, and then each individual stream item) — see DEFAULT_TIMEOUT_MS's
      // doc comment for why it's reset per-item rather than bounding the whole attempt.
      let timer: ReturnType<typeof setTimeout> | undefined = this.setTimeoutFn(
        () => requestController.abort(TIMEOUT_REASON),
        this.timeoutMs,
      );

      try {
        const stream = await this.client.responses.create(body, { signal: requestController.signal });
        this.clearTimeoutFn(timer);
        timer = undefined;

        if (!startedEmitted) {
          yield { type: 'started' };
          startedEmitted = true;
        }

        const iterator = stream[Symbol.asyncIterator]();
        for (;;) {
          timer = this.setTimeoutFn(() => requestController.abort(TIMEOUT_REASON), this.timeoutMs);
          const result = await iterator.next();
          this.clearTimeoutFn(timer);
          timer = undefined;
          if (result.done) {
            break;
          }
          const event = result.value;

          switch (event.type) {
            case 'response.output_text.delta': {
              deltaEmitted = true;
              content += event.delta;
              yield { type: 'delta', text: event.delta };
              break;
            }
            case 'response.output_text.annotation.added': {
              const citation = mapCitation(event.annotation);
              if (citation) {
                yield { type: 'citation', citation };
              }
              break;
            }
            case 'response.completed':
            case 'response.incomplete': {
              const usage = mapUsage(event.response.usage);
              yield {
                type: 'completed',
                content,
                ...(usage ? { usage } : {}),
                providerRequestId: event.response.id,
              };
              return;
            }
            case 'response.failed': {
              throw new OpenAIStreamFailureError(
                classifyErrorCode(event.response.error?.code),
                event.response.error?.message ?? 'The OpenAI response failed.',
              );
            }
            case 'error': {
              // Defense-in-depth only: confirmed (by reading the installed SDK's own
              // `core/streaming.ts`, `Stream.fromSSEResponse`'s 'legacy' branch — the only
              // mode the Responses API's `create()` ever uses, since nothing in
              // `resources/responses/responses.ts` sets `__streamMode`) that a *named*
              // `event: error` SSE line, or an unnamed data frame whose JSON payload has a
              // top-level `.error` key, are both intercepted by the SDK itself and thrown
              // as a bare `OpenAI.APIError` (handled in the `catch` block below) **before**
              // the parsed JSON ever reaches this switch as a `{ type: 'error', ... }` data
              // item. This branch is only reachable for an unnamed data frame that is
              // neither of those two wire forms (e.g. `data: {"type":"error",...}` with no
              // `.error` key and no `event:` line) — a shape the shipped types allow for, but
              // which wire form(s) a live OpenAI server actually emits was not verified here
              // (only the SDK's handling of each form was read/tested) — kept as
              // defense-in-depth either way.
              throw new OpenAIStreamFailureError(classifyErrorCode(event.code), event.message);
            }
            default:
              break;
          }
        }

        // The stream ended without any of the terminal cases above handling it (`return`ing).
        if (requestController.signal.aborted) {
          if (requestController.signal.reason === TIMEOUT_REASON) {
            yield { type: 'error', code: 'timeout', message: `OpenAI request timed out after ${this.timeoutMs}ms` };
          }
          // Otherwise: the caller's own AbortSignal fired — stop quietly, same contract as
          // MockAIProvider.
          return;
        }
        yield {
          type: 'error',
          code: 'provider_error',
          message: 'OpenAI stream ended unexpectedly without a completion event.',
        };
        return;
      } catch (rawErr) {
        if (requestController.signal.aborted) {
          if (requestController.signal.reason === TIMEOUT_REASON) {
            yield { type: 'error', code: 'timeout', message: `OpenAI request timed out after ${this.timeoutMs}ms` };
          }
          // Otherwise: the caller's own AbortSignal fired (possibly mid-connect, before
          // `started` was ever yielded) — stop quietly, no error event.
          return;
        }

        // The installed SDK's own generic SSE decoder (`core/streaming.ts`,
        // `Stream.fromSSEResponse`'s 'legacy' branch) intercepts a named `event: error` SSE
        // line, or an unnamed data frame whose JSON payload has a top-level `.error` key,
        // and throws `new APIError(undefined, <embedded payload>, undefined, response.headers)`
        // directly — NOT via `APIError.generate()` — before our own translation switch
        // above ever sees it. Because it bypasses `.generate()`, it is never upgraded to
        // `OpenAI.RateLimitError` even when the embedded code is `'rate_limit_exceeded'`, so
        // without this normalization it would always be misclassified as non-retryable. Its
        // constructor already copies the embedded payload's `code` onto `err.code` (and
        // `status` stays `undefined`, since this direct construction never passes a real
        // HTTP status) — that lets us recognize exactly this case and tell it apart from a
        // real HTTP-level `APIError` (`.generate()` always gives those a defined numeric
        // `status`) or a real `OpenAI.APIConnectionError` (status also `undefined`, but a
        // distinct subclass, excluded below and handled by its own `isTransient` check).
        const err =
          rawErr instanceof OpenAI.APIError &&
          rawErr.status === undefined &&
          !(rawErr instanceof OpenAI.APIConnectionError)
            ? new OpenAIStreamFailureError(classifyErrorCode(rawErr.code), rawErr.message)
            : rawErr;

        const isRateLimited =
          err instanceof OpenAI.RateLimitError || (err instanceof OpenAIStreamFailureError && err.code === 'rate_limited');
        const isTransient =
          isRateLimited || err instanceof OpenAI.APIConnectionError || err instanceof OpenAI.InternalServerError;

        if (isTransient && !deltaEmitted) {
          const baseDelay = RETRY_BASE_DELAYS_MS[attempt];
          if (baseDelay !== undefined) {
            attempt += 1;
            const jitterMs = baseDelay * JITTER_RATIO * this.random();
            await this.sleep(baseDelay + jitterMs, signal);
            if (signal?.aborted) {
              return;
            }
            continue;
          }
        }

        yield {
          type: 'error',
          code: err instanceof OpenAIStreamFailureError ? err.code : isRateLimited ? 'rate_limited' : 'provider_error',
          message: err instanceof Error ? err.message : 'Unknown OpenAI provider error.',
        };
        return;
      } finally {
        this.clearTimeoutFn(timer);
        // Guards against a resource leak when the *consumer* of this generator stops
        // pulling early (e.g. `break`s out of a `for await` over `streamResponse(...)`, or
        // calls the returned async iterator's `.return()`) while we're suspended at a
        // `yield` with the underlying OpenAI request still open — most importantly right
        // after `yield { type: 'started' }`, before the manual iterator loop above has even
        // started, where nothing else in this method would otherwise abort the request.
        // A no-op if the request has already reached a terminal state.
        requestController.abort();
        signal?.removeEventListener('abort', onCallerAbort);
      }
    }
  }
}
