import { z } from 'zod';

export const AssistantSummarySchema = z.object({
  slug: z.string(),
  name: z.string(),
  description: z.string(),
  welcomeMessage: z.string(),
  conversationStarters: z.array(z.string()),
});

export type AssistantSummary = z.infer<typeof AssistantSummarySchema>;
