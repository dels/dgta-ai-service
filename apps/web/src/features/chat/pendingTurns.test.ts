import { describe, expect, it } from 'vitest';
import type { DisplayMessage } from './MessageList.js';
import { filterUnconfirmedTurns, resolvePendingTurn, type PendingTurn } from './pendingTurns.js';

function userTurn(key: string, content: string): PendingTurn {
  return { key, user: { id: `local-${key}`, role: 'USER', content } };
}

describe('resolvePendingTurn', () => {
  it('attaches the assistant reply on a completed turn', () => {
    const turns = [userTurn('k1', 'Hallo')];
    const result = resolvePendingTurn({
      turns,
      turnKey: 'k1',
      outcome: 'completed',
      messageId: 'm1',
      content: 'Hallo zurück',
      citations: [],
    });
    expect(result).toEqual([
      { key: 'k1', user: turns[0]!.user, assistant: { id: 'm1', role: 'ASSISTANT', content: 'Hallo zurück', citations: [] } },
    ]);
  });

  it('attaches whatever partial content streamed in before a cancel', () => {
    const turns = [userTurn('k1', 'Hallo')];
    const result = resolvePendingTurn({
      turns,
      turnKey: 'k1',
      outcome: 'cancelled',
      messageId: 'm1',
      content: 'Teilweise Ant',
      citations: [],
    });
    expect(result[0]?.assistant).toEqual({ id: 'm1', role: 'ASSISTANT', content: 'Teilweise Ant', citations: [] });
  });

  it('drops the whole turn on a cancel with zero content (stopped before any delta)', () => {
    // This is the regression this test guards: the original implementation
    // only ever handled the 'completed' case, which left a turn like this
    // with no `assistant` forever — see pendingTurns.ts's doc comment and
    // Task 13's report ("real bugs found during manual browser
    // verification") for the full story.
    const turns = [userTurn('k1', 'Hallo'), userTurn('k2', 'Zweite Frage')];
    const result = resolvePendingTurn({
      turns,
      turnKey: 'k1',
      outcome: 'cancelled',
      messageId: undefined,
      content: '',
      citations: [],
    });
    expect(result).toEqual([turns[1]]);
  });

  it('drops the whole turn on an error with zero content (e.g. a pre-flight 402/409/429 rejection)', () => {
    const turns = [userTurn('k1', 'Hallo')];
    const result = resolvePendingTurn({
      turns,
      turnKey: 'k1',
      outcome: 'error',
      messageId: undefined,
      content: '',
      citations: [],
    });
    expect(result).toEqual([]);
  });

  it('attaches partial content on an error that occurred mid-stream (after some deltas already arrived)', () => {
    const turns = [userTurn('k1', 'Hallo')];
    const result = resolvePendingTurn({
      turns,
      turnKey: 'k1',
      outcome: 'error',
      messageId: 'm1',
      content: 'Teil einer Antwort, dann',
      citations: [],
    });
    expect(result[0]?.assistant?.content).toBe('Teil einer Antwort, dann');
  });

  it('is a no-op when turnKey is undefined (no active turn tracked)', () => {
    const turns = [userTurn('k1', 'Hallo')];
    const result = resolvePendingTurn({
      turns,
      turnKey: undefined,
      outcome: 'completed',
      messageId: 'm1',
      content: 'x',
      citations: [],
    });
    expect(result).toBe(turns);
  });

  it('leaves other turns untouched', () => {
    const turns = [userTurn('k1', 'Erste'), userTurn('k2', 'Zweite')];
    const result = resolvePendingTurn({
      turns,
      turnKey: 'k2',
      outcome: 'completed',
      messageId: 'm2',
      content: 'Antwort zwei',
      citations: [],
    });
    expect(result[0]).toEqual(turns[0]);
    expect(result[1]?.assistant?.content).toBe('Antwort zwei');
  });
});

describe('filterUnconfirmedTurns', () => {
  const confirmedAssistant: DisplayMessage = { id: 'm1', role: 'ASSISTANT', content: 'Antwort' };

  it('drops a turn whose assistant id already appears in fetchedMessages (non-temporary)', () => {
    const turns: PendingTurn[] = [{ ...userTurn('k1', 'Frage'), assistant: confirmedAssistant }];
    const result = filterUnconfirmedTurns(turns, [confirmedAssistant], false);
    expect(result).toEqual([]);
  });

  it('keeps a turn whose assistant id is not yet in fetchedMessages', () => {
    const turns: PendingTurn[] = [{ ...userTurn('k1', 'Frage'), assistant: confirmedAssistant }];
    const result = filterUnconfirmedTurns(turns, [], false);
    expect(result).toEqual(turns);
  });

  it('keeps a turn with no assistant at all (still in flight)', () => {
    const turns: PendingTurn[] = [userTurn('k1', 'Frage')];
    const result = filterUnconfirmedTurns(turns, [], false);
    expect(result).toEqual(turns);
  });

  it('never drops anything for a temporary conversation, even if fetchedMessages happens to match', () => {
    // listMessagesForConversation always returns [] for a temporary
    // conversation server-side, but this function must not rely on that —
    // it takes isTemporary explicitly so it stays correct even if that
    // ever changed.
    const turns: PendingTurn[] = [{ ...userTurn('k1', 'Frage'), assistant: confirmedAssistant }];
    const result = filterUnconfirmedTurns(turns, [confirmedAssistant], true);
    expect(result).toEqual(turns);
  });
});
