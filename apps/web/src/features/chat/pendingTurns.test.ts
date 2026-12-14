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
      isTemporary: false,
    });
    expect(result).toEqual([
      { key: 'k1', user: turns[0]!.user, assistant: { id: 'm1', role: 'ASSISTANT', content: 'Hallo zurück', citations: [] } },
    ]);
  });

  it('attaches whatever partial content streamed in before a cancel (non-temporary)', () => {
    const turns = [userTurn('k1', 'Hallo')];
    const result = resolvePendingTurn({
      turns,
      turnKey: 'k1',
      outcome: 'cancelled',
      messageId: 'm1',
      content: 'Teilweise Ant',
      citations: [],
      isTemporary: false,
    });
    expect(result[0]?.assistant).toEqual({ id: 'm1', role: 'ASSISTANT', content: 'Teilweise Ant', citations: [] });
  });

  it('drops the whole turn on a cancel with zero content (stopped before any delta)', () => {
    // This is one of the regressions this test file guards: the original
    // implementation only ever handled the 'completed' case, which left a
    // turn like this with no `assistant` forever — see pendingTurns.ts's
    // doc comment and Task 13's report for the full story.
    const turns = [userTurn('k1', 'Hallo'), userTurn('k2', 'Zweite Frage')];
    const result = resolvePendingTurn({
      turns,
      turnKey: 'k1',
      outcome: 'cancelled',
      messageId: undefined,
      content: '',
      citations: [],
      isTemporary: false,
    });
    expect(result).toEqual([turns[1]]);
  });

  it('drops the whole turn on an error for a NON-temporary conversation, regardless of content', () => {
    // Second regression this file guards (found in a later review round):
    // streamService.ts never persists an assistant Message row for a
    // FAILED/error outcome, under any id — so unlike 'cancelled', there is
    // no id a future history refetch could ever use to confirm this turn.
    // Attaching an assistant locally here (the way 'cancelled' does) would
    // pin the whole turn — including the user half, which a refetch WILL
    // eventually also show from the server (the user message is persisted
    // at claim time, before any error can happen) — forever in
    // pendingTurns, duplicating it. See the composed test below for the
    // full duplicate-detection scenario.
    const turnsZeroContent = [userTurn('k1', 'Hallo')];
    expect(
      resolvePendingTurn({
        turns: turnsZeroContent,
        turnKey: 'k1',
        outcome: 'error',
        messageId: undefined,
        content: '',
        citations: [],
        isTemporary: false,
      }),
    ).toEqual([]);

    const turnsWithContent = [userTurn('k1', 'Hallo')];
    expect(
      resolvePendingTurn({
        turns: turnsWithContent,
        turnKey: 'k1',
        outcome: 'error',
        messageId: 'm1',
        content: 'Teil einer Antwort, dann kam ein Fehler',
        citations: [],
        isTemporary: false,
      }),
    ).toEqual([]);
  });

  it('attaches partial content on an error for a TEMPORARY conversation (nothing server-side to ever collide with)', () => {
    const turns = [userTurn('k1', 'Hallo')];
    const result = resolvePendingTurn({
      turns,
      turnKey: 'k1',
      outcome: 'error',
      messageId: 'm1',
      content: 'Teil einer Antwort, dann',
      citations: [],
      isTemporary: true,
    });
    expect(result[0]?.assistant?.content).toBe('Teil einer Antwort, dann');
  });

  it('drops the whole turn on an error for a temporary conversation with zero content', () => {
    const turns = [userTurn('k1', 'Hallo')];
    const result = resolvePendingTurn({
      turns,
      turnKey: 'k1',
      outcome: 'error',
      messageId: undefined,
      content: '',
      citations: [],
      isTemporary: true,
    });
    expect(result).toEqual([]);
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
      isTemporary: false,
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
      isTemporary: false,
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

describe('resolvePendingTurn + filterUnconfirmedTurns composed (the actual duplicate-detection scenario)', () => {
  it('never renders the user message twice after a mid-stream error on a non-temporary conversation, once the history refetch lands', () => {
    // Reproduces exactly the scenario the second review round described:
    // the server persisted the USER message at claim time (before the
    // provider errored mid-stream), so once ChatLayout's already-triggered
    // history invalidation refetches, `fetchedMessages` contains it — with
    // a real server-generated id the client never knew in advance. If
    // `resolvePendingTurn` had (wrongly) attached a local assistant for
    // this 'error' outcome, the turn would never be dropped by
    // `filterUnconfirmedTurns` (no id in `fetchedMessages` could ever
    // match it), and the user's question would render twice: once from
    // `fetchedMessages`, once from the still-pending optimistic turn.
    let pendingTurns: PendingTurn[] = [userTurn('idem-1', 'Eine Frage, die dann fehlschlägt')];

    pendingTurns = resolvePendingTurn({
      turns: pendingTurns,
      turnKey: 'idem-1',
      outcome: 'error',
      messageId: 'generation-1',
      content: 'Teil einer Antwort, bevor der Fehler', // some deltas had already arrived
      citations: [],
      isTemporary: false,
    });

    // The history query refetches after the invalidation ChatLayout always
    // triggers for a non-temporary conversation — the server has the real,
    // persisted user message (its own id, unknown to the client in advance).
    const fetchedMessages: DisplayMessage[] = [
      { id: 'server-generated-user-id', role: 'USER', content: 'Eine Frage, die dann fehlschlägt' },
    ];

    const unconfirmed = filterUnconfirmedTurns(pendingTurns, fetchedMessages, false);
    const rendered = [...fetchedMessages, ...unconfirmed.flatMap((t) => (t.assistant ? [t.user, t.assistant] : [t.user]))];

    const userBubbleCount = rendered.filter((m) => m.role === 'USER' && m.content === 'Eine Frage, die dann fehlschlägt').length;
    expect(userBubbleCount).toBe(1);
  });
});
