import type { SendMessage } from '@dgta/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { StrictMode, useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActiveConversation } from './ChatLayout.js';

/**
 * Regression test for a real bug `apps/web/e2e/chat.spec.ts` found across
 * its first several runs against the real `vite dev` server (Task 14):
 * sending the first message of a brand-new conversation. React's StrictMode
 * (enabled in main.tsx, development-only) double-invokes
 * ActiveConversation's "send pendingFirstMessage once" effect — mount,
 * synthetic cleanup, mount again — and this produced two DIFFERENT failures
 * across attempted fixes, not just one:
 *
 * 1. No guard at all: `handleSend` ran twice — two identical user bubbles,
 *    `activeTurnKeyRef` left pointing at only the second call's key.
 * 2. A bare `useRef` guard (the standard fix for most "once despite
 *    StrictMode" effects): `handleSend` ran exactly once, BUT
 *    `useStreamingMessage`'s own abort-on-unmount cleanup — which fires
 *    for the synthetic cleanup too, since React can't tell it apart from a
 *    real unmount — aborted that one call's in-flight request before it
 *    could do anything, and the ref then prevented any retry. The message
 *    silently never sent at all.
 *
 * A test that only counts `send` calls would have called version 2 passing
 * (it IS exactly once) while still missing the real defect. This test
 * therefore also models `useStreamingMessage`'s real abort-on-unmount
 * effect in the mock (see the `send`/cleanup wiring below) and asserts
 * that the one call that happens was never subjected to that abort —
 * which is what the actual fix (deferring the send past the current tick
 * via a 0ms `setTimeout`, cleared by this effect's own cleanup) achieves:
 * by the time `handleSend` really runs, React's StrictMode dance has fully
 * settled and there is no synthetic cleanup left to race against.
 */
const { sharedState } = vi.hoisted(() => ({
  sharedState: { inFlight: false, abortedSends: 0 },
}));

const sendMock = vi.fn<(params: SendMessage) => void>(() => {
  sharedState.inFlight = true;
});

vi.mock('@/hooks/useStreamingMessage.js', () => ({
  useStreamingMessage: vi.fn(() => {
    // Mirrors useStreamingMessage.ts's own "abort any in-flight stream on
    // unmount" effect — this is the piece of real behavior that makes a
    // bare ref guard insufficient (see the doc comment above): whatever
    // this cleanup fires against (a real unmount OR StrictMode's synthetic
    // one) silently kills whatever send was in flight at that moment.
    useEffect(() => {
      return () => {
        if (sharedState.inFlight) {
          sharedState.abortedSends += 1;
        }
      };
    }, []);

    return {
      status: 'idle',
      content: '',
      citations: [],
      messageId: undefined,
      errorTitle: undefined,
      errorDetail: undefined,
      send: sendMock,
      cancel: vi.fn(),
    };
  }),
}));

vi.mock('@/hooks/useConversations.js', () => ({
  useConversationMessages: vi.fn(() => ({ data: { items: [] }, isLoading: false })),
}));

function renderInStrictMode() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <ActiveConversation conversationId="conv-1" isTemporary={false} pendingFirstMessage="Hallo, wer bist du?" />
      </QueryClientProvider>
    </StrictMode>,
  );
}

describe('ActiveConversation — pendingFirstMessage send-once guard under StrictMode', () => {
  beforeEach(() => {
    sendMock.mockClear();
    sharedState.inFlight = false;
    sharedState.abortedSends = 0;
    // The fix defers the actual send past the current tick (a 0ms
    // `setTimeout`, cleared by the synthetic StrictMode mount's cleanup) —
    // fake timers let this test deterministically advance past that
    // without a real wait.
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends the first message exactly once, and that send is never the one StrictMode\'s synthetic cleanup aborts', () => {
    renderInStrictMode();
    vi.runAllTimers();

    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sharedState.abortedSends).toBe(0);

    // Not `expect.objectContaining`/`expect.any` here — both type as `any`
    // under this project's typed-linting config, tripping
    // `@typescript-eslint/no-unsafe-assignment`. A plain destructure keeps
    // the assertion just as precise without an unsafe `any`.
    const [params] = sendMock.mock.calls[0] ?? [];
    expect(params?.content).toBe('Hallo, wer bist du?');
    expect(typeof params?.idempotencyKey).toBe('string');
  });
});
