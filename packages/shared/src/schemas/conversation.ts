import { z } from 'zod';

export const CreateConversationSchema = z.object({
  assistantSlug: z.string(),
  isTemporary: z.boolean().default(false),
});

export type CreateConversation = z.infer<typeof CreateConversationSchema>;

export const SendMessageSchema = z.object({
  content: z.string().min(1).max(8000),
  idempotencyKey: z.uuid(),
  // A temporary conversation is never stored server-side, so its client
  // resends the prior turns itself on every message — see Task 9.
  history: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.string() })).optional(),
});

export type SendMessage = z.infer<typeof SendMessageSchema>;

/**
 * Response shape produced by `apps/api/src/modules/conversations/routes.ts`'s
 * `toResponse()` allow-list — matches its field list exactly (Task 9's
 * report flagged this gap for whoever next touches `apps/web`'s typed fetch
 * client; this is that fix, added in Task 13). Dates arrive over the wire as
 * JSON strings (`res.json()` serializes a `Date` via `toISOString()`), never
 * as `Date` instances — don't re-parse them into `Date` here, the UI layer
 * formats them for display itself where it matters.
 */
export const ConversationSchema = z.object({
  id: z.string(),
  assistantId: z.string(),
  assistantVersionId: z.string(),
  title: z.string().nullable(),
  isTemporary: z.boolean(),
  status: z.enum(['ACTIVE', 'DELETED']),
  createdAt: z.string(),
  updatedAt: z.string(),
  deletedAt: z.string().nullable(),
});

export type ConversationResponse = z.infer<typeof ConversationSchema>;

/** `GET /api/conversations` list-page response — `nextCursor` is `null` (never `undefined`) once it round-trips through `res.json()`, see `service.ts`'s `ListConversationsResult`. */
export const ConversationListResponseSchema = z.object({
  items: z.array(ConversationSchema),
  nextCursor: z.string().nullable(),
});

export type ConversationListResponse = z.infer<typeof ConversationListResponseSchema>;

/**
 * Response shape produced by `apps/api/src/modules/conversations/routes.ts`'s
 * `toMessageResponse()` allow-list (`GET /api/conversations/:id/messages`,
 * added in Task 13 — see Task 13's report for why this endpoint didn't
 * already exist). `role` is deliberately narrower than Prisma's full
 * `MessageRole` enum (`USER | ASSISTANT | SYSTEM`): the route never returns
 * a `SYSTEM` row, so the client-facing contract only promises the two roles
 * that can actually appear.
 */
export const MessageSchema = z.object({
  id: z.string(),
  role: z.enum(['USER', 'ASSISTANT']),
  content: z.string(),
  status: z.enum(['COMPLETED', 'CANCELLED']),
  createdAt: z.string(),
});

export type MessageResponse = z.infer<typeof MessageSchema>;

export const MessageListResponseSchema = z.object({
  items: z.array(MessageSchema),
});

export type MessageListResponse = z.infer<typeof MessageListResponseSchema>;
