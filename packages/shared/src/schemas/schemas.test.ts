import { describe, expect, it } from 'vitest';
import { ProblemDetailsSchema } from './errors.js';
import { AuthConfigResponseSchema, MeResponseSchema, RequestMagicLinkSchema, VerifyMagicLinkSchema } from './auth.js';
import { AssistantSummarySchema } from './assistant.js';
import {
  ConversationListResponseSchema,
  ConversationSchema,
  CreateConversationSchema,
  MessageListResponseSchema,
  MessageSchema,
  SendMessageSchema,
} from './conversation.js';

describe('ProblemDetailsSchema', () => {
  it('accepts the minimal required shape', () => {
    expect(ProblemDetailsSchema.parse({ type: 'about:blank', title: 'Internal Server Error', status: 500 })).toEqual({
      type: 'about:blank',
      title: 'Internal Server Error',
      status: 500,
    });
  });

  it('accepts the optional detail and instance fields', () => {
    const problem = { type: 'about:blank', title: 'Not Found', status: 404, detail: 'No such thing', instance: '/x/1' };
    expect(ProblemDetailsSchema.parse(problem)).toEqual(problem);
  });

  it('rejects a missing required field', () => {
    expect(() => ProblemDetailsSchema.parse({ type: 'about:blank', status: 500 })).toThrow();
  });
});

describe('RequestMagicLinkSchema', () => {
  it('accepts a valid email', () => {
    expect(RequestMagicLinkSchema.parse({ email: 'member@example.test' })).toEqual({ email: 'member@example.test' });
  });

  it('rejects a non-email string', () => {
    expect(() => RequestMagicLinkSchema.parse({ email: 'not-an-email' })).toThrow();
  });
});

describe('VerifyMagicLinkSchema', () => {
  it('accepts a non-empty token', () => {
    expect(VerifyMagicLinkSchema.parse({ token: 'abc123' })).toEqual({ token: 'abc123' });
  });

  it('rejects an empty token', () => {
    expect(() => VerifyMagicLinkSchema.parse({ token: '' })).toThrow();
  });

  it('rejects a missing token', () => {
    expect(() => VerifyMagicLinkSchema.parse({})).toThrow();
  });
});

describe('MeResponseSchema', () => {
  it('accepts the MEMBER role', () => {
    const me = { id: 'u1', email: 'member@example.test', role: 'MEMBER' as const };
    expect(MeResponseSchema.parse(me)).toEqual(me);
  });

  it('accepts the ADMIN role', () => {
    const me = { id: 'u1', email: 'admin@example.test', role: 'ADMIN' as const };
    expect(MeResponseSchema.parse(me)).toEqual(me);
  });

  it('rejects a role outside the enum', () => {
    expect(() => MeResponseSchema.parse({ id: 'u1', email: 'a@example.test', role: 'SUPERADMIN' })).toThrow();
  });
});

describe('AuthConfigResponseSchema', () => {
  it('accepts authMode: "magic-link"', () => {
    expect(AuthConfigResponseSchema.parse({ authMode: 'magic-link' })).toEqual({ authMode: 'magic-link' });
  });

  it('accepts authMode: "oidc"', () => {
    expect(AuthConfigResponseSchema.parse({ authMode: 'oidc' })).toEqual({ authMode: 'oidc' });
  });

  it('rejects an authMode outside the enum', () => {
    expect(() => AuthConfigResponseSchema.parse({ authMode: 'password' })).toThrow();
  });
});

describe('AssistantSummarySchema', () => {
  it('accepts a full assistant summary, including an empty conversationStarters array', () => {
    const assistant = {
      slug: 'dgta',
      name: 'DGTA',
      description: 'Der digitale Assistent',
      welcomeMessage: 'Willkommen',
      conversationStarters: [] as string[],
    };
    expect(AssistantSummarySchema.parse(assistant)).toEqual(assistant);
  });

  it('rejects a missing required field', () => {
    expect(() =>
      AssistantSummarySchema.parse({ slug: 'dgta', name: 'DGTA', description: 'x', conversationStarters: [] }),
    ).toThrow();
  });
});

describe('CreateConversationSchema', () => {
  it('defaults isTemporary to false when omitted', () => {
    expect(CreateConversationSchema.parse({ assistantSlug: 'dgta' })).toEqual({
      assistantSlug: 'dgta',
      isTemporary: false,
    });
  });

  it('accepts an explicit isTemporary: true', () => {
    expect(CreateConversationSchema.parse({ assistantSlug: 'dgta', isTemporary: true })).toEqual({
      assistantSlug: 'dgta',
      isTemporary: true,
    });
  });
});

describe('SendMessageSchema', () => {
  const idempotencyKey = crypto.randomUUID();

  it('rejects empty content (below the 1-char minimum)', () => {
    expect(() => SendMessageSchema.parse({ content: '', idempotencyKey })).toThrow();
  });

  it('accepts content at the 1-char minimum', () => {
    const parsed = SendMessageSchema.parse({ content: 'a', idempotencyKey });
    expect(parsed.content).toBe('a');
  });

  it('accepts content at the 8000-char maximum', () => {
    const content = 'a'.repeat(8000);
    const parsed = SendMessageSchema.parse({ content, idempotencyKey });
    expect(parsed.content).toBe(content);
  });

  it('rejects content over the 8000-char maximum', () => {
    const content = 'a'.repeat(8001);
    expect(() => SendMessageSchema.parse({ content, idempotencyKey })).toThrow();
  });

  it('rejects a non-UUID idempotencyKey', () => {
    expect(() => SendMessageSchema.parse({ content: 'hi', idempotencyKey: 'not-a-uuid' })).toThrow();
  });

  it('accepts an optional history array for a temporary conversation', () => {
    const history = [{ role: 'user' as const, content: 'hi' }, { role: 'assistant' as const, content: 'hello' }];
    const parsed = SendMessageSchema.parse({ content: 'next', idempotencyKey, history });
    expect(parsed.history).toEqual(history);
  });

  it('rejects a history entry with a role outside the enum', () => {
    expect(() =>
      SendMessageSchema.parse({ content: 'hi', idempotencyKey, history: [{ role: 'system', content: 'x' }] }),
    ).toThrow();
  });

  it('omits history when not provided', () => {
    const parsed = SendMessageSchema.parse({ content: 'hi', idempotencyKey });
    expect(parsed.history).toBeUndefined();
  });
});

describe('ConversationSchema', () => {
  const conversation = {
    id: 'c1',
    assistantId: 'a1',
    assistantVersionId: 'v1',
    title: null as string | null,
    isTemporary: false,
    status: 'ACTIVE' as const,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    deletedAt: null as string | null,
  };

  it('accepts a conversation with a null title and deletedAt', () => {
    expect(ConversationSchema.parse(conversation)).toEqual(conversation);
  });

  it('accepts a DELETED conversation with a populated title and deletedAt', () => {
    const deleted = { ...conversation, title: 'Mein Chat', status: 'DELETED' as const, deletedAt: conversation.createdAt };
    expect(ConversationSchema.parse(deleted)).toEqual(deleted);
  });

  it('rejects a status outside the enum', () => {
    expect(() => ConversationSchema.parse({ ...conversation, status: 'ARCHIVED' })).toThrow();
  });
});

describe('ConversationListResponseSchema', () => {
  it('accepts an empty page with a null nextCursor', () => {
    expect(ConversationListResponseSchema.parse({ items: [], nextCursor: null })).toEqual({
      items: [],
      nextCursor: null,
    });
  });

  it('rejects an item that is missing a required field', () => {
    expect(() => ConversationListResponseSchema.parse({ items: [{ id: 'c1' }], nextCursor: null })).toThrow();
  });
});

describe('MessageSchema', () => {
  it('accepts a USER message', () => {
    const message = { id: 'm1', role: 'USER' as const, content: 'Hallo', status: 'COMPLETED' as const, createdAt: '2026-01-01T00:00:00.000Z' };
    expect(MessageSchema.parse(message)).toEqual(message);
  });

  it('rejects a role outside the enum (e.g. SYSTEM, which the API never returns)', () => {
    expect(() =>
      MessageSchema.parse({ id: 'm1', role: 'SYSTEM', content: 'x', status: 'COMPLETED', createdAt: '2026-01-01T00:00:00.000Z' }),
    ).toThrow();
  });
});

describe('MessageListResponseSchema', () => {
  it('accepts an empty items array', () => {
    expect(MessageListResponseSchema.parse({ items: [] })).toEqual({ items: [] });
  });
});
