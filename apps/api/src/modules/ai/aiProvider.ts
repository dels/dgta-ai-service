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
      /**
       * `undefined` means the provider's own terminal event genuinely carried no usage data (a
       * known, documented-as-possible edge case for the OpenAI Responses API — see
       * openAiProvider.ts's `mapUsage`) — NOT "zero tokens were used". Never coerce this to an
       * all-zero object: `budgetService.ts`'s `settleGeneration` (`hasKnownUsage`) specifically
       * distinguishes "known zero" (billed as reported) from "genuinely unknown" (conservatively
       * charges the full reservation, per this app's CLAUDE.md "never replace a missing security
       * decision with an insecure default" rule) — collapsing the two here would silently bypass
       * that safety net for a real, money-spending provider. See Fix 2 of the final whole-branch
       * review (docs/decisions.md) for the full history of this field going from non-optional to
       * optional.
       */
      usage?: { inputTokens: number; cachedInputTokens: number; outputTokens: number };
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
  /**
   * Identifies which concrete provider this instance actually is (`'mock'` or `'openai'`) —
   * NOT read from any DB row. `streamService.ts`'s `handleStreamMessage` compares this against
   * the DB-stored `AssistantVersion.provider` string before ever calling `streamResponse` below,
   * and fails closed on a mismatch (see Fix 1 of the final whole-branch review, docs/decisions.md,
   * for why: nothing previously checked that the provider actually wired into this process for the
   * whole app matches what an individual assistant's pricing/budget logic assumes is running).
   */
  readonly id: 'mock' | 'openai';
  streamResponse(request: AIRequest, signal?: AbortSignal): AsyncIterable<AIStreamEvent>;
}
