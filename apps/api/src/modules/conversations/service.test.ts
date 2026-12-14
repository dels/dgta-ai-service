import type { PrismaClient } from '@prisma/client';
import { beforeEach, describe, expect, it } from 'vitest';
import { ManualClock } from '../../lib/clock.js';
import { getTestPrisma, resetTestDb } from '../../test/testPrisma.js';
import { createConversation, renameConversation, softDeleteConversation } from './service.js';

const CLOCK_START = new Date('2026-01-01T00:00:00.000Z');

/** Mirrors the shape `apps/api/prisma/seed.ts` creates for a real published assistant — same fixture helper as routes.test.ts. */
async function createPublishedAssistant(prisma: PrismaClient, slug: string) {
  const assistant = await prisma.assistant.create({
    data: { slug, name: `Test assistant ${slug}`, description: `Test assistant description for ${slug}` },
  });
  const version = await prisma.assistantVersion.create({
    data: {
      assistantId: assistant.id,
      versionNumber: 1,
      status: 'PUBLISHED',
      systemPrompt: 'Test system prompt',
      welcomeMessage: 'Welcome!',
      conversationStarters: [],
      provider: 'mock',
      model: 'mock-default',
      modelParameters: {},
      maxOutputTokens: 1024,
    },
  });
  await prisma.assistant.update({ where: { id: assistant.id }, data: { currentPublishedVersionId: version.id } });
  return { assistant, version };
}

async function createMember(prisma: PrismaClient, email: string): Promise<string> {
  const user = await prisma.user.create({ data: { email, role: 'MEMBER', status: 'ACTIVE' } });
  return user.id;
}

beforeEach(async () => {
  await resetTestDb();
});

/**
 * Finding 1 (Important, Task 9 review): `renameConversation` and
 * `softDeleteConversation` each scope their own `updateMany` by `userId` —
 * intentionally redundant with the route layer's `getConversationForUser`
 * pre-check, so that even if that pre-check were ever accidentally removed,
 * or a future edit introduced a TOCTOU race, these functions would still
 * independently refuse to touch another user's conversation. Every test in
 * routes.test.ts exercises these functions only through the full HTTP
 * routes, where the pre-check always runs first and already blocks a
 * wrong-user caller — so the `updateMany`'s own `userId` scoping was never
 * independently exercised by anything that stays in the suite. These tests
 * call the service functions directly, bypassing `getConversationForUser`
 * and the route layer entirely, to prove that defense-in-depth layer works
 * on its own.
 */
describe('renameConversation / softDeleteConversation: defense-in-depth userId scoping (bypassing getConversationForUser)', () => {
  it('renameConversation called directly with a non-owning userId returns null and leaves the row untouched', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);
    await createPublishedAssistant(prisma, 'dgta-assistant');
    const ownerId = await createMember(prisma, 'owner@service-test.local');
    const attackerId = await createMember(prisma, 'attacker@service-test.local');
    const conversation = await createConversation(prisma, clock, {
      userId: ownerId,
      assistantSlug: 'dgta-assistant',
      isTemporary: false,
    });

    const result = await renameConversation(prisma, clock, attackerId, conversation.id, 'Hijacked title');

    expect(result).toBeNull();

    const row = await prisma.conversation.findUnique({ where: { id: conversation.id } });
    expect(row?.title).toBeNull();
    expect(row?.status).toBe('ACTIVE');
    expect(row?.updatedAt.toISOString()).toBe(conversation.updatedAt.toISOString());
  });

  it('softDeleteConversation called directly with a non-owning userId returns null and leaves the row untouched', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);
    await createPublishedAssistant(prisma, 'dgta-assistant');
    const ownerId = await createMember(prisma, 'owner2@service-test.local');
    const attackerId = await createMember(prisma, 'attacker2@service-test.local');
    const conversation = await createConversation(prisma, clock, {
      userId: ownerId,
      assistantSlug: 'dgta-assistant',
      isTemporary: false,
    });

    clock.advance(5000);
    const result = await softDeleteConversation(prisma, clock, attackerId, conversation.id);

    expect(result).toBeNull();

    const row = await prisma.conversation.findUnique({ where: { id: conversation.id } });
    expect(row?.status).toBe('ACTIVE');
    expect(row?.deletedAt).toBeNull();
    expect(row?.updatedAt.toISOString()).toBe(conversation.updatedAt.toISOString());
  });
});
