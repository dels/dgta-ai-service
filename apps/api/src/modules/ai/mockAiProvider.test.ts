import { describe, expect, it } from 'vitest';
import type { AIStreamEvent } from './aiProvider.js';
import { MockAIProvider } from './mockAiProvider.js';

function isDelta(event: AIStreamEvent): event is Extract<AIStreamEvent, { type: 'delta' }> {
  return event.type === 'delta';
}

function isCompleted(event: AIStreamEvent): event is Extract<AIStreamEvent, { type: 'completed' }> {
  return event.type === 'completed';
}

describe('MockAIProvider', () => {
  it('emits started, then one or more delta events, then completed with the full concatenated content', async () => {
    const provider = new MockAIProvider();
    const events: AIStreamEvent[] = [];
    for await (const event of provider.streamResponse({
      systemPrompt: 'x',
      messages: [{ role: 'user', content: 'hi' }],
      model: 'mock-default',
      modelParameters: {},
      maxOutputTokens: 100,
    })) {
      events.push(event);
    }
    expect(events[0]).toEqual({ type: 'started' });
    expect(events.at(-1)?.type).toBe('completed');
    const deltas = events.filter(isDelta).map((e) => e.text).join('');
    const completed = events.at(-1);
    expect(completed && isCompleted(completed) && completed.content).toBe(deltas);
  });

  it('stops emitting further events once the AbortSignal fires', async () => {
    const provider = new MockAIProvider();
    const controller = new AbortController();
    const events: AIStreamEvent[] = [];
    const iterator = provider
      .streamResponse(
        {
          systemPrompt: 'x',
          messages: [{ role: 'user', content: 'hi' }],
          model: 'mock-default',
          modelParameters: {},
          maxOutputTokens: 100,
        },
        controller.signal,
      )
      [Symbol.asyncIterator]();
    events.push((await iterator.next()).value as AIStreamEvent); // 'started'
    controller.abort();
    const next = await iterator.next();
    expect(next.done).toBe(true); // the generator returns rather than yielding further deltas/completed
  });

  it('reacts promptly to an abort that fires mid-delay, not just between yields', async () => {
    // Regression guard for "check signal?.aborted between yields only" — a naive
    // implementation would still be waiting out its artificial per-delta delay when the
    // signal fires, and only notice on the *next* loop iteration. This test starts a
    // `next()` call with a long configured delay, aborts while that call is still
    // pending, and requires it to resolve immediately rather than after the full delay.
    const provider = new MockAIProvider({ delayMs: 60_000 });
    const controller = new AbortController();
    const iterator = provider
      .streamResponse(
        {
          systemPrompt: 'x',
          messages: [{ role: 'user', content: 'hi' }],
          model: 'mock-default',
          modelParameters: {},
          maxOutputTokens: 100,
        },
        controller.signal,
      )
      [Symbol.asyncIterator]();
    await iterator.next(); // 'started'
    const pendingNext = iterator.next(); // starts the artificial delay before the first delta
    controller.abort();
    const result = await pendingNext;
    expect(result.done).toBe(true);
  }, 2_000);

  it('supports an injected canned event script for testing error handling downstream', async () => {
    const provider = new MockAIProvider({
      script: [{ type: 'started' }, { type: 'error', code: 'rate_limited', message: 'slow down' }],
    });
    const events: AIStreamEvent[] = [];
    for await (const event of provider.streamResponse({
      systemPrompt: 'x',
      messages: [],
      model: 'mock-default',
      modelParameters: {},
      maxOutputTokens: 100,
    })) {
      events.push(event);
    }
    expect(events.at(-1)).toEqual({ type: 'error', code: 'rate_limited', message: 'slow down' });
  });

  it('an already-aborted signal yields no events at all', async () => {
    const provider = new MockAIProvider();
    const controller = new AbortController();
    controller.abort();
    const events: AIStreamEvent[] = [];
    for await (const event of provider.streamResponse(
      {
        systemPrompt: 'x',
        messages: [{ role: 'user', content: 'hi' }],
        model: 'mock-default',
        modelParameters: {},
        maxOutputTokens: 100,
      },
      controller.signal,
    )) {
      events.push(event);
    }
    expect(events).toEqual([]);
  });
});
