import { z } from 'zod';

/**
 * The Server-Sent Events wire protocol shared between `apps/api` (producer)
 * and `apps/web` (consumer). Every event type the assistant streaming
 * endpoint can emit is enumerated here as one variant of a Zod discriminated
 * union keyed on `type` — this is the single source of truth other modules
 * must import from, never hand-roll a parallel type.
 */
export const SseEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('message.started'),
    data: z.object({ messageId: z.string() }),
  }),
  z.object({
    type: z.literal('message.delta'),
    data: z.object({ delta: z.string() }),
  }),
  z.object({
    type: z.literal('message.citation'),
    data: z.object({
      citation: z.object({
        title: z.string(),
        url: z.string().optional(),
        snippet: z.string().optional(),
      }),
    }),
  }),
  z.object({
    type: z.literal('message.completed'),
    data: z.object({ messageId: z.string(), content: z.string() }),
  }),
  z.object({
    type: z.literal('message.cancelled'),
    data: z.object({ messageId: z.string() }),
  }),
  z.object({
    type: z.literal('usage.updated'),
    data: z.object({ inputTokens: z.number(), outputTokens: z.number() }),
  }),
  z.object({
    type: z.literal('error'),
    data: z.object({ title: z.string(), detail: z.string().optional() }),
  }),
]);

export type SseEvent = z.infer<typeof SseEventSchema>;

/** Renders one SSE frame: an `event:` line, a `data:` line (JSON-encoded), and a blank-line terminator. */
export function encodeSseEvent(event: SseEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`;
}
