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
 * directly. Two real bugs were found this way in two successive review
 * rounds (see Task 13's report) — both are why this function's rules look
 * asymmetric rather than a single uniform case:
 *
 * 1. The original version only ever handled `'completed'`, leaving a
 *    `'cancelled'`/`'error'` turn's optimistic user bubble in state forever
 *    with no assistant half ever attached, so `filterUnconfirmedTurns`
 *    could never drop it — the next completed turn's history refetch would
 *    then render that same user message a second time.
 * 2. Fixing #1 by attaching partial content on ANY `'error'` (mirroring
 *    `'cancelled'`) reintroduced the same duplicate for a *non-temporary*
 *    conversation specifically: `streamService.ts` persists the USER
 *    `Message` row at claim time, BEFORE streaming (or any error) can
 *    happen, but a `FAILED` outcome deliberately persists NO assistant row
 *    at all ("neither COMPLETED nor CANCELLED honestly describes a
 *    provider failure" — see that module's own decision 3). An
 *    `'error'`-outcome turn's locally-attached assistant id can therefore
 *    never be confirmed by any future refetch, pinning the whole turn
 *    (including the user half, which — unlike the assistant id — a
 *    refetch WILL eventually also show from the server, duplicated)
 *    forever in `pendingTurns`.
 *
 * Current rules:
 * - `'completed'`: always attaches the assistant reply.
 * - `'cancelled'`: always attaches whatever partial text had streamed in
 *   (including empty) — `streamService.ts` persists a `CANCELLED` assistant
 *   row, under this same id, regardless of content length, for a
 *   non-temporary conversation, so this id-based confirmation always
 *   eventually resolves correctly via `filterUnconfirmedTurns`.
 * - `'error'` on a non-temporary conversation: ALWAYS drops the whole turn,
 *   regardless of content — there is no id a refetch could ever confirm,
 *   so this is the only way to avoid pinning it forever; the already-
 *   triggered history invalidation shows whatever the server actually
 *   persisted (the user message, if a generation was ever claimed; nothing
 *   at all for a pre-flight rejection) once it lands. This does mean a
 *   provider error loses the already-streamed-in partial text from the
 *   optimistic view — an accepted trade-off for correctness; the member
 *   still sees the error toast.
 * - `'error'` on a TEMPORARY conversation: attaches partial content if any
 *   (dropping only when it's empty) — a temporary conversation never
 *   persists anything server-side at all, so there is no refetch to ever
 *   collide with; this is purely local state for as long as the
 *   conversation itself lives, same as a `'cancelled'` turn.
 */
export function resolvePendingTurn(params: {
  turns: PendingTurn[];
  turnKey: string | undefined;
  outcome: StreamOutcome;
  messageId: string | undefined;
  content: string;
  citations: StreamingCitation[];
  isTemporary: boolean;
}): PendingTurn[] {
  const { turns, turnKey, outcome, messageId, content, citations, isTemporary } = params;
  if (turnKey === undefined) {
    return turns;
  }

  if (outcome === 'error' && !isTemporary) {
    return turns.filter((turn) => turn.key !== turnKey);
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
