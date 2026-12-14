import type { Conversation, Message, Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import type { Clock } from '../../lib/clock.js';
import { ProblemDetailsError } from '../../lib/errors.js';
import { getPublishedAssistantBySlug } from '../assistants/service.js';

const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 100;

/** Thrown by {@link decodeCursor} for any cursor that doesn't decode to a well-formed `(createdAt, id)` pair. Routes map this to 400, never 500. */
export class InvalidCursorError extends Error {}

/**
 * Resolves `assistantSlug` to its currently published `Assistant`/
 * `AssistantVersion` (via Task 8's `getPublishedAssistantBySlug`) and pins
 * the new conversation to that exact version — a later re-publish of the
 * same assistant must never retroactively change which system
 * prompt/model an existing conversation is attached to. 404s (via
 * `ProblemDetailsError`) if the slug doesn't exist or has no published
 * version, same non-enumeration collapse as Task 8's own 404.
 *
 * `clock.now()` is used for `createdAt`/`updatedAt` explicitly, rather than
 * relying on the schema's DB-side `@default(now())`/`@updatedAt`, following
 * the same pattern as `SessionService`/`MagicLinkStrategy` (Task 6) — keeps
 * this service's output fully deterministic under a `ManualClock` in tests,
 * which pagination's cursor tie-break test and the soft-delete timestamp
 * assertion both depend on.
 */
export async function createConversation(
  prisma: PrismaClient,
  clock: Clock,
  params: { userId: string; assistantSlug: string; isTemporary: boolean },
): Promise<Conversation> {
  const published = await getPublishedAssistantBySlug(prisma, params.assistantSlug);
  if (!published) {
    throw new ProblemDetailsError({
      status: 404,
      title: 'Not Found',
      detail: 'No published assistant with this slug exists.',
    });
  }

  const now = clock.now();
  return prisma.conversation.create({
    data: {
      userId: params.userId,
      assistantId: published.assistant.id,
      assistantVersionId: published.version.id,
      isTemporary: params.isTemporary,
      createdAt: now,
      updatedAt: now,
    },
  });
}

/**
 * The single IDOR choke point for this module: returns `null` — never
 * throws — both when `conversationId` doesn't exist at all AND when it
 * exists but belongs to a different `userId`, so a caller (the HTTP layer)
 * cannot distinguish "doesn't exist" from "exists but isn't yours" and is
 * structurally prevented from rendering a 403 that would leak the
 * difference. Every route that reads/mutates a single conversation by id
 * MUST call this first and 404 immediately on `null`, before any other
 * logic (including request-body validation) — see routes.ts.
 *
 * Also returns `null` for a soft-deleted (`status: 'DELETED'`) conversation:
 * once deleted, a conversation reads as "not found" through this API, the
 * same as a conversation that never existed — there is no owner-visible
 * "trash" view in this plan. The row itself is never removed (see
 * `softDeleteConversation`).
 */
export async function getConversationForUser(
  prisma: PrismaClient,
  userId: string,
  conversationId: string,
): Promise<Conversation | null> {
  return prisma.conversation.findFirst({
    where: { id: conversationId, userId, status: 'ACTIVE' },
  });
}

/**
 * Renames a conversation's title. Scoped to `(id, userId, status: 'ACTIVE')`
 * in the `UPDATE` itself — defense in depth behind the route's own
 * `getConversationForUser` pre-check, so a TOCTOU race (the conversation
 * gets deleted by a concurrent request between the check and this write)
 * can never silently rename a conversation that no longer qualifies.
 * Returns `null` (never throws) if the scoped update affected zero rows,
 * mirroring `getConversationForUser`'s non-enumeration contract.
 *
 * Note: unlike `createConversation`/`softDeleteConversation`, this function
 * does not take a `Clock` and so leaves `updatedAt` to the schema's
 * `@updatedAt` (real system clock). Threading a `Clock` through here would
 * change this exported function's signature for every future caller, which
 * is out of scope for the minor clock-discipline cleanup this was bundled
 * with (see the Task 9 fix-pass report for the full reasoning).
 */
export async function renameConversation(
  prisma: PrismaClient,
  userId: string,
  conversationId: string,
  title: string,
): Promise<Conversation | null> {
  const result = await prisma.conversation.updateMany({
    where: { id: conversationId, userId, status: 'ACTIVE' },
    data: { title },
  });
  if (result.count !== 1) {
    return null;
  }
  return prisma.conversation.findUnique({ where: { id: conversationId } });
}

/**
 * Soft-deletes a conversation (`status: 'DELETED'`, `deletedAt: clock.now()`)
 * — never a hard delete here; hard-delete/purge is a future retention job's
 * job (Plan 3). Same scoped-`updateMany` defense-in-depth pattern as
 * {@link renameConversation}.
 */
export async function softDeleteConversation(
  prisma: PrismaClient,
  clock: Clock,
  userId: string,
  conversationId: string,
): Promise<Conversation | null> {
  const now = clock.now();
  const result = await prisma.conversation.updateMany({
    where: { id: conversationId, userId, status: 'ACTIVE' },
    data: { status: 'DELETED', deletedAt: now, updatedAt: now },
  });
  if (result.count !== 1) {
    return null;
  }
  return prisma.conversation.findUnique({ where: { id: conversationId } });
}

export interface ListConversationsResult {
  items: Conversation[];
  nextCursor: string | null;
}

/**
 * Encodes a `(createdAt, id)` keyset-pagination cursor as base64url of
 * `${createdAt.toISOString()}_${id}` — a `Conversation` id is a UUID (no
 * underscore), and an ISO timestamp from `toISOString()` never contains one
 * either, so splitting on the *last* underscore in {@link decodeCursor} is
 * unambiguous.
 */
function encodeCursor(row: Pick<Conversation, 'createdAt' | 'id'>): string {
  const raw = `${row.createdAt.toISOString()}_${row.id}`;
  return Buffer.from(raw, 'utf8').toString('base64url');
}

/**
 * Decodes and validates a cursor produced by {@link encodeCursor}. Node's
 * base64url decoder is lenient (it never throws on malformed input, it just
 * produces garbage bytes), so every part is re-validated explicitly:
 * - the timestamp half must round-trip exactly through `toISOString()`
 *   (rejects a non-ISO or nonsensical date silently parsed by `new Date()`)
 * - the id half must be a well-formed UUID
 *
 * Throws {@link InvalidCursorError} for any malformed cursor — the route
 * layer maps this to 400, never a 500 or a silently-wrong page.
 */
function decodeCursor(cursor: string): { createdAt: Date; id: string } {
  let raw: string;
  try {
    raw = Buffer.from(cursor, 'base64url').toString('utf8');
  } catch {
    throw new InvalidCursorError('Malformed cursor.');
  }

  const separatorIndex = raw.lastIndexOf('_');
  if (separatorIndex === -1) {
    throw new InvalidCursorError('Malformed cursor.');
  }
  const isoPart = raw.slice(0, separatorIndex);
  const idPart = raw.slice(separatorIndex + 1);

  const createdAt = new Date(isoPart);
  if (Number.isNaN(createdAt.getTime()) || createdAt.toISOString() !== isoPart) {
    throw new InvalidCursorError('Malformed cursor timestamp.');
  }

  const idResult = z.uuid().safeParse(idPart);
  if (!idResult.success) {
    throw new InvalidCursorError('Malformed cursor id.');
  }

  return { createdAt, id: idPart };
}

/**
 * Cursor-based (keyset) pagination, ordered `createdAt desc, id desc` —
 * never Prisma's `skip`, which re-scans and can skip/duplicate rows under
 * concurrent inserts between pages. The compound `(createdAt, id)` strictly
 * -less-than comparison handles the tie-break when two rows share the same
 * `createdAt` millisecond (the `id desc` half of the ordering/comparison).
 *
 * Fetches `limit + 1` rows to detect whether a next page exists without a
 * separate `count` query; `nextCursor` is derived from the last *returned*
 * row (index `limit - 1`), only when that extra row was found.
 *
 * `limit` is clamped to `[1, 100]` rather than rejected — an out-of-range
 * value from client-controlled input is corrected, not an error, because it
 * can't cause any unsafe behavior (unlike a malformed cursor, which could
 * silently produce a wrong page if not validated).
 */
export async function listConversationsForUser(
  prisma: PrismaClient,
  userId: string,
  cursor?: string,
  limit: number = DEFAULT_LIST_LIMIT,
): Promise<ListConversationsResult> {
  const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), MAX_LIST_LIMIT);
  const cursorValue = cursor !== undefined ? decodeCursor(cursor) : undefined;

  const where: Prisma.ConversationWhereInput = {
    userId,
    status: 'ACTIVE',
    ...(cursorValue
      ? {
          OR: [
            { createdAt: { lt: cursorValue.createdAt } },
            { createdAt: cursorValue.createdAt, id: { lt: cursorValue.id } },
          ],
        }
      : {}),
  };

  const rows = await prisma.conversation.findMany({
    where,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: safeLimit + 1,
  });

  const hasMore = rows.length > safeLimit;
  const items = hasMore ? rows.slice(0, safeLimit) : rows;
  const lastItem = items[items.length - 1];
  const nextCursor = hasMore && lastItem ? encodeCursor(lastItem) : null;

  return { items, nextCursor };
}

/**
 * Returns every persisted `Message` for a conversation, oldest first — the
 * history view Task 13's `MessageList` needs when a member reopens an
 * existing conversation. The route layer's own `getConversationForUser`
 * pre-check is the IDOR choke point here (same discipline as every other
 * `/:id` route in this module); this function trusts `conversationId` is
 * already confirmed to belong to the caller and does no further `userId`
 * scoping of its own, since a `Message` has no `userId` column to re-scope
 * by (only `conversationId`, which is itself the thing already verified).
 *
 * Never returns a `SYSTEM`-role row's content to the client — no such row is
 * ever created by this app today (`streamService.ts` only ever writes
 * `USER`/`ASSISTANT`), but this is filtered defensively anyway so a future
 * `SYSTEM` message (e.g. an injected moderation notice) doesn't leak to the
 * member by accident just because this function wasn't revisited.
 */
export async function listMessagesForConversation(
  prisma: PrismaClient,
  conversationId: string,
): Promise<Message[]> {
  const rows = await prisma.message.findMany({
    where: { conversationId, role: { in: ['USER', 'ASSISTANT'] } },
    orderBy: { createdAt: 'asc' },
  });
  return rows;
}
