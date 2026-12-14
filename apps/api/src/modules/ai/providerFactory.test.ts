import { describe, expect, it } from 'vitest';
import { testEnv } from '../../test/testEnv.js';
import { createAIProvider } from './providerFactory.js';
import { MockAIProvider } from './mockAiProvider.js';
import { OpenAIProvider } from './openAiProvider.js';

describe('createAIProvider', () => {
  it('returns a MockAIProvider when env.aiProvider is "mock"', () => {
    const provider = createAIProvider(testEnv({ AI_PROVIDER: 'mock' }));
    expect(provider).toBeInstanceOf(MockAIProvider);
  });

  it('returns an OpenAIProvider when env.aiProvider is "openai" and OPENAI_API_KEY is set', () => {
    const provider = createAIProvider(testEnv({ AI_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-test-key' }));
    expect(provider).toBeInstanceOf(OpenAIProvider);
  });

  it('throws when env.aiProvider is "openai" and OPENAI_API_KEY is not set', () => {
    expect(() => createAIProvider(testEnv({ AI_PROVIDER: 'openai' }))).toThrow(/OPENAI_API_KEY/);
  });
});
