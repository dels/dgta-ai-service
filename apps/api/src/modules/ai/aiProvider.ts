/**
 * The AI provider abstraction: this is the floor of the `ai` module. Nothing in this
 * file imports Prisma, the DB, or `@dgta/shared` — it is a standalone contract that both
 * `MockAIProvider` and `OpenAIProvider` implement, and that later tasks (budget service,
 * streaming route) consume.
 *
 * `AIStreamEvent` is intentionally NOT the same type as `@dgta/shared`'s `SseEvent` (the
 * wire-protocol type for the client, e.g. `message.started`/`message.delta`). This is this
 * module's own internal representation of what the AI provider emitted; a later task
 * translates these into `SseEvent` wire frames. Don't unify the two types.
 */

export type AIStreamEvent =
  | { type: 'started' }
  | { type: 'delta'; text: string }
  | { type: 'citation'; citation: { title: string; url?: string; snippet?: string } }
  | {
      type: 'completed';
      content: string;
      usage: { inputTokens: number; cachedInputTokens: number; outputTokens: number };
      providerRequestId?: string;
    }
  | { type: 'error'; code: 'rate_limited' | 'timeout' | 'provider_error'; message: string };

export interface AIRequest {
  systemPrompt: string;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  model: string;
  modelParameters: Record<string, unknown>;
  maxOutputTokens: number;
  knowledgeVectorStoreId?: string;
}

export interface AIProvider {
  streamResponse(request: AIRequest, signal?: AbortSignal): AsyncIterable<AIStreamEvent>;
}
