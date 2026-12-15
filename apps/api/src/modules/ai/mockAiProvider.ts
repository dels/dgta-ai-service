import type { AIProvider, AIRequest, AIStreamEvent } from './aiProvider.js';

/** Echoed word-by-word so streaming is visibly incremental in the UI during local/dev use. */
const DEFAULT_RESPONSE_TEXT =
  'Hallo! Dies ist eine simulierte Antwort des Mock-Assistenten zu Testzwecken.';

const DEFAULT_DELAY_MS = 20;

export interface MockAIProviderOptions {
  /** A canned event script to emit verbatim instead of the default echoed response. */
  script?: AIStreamEvent[];
  /** Artificial per-delta delay in ms, so streaming is visibly incremental. */
  delayMs?: number;
}

/** Resolves after `ms`, or immediately once `signal` aborts — whichever comes first. */
function delay(ms: number, signal?: AbortSignal): Promise<void> {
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

/**
 * Deterministic `AIProvider` used for local development and tests — never calls out to a
 * real AI service. Default behavior echoes a fixed German sentence word-by-word as separate
 * `delta` events with a tiny artificial delay; an injected `script` instead replays a
 * caller-provided canned event sequence verbatim (used by tests that need `error`/`citation`
 * cases from downstream consumers of this provider).
 */
export class MockAIProvider implements AIProvider {
  readonly id = 'mock' as const;
  private readonly script: AIStreamEvent[] | undefined;
  private readonly delayMs: number;

  constructor(options: MockAIProviderOptions = {}) {
    this.script = options.script;
    this.delayMs = options.delayMs ?? DEFAULT_DELAY_MS;
  }

  async *streamResponse(_request: AIRequest, signal?: AbortSignal): AsyncIterable<AIStreamEvent> {
    if (signal?.aborted) {
      return;
    }

    if (this.script) {
      for (const event of this.script) {
        if (signal?.aborted) {
          return;
        }
        yield event;
        await delay(this.delayMs, signal);
        if (signal?.aborted) {
          return;
        }
      }
      return;
    }

    yield { type: 'started' };
    await delay(this.delayMs, signal);
    if (signal?.aborted) {
      return;
    }

    const words = DEFAULT_RESPONSE_TEXT.split(' ');
    let content = '';
    for (const [index, word] of words.entries()) {
      if (signal?.aborted) {
        return;
      }
      const text = index === 0 ? word : ` ${word}`;
      content += text;
      yield { type: 'delta', text };
      await delay(this.delayMs, signal);
      if (signal?.aborted) {
        return;
      }
    }

    yield {
      type: 'completed',
      content,
      usage: {
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: words.length,
      },
    };
  }
}
