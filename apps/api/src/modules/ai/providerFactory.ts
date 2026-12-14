import type { AppEnv } from '../../config/env.js';
import type { AIProvider } from './aiProvider.js';
import { MockAIProvider } from './mockAiProvider.js';
import { OpenAIProvider } from './openAiProvider.js';

/**
 * Builds the real `AIProvider` for the running process from `env.aiProvider`
 * (`'mock' | 'openai'`) — the integration point Task 10 deliberately left
 * unbuilt (its own file list was just the three `ai/*` files). Used by
 * `createApp`'s `aiProvider?` dep (defaults to this factory's output when
 * omitted, same optional-dep pattern as `mailer`/`oidcStrategy`) and by
 * `server.ts`'s real boot path.
 *
 * `env.openaiModel`/`env.openaiStore` are deliberately NOT read here:
 * `OpenAIProvider`'s constructor has no `model`/`store` option at all — the
 * model is chosen per-request from the conversation's pinned
 * `AssistantVersion.model` (never a provider-level default), and `store:
 * false` is hardcoded unconditionally inside `openAiProvider.ts` per the
 * Global Constraint ("No paid API calls" / zero-data-retention), so there is
 * nothing for an env-level `OPENAI_STORE` toggle to control at this layer —
 * this was flagged as an open reconciliation question in Task 10's
 * interfaces note and is resolved here by simply not wiring either field
 * through; `OPENAI_MODEL` currently has no consumer anywhere in this app.
 *
 * Throws (rather than silently booting with a half-configured provider) when
 * `AI_PROVIDER=openai` but no `OPENAI_API_KEY` is set — mirrors `app.ts`'s
 * existing OIDC-strategy fail-loudly-at-boot pattern for a similarly
 * incomplete configuration.
 */
export function createAIProvider(env: AppEnv): AIProvider {
  if (env.aiProvider === 'mock') {
    return new MockAIProvider();
  }

  if (!env.openaiApiKey) {
    throw new Error(
      'createAIProvider: env.aiProvider is "openai" but OPENAI_API_KEY is not set — set it, or use AI_PROVIDER=mock.',
    );
  }

  return new OpenAIProvider({ apiKey: env.openaiApiKey });
}
