import type { StreamingCitation } from '@/hooks/useStreamingMessage.js';
import type { DisplayMessage } from './MessageList.js';

/**
 * One optimistic user turn, added to local state the instant `send()` is
 * called (before any network round trip) and resolved once the stream
 * reaches a terminal status. Keyed by the request's `idempotencyKey` —
 * stable across the turn's whole lifecycle, and (for a non-temporary
 * conversation) the same id `useStreamingMessage`'s `messageId` ends up
 * using once `message.started` arrives, since `messageId` IS the server's
 * `Generation.id`, which is also the persisted assistant `Message.id` (see
 * `streamService.ts`'s module doc comment, decision 1).
 */
export interface PendingTurn {
  key: string;
  user: DisplayMessage;
  assistant?: DisplayMessage;
}

export type StreamOutcome = 'completed' | 'cancelled' | 'error';

/**
 * Resolves the turn identified by `turnKey` once its stream reaches a
 * terminal status. Pure (no React, no I/O) so it can be unit-tested
 * directly — this is the exact logic a real browser session caught a bug
 * in (see Task 13's report): the original version only ever handled
 * `'completed'`, which left a `'cancelled'`/`'error'` turn's optimistic user
 * bubble in state forever with no assistant half ever attached — on a
 * non-temporary conversation this meant `filterUnconfirmedTurns` could
 * never drop it (its `assistant` was permanently `undefined`), so the next
 * completed turn's history refetch would render that same user message a
 * second time, now also present in the server's persisted history.
 *
 * - `'completed'`: always attaches the assistant reply (there's always
 *   content once `message.completed` fires).
 * - `'cancelled'`/`'error'` with `content.length > 0`: attaches whatever
 *   partial text had streamed in before the stop/error — mirrors real
 *   chat UX (a stopped reply still shows what was generated so far) and
 *   mirrors `streamService.ts`'s own persistence (a `CANCELLED` outcome
 *   with partial content IS persisted server-side for a non-temporary
 *   conversation, under the same id used here).
 * - `'cancelled'`/`'error'` with zero content (stopped/failed before any
 *   delta ever arrived — including a pre-flight rejection like a 402/409/
 *   429, which `useStreamingMessage` also surfaces as `'error'`): drops the
 *   whole turn. Nothing was generated and (for a non-temporary
 *   conversation) nothing was persisted either in this case, so an
 *   orphaned "Du: ..." bubble with no reply would be pure UI noise with no
 *   way to ever reconcile against persisted history.
 */
export function resolvePendingTurn(params: {
  turns: PendingTurn[];
  turnKey: string | undefined;
  outcome: StreamOutcome;
  messageId: string | undefined;
  content: string;
  citations: StreamingCitation[];
}): PendingTurn[] {
  const { turns, turnKey, outcome, messageId, content, citations } = params;
  if (turnKey === undefined) {
    return turns;
  }

  if (outcome !== 'completed' && content.length === 0) {
    return turns.filter((turn) => turn.key !== turnKey);
  }

  const assistant: DisplayMessage = {
    id: messageId ?? `local-assistant-${turnKey}`,
    role: 'ASSISTANT',
    content,
    citations,
  };
  return turns.map((turn) => (turn.key === turnKey ? { ...turn, assistant } : turn));
}

/**
 * Drops a turn from the optimistic list the moment the server's refetched,
 * persisted history already contains its assistant message id — the other
 * half of avoiding a duplicate render (see {@link resolvePendingTurn}'s doc
 * comment). Temporary conversations never persist anything server-side
 * (`listMessagesForConversation` always returns an empty list for one), so
 * `fetchedMessages` can never confirm a temporary turn — every turn stays
 * exactly as long as the conversation itself.
 */
export function filterUnconfirmedTurns(
  turns: PendingTurn[],
  fetchedMessages: DisplayMessage[],
  isTemporary: boolean,
): PendingTurn[] {
  if (isTemporary) {
    return turns;
  }
  return turns.filter((turn) => !turn.assistant || !fetchedMessages.some((m) => m.id === turn.assistant!.id));
}
