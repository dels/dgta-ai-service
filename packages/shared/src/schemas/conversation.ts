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
