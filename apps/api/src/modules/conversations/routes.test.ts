import type { PrismaClient } from '@prisma/client';
import type { Express } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../app.js';
import { ManualClock } from '../../lib/clock.js';
import { type CapturingMailer, fakeMailer, loginViaMagicLink } from '../../test/authTestHelpers.js';
import { testEnv } from '../../test/testEnv.js';
import { getTestPrisma, resetTestDb } from '../../test/testPrisma.js';

const CLOCK_START = new Date('2026-01-01T00:00:00.000Z');

function buildApp(): { app: Express; mailer: CapturingMailer; clock: ManualClock } {
  const clock = new ManualClock(CLOCK_START);
  const mailer = fakeMailer();
  const app = createApp({
    env: testEnv(),
    clock,
    prisma: getTestPrisma(),
    mailer,
  });
  return { app, mailer, clock };
}

interface LoggedInMember {
  cookieHeader: string;
  csrfToken: string;
  userId: string;
}

/** Creates an ACTIVE member and logs them in via the real magic-link HTTP flow — same pattern as the assistants module's test (Task 8), plus the CSRF token every mutating request in this module's tests needs. */
async function createActiveMemberSession(app: Express, mailer: CapturingMailer, email: string): Promise<LoggedInMember> {
  const user = await getTestPrisma().user.create({ data: { email, role: 'MEMBER', status: 'ACTIVE' } });
  const { cookieHeader, csrfToken } = await loginViaMagicLink(app, mailer, email);
  return { cookieHeader, csrfToken, userId: user.id };
}

/** Mirrors the shape `apps/api/prisma/seed.ts` creates for a real published assistant — see assistants/routes.test.ts's identical fixture helper. */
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

function postConversation(app: Express, member: LoggedInMember, body: Record<string, unknown>) {
  return request(app)
    .post('/api/conversations')
    .set('Cookie', member.cookieHeader)
    .set('X-CSRF-Token', member.csrfToken)
    .send(body);
}

async function createConversationFor(app: Express, member: LoggedInMember, assistantSlug: string): Promise<string> {
  const res = await postConversation(app, member, { assistantSlug });
  if (res.status !== 201) {
    throw new Error(`createConversationFor: expected 201, got ${res.status}: ${JSON.stringify(res.body)}`);
  }
  return (res.body as { id: string }).id;
}

beforeEach(async () => {
  await resetTestDb();
});

describe('POST /api/conversations', () => {
  it("creates a conversation pinned to the assistant's currently published version", async () => {
    const { app, mailer } = buildApp();
    const { version } = await createPublishedAssistant(getTestPrisma(), 'dgta-assistant');
    const member = await createActiveMemberSession(app, mailer, 'alice@test.local');

    const res = await postConversation(app, member, { assistantSlug: 'dgta-assistant' });

    expect(res.status).toBe(201);
    const body = res.body as { id: string; assistantVersionId: string; isTemporary: boolean; status: string };
    expect(body.assistantVersionId).toBe(version.id);
    expect(body.isTemporary).toBe(false);
    expect(body.status).toBe('ACTIVE');

    const row = await getTestPrisma().conversation.findUnique({ where: { id: body.id } });
    expect(row?.userId).toBe(member.userId);
  });

  it('respects an explicit isTemporary: true', async () => {
    const { app, mailer } = buildApp();
    await createPublishedAssistant(getTestPrisma(), 'dgta-assistant');
    const member = await createActiveMemberSession(app, mailer, 'alice-temp@test.local');

    const res = await postConversation(app, member, { assistantSlug: 'dgta-assistant', isTemporary: true });

    expect(res.status).toBe(201);
    expect((res.body as { isTemporary: boolean }).isTemporary).toBe(true);
  });

  it('returns 404 for an unknown assistantSlug', async () => {
    const { app, mailer } = buildApp();
    const member = await createActiveMemberSession(app, mailer, 'bob@test.local');

    const res = await postConversation(app, member, { assistantSlug: 'does-not-exist' });

    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
  });

  it('returns 400 for a missing assistantSlug', async () => {
    const { app, mailer } = buildApp();
    const member = await createActiveMemberSession(app, mailer, 'carol@test.local');

    const res = await postConversation(app, member, {});

    expect(res.status).toBe(400);
  });

  it('returns 401 when not authenticated', async () => {
    const { app } = buildApp();
    await createPublishedAssistant(getTestPrisma(), 'dgta-assistant');

    const res = await request(app).post('/api/conversations').send({ assistantSlug: 'dgta-assistant' });

    expect(res.status).toBe(401);
  });

  it("never trusts a client-supplied userId — the conversation always belongs to the authenticated caller", async () => {
    const { app, mailer } = buildApp();
    await createPublishedAssistant(getTestPrisma(), 'dgta-assistant');
    const member = await createActiveMemberSession(app, mailer, 'dave@test.local');
    const otherUser = await getTestPrisma().user.create({
      data: { email: 'victim@test.local', role: 'MEMBER', status: 'ACTIVE' },
    });

    const res = await postConversation(app, member, { assistantSlug: 'dgta-assistant', userId: otherUser.id });

    expect(res.status).toBe(201);
    const row = await getTestPrisma().conversation.findUnique({ where: { id: (res.body as { id: string }).id } });
    expect(row?.userId).toBe(member.userId);
  });

  it("keeps an existing conversation pinned to its original version after the assistant is re-published", async () => {
    const { app, mailer } = buildApp();
    const { assistant, version: v1 } = await createPublishedAssistant(getTestPrisma(), 'dgta-assistant');
    const member = await createActiveMemberSession(app, mailer, 'erin@test.local');
    const conversationId = await createConversationFor(app, member, 'dgta-assistant');

    const v2 = await getTestPrisma().assistantVersion.create({
      data: {
        assistantId: assistant.id,
        versionNumber: 2,
        status: 'PUBLISHED',
        systemPrompt: 'v2 prompt',
        welcomeMessage: 'v2 welcome',
        conversationStarters: [],
        provider: 'mock',
        model: 'mock-default',
        modelParameters: {},
        maxOutputTokens: 1024,
      },
    });
    await getTestPrisma().assistant.update({ where: { id: assistant.id }, data: { currentPublishedVersionId: v2.id } });

    const res = await request(app).get(`/api/conversations/${conversationId}`).set('Cookie', member.cookieHeader);

    expect(res.status).toBe(200);
    expect((res.body as { assistantVersionId: string }).assistantVersionId).toBe(v1.id);
    expect((res.body as { assistantVersionId: string }).assistantVersionId).not.toBe(v2.id);
  });
});

describe('conversation ownership', () => {
  it("a member cannot GET another member's conversation (404, not 403, to avoid existence leakage)", async () => {
    const { app, mailer } = buildApp();
    await createPublishedAssistant(getTestPrisma(), 'dgta-assistant');
    const owner = await createActiveMemberSession(app, mailer, 'owner@test.local');
    const attacker = await createActiveMemberSession(app, mailer, 'attacker@test.local');
    const conversationId = await createConversationFor(app, owner, 'dgta-assistant');

    const res = await request(app).get(`/api/conversations/${conversationId}`).set('Cookie', attacker.cookieHeader);

    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
  });

  it("a member cannot PATCH another member's conversation title", async () => {
    const { app, mailer } = buildApp();
    await createPublishedAssistant(getTestPrisma(), 'dgta-assistant');
    const owner = await createActiveMemberSession(app, mailer, 'owner2@test.local');
    const attacker = await createActiveMemberSession(app, mailer, 'attacker2@test.local');
    const conversationId = await createConversationFor(app, owner, 'dgta-assistant');

    const attackRes = await request(app)
      .patch(`/api/conversations/${conversationId}`)
      .set('Cookie', attacker.cookieHeader)
      .set('X-CSRF-Token', attacker.csrfToken)
      .send({ title: 'Hijacked title' });

    expect(attackRes.status).toBe(404);
    expect(attackRes.headers['content-type']).toMatch(/application\/problem\+json/);

    // Re-fetch as the legitimate owner to confirm the attack had zero
    // effect — a 404 that still silently applied the rename underneath
    // would be a much worse bug than a bare 404 alone would reveal.
    const ownerRes = await request(app).get(`/api/conversations/${conversationId}`).set('Cookie', owner.cookieHeader);
    expect(ownerRes.status).toBe(200);
    expect((ownerRes.body as { title: string | null }).title).toBeNull();
  });

  it("a member cannot DELETE another member's conversation", async () => {
    const { app, mailer } = buildApp();
    await createPublishedAssistant(getTestPrisma(), 'dgta-assistant');
    const owner = await createActiveMemberSession(app, mailer, 'owner3@test.local');
    const attacker = await createActiveMemberSession(app, mailer, 'attacker3@test.local');
    const conversationId = await createConversationFor(app, owner, 'dgta-assistant');

    const attackRes = await request(app)
      .delete(`/api/conversations/${conversationId}`)
      .set('Cookie', attacker.cookieHeader)
      .set('X-CSRF-Token', attacker.csrfToken);

    expect(attackRes.status).toBe(404);
    expect(attackRes.headers['content-type']).toMatch(/application\/problem\+json/);

    // Confirm the attack had zero effect, not merely that it 404'd.
    const row = await getTestPrisma().conversation.findUnique({ where: { id: conversationId } });
    expect(row?.status).toBe('ACTIVE');
    expect(row?.deletedAt).toBeNull();
  });

  it('a 404 for "belongs to someone else" is byte-for-byte identical to a 404 for "never existed"', async () => {
    const { app, mailer } = buildApp();
    await createPublishedAssistant(getTestPrisma(), 'dgta-assistant');
    const owner = await createActiveMemberSession(app, mailer, 'owner4@test.local');
    const attacker = await createActiveMemberSession(app, mailer, 'attacker4@test.local');
    const conversationId = await createConversationFor(app, owner, 'dgta-assistant');

    const belongsToOther = await request(app)
      .get(`/api/conversations/${conversationId}`)
      .set('Cookie', attacker.cookieHeader);
    const neverExisted = await request(app)
      .get('/api/conversations/00000000-0000-4000-8000-000000000000')
      .set('Cookie', attacker.cookieHeader);

    expect(belongsToOther.status).toBe(neverExisted.status);
    expect(belongsToOther.headers['content-type']).toBe(neverExisted.headers['content-type']);
    expect(belongsToOther.body).toEqual(neverExisted.body);
  });

  it('returns a clean 404 (not 500) for a malformed, non-UUID conversation id', async () => {
    const { app, mailer } = buildApp();
    const member = await createActiveMemberSession(app, mailer, 'frank@test.local');

    const res = await request(app).get('/api/conversations/not-a-uuid').set('Cookie', member.cookieHeader);

    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
  });

  it('a deleted conversation 404s for its own owner too (no owner-visible trash view in this plan)', async () => {
    const { app, mailer } = buildApp();
    await createPublishedAssistant(getTestPrisma(), 'dgta-assistant');
    const owner = await createActiveMemberSession(app, mailer, 'owner5@test.local');
    const conversationId = await createConversationFor(app, owner, 'dgta-assistant');
    await request(app)
      .delete(`/api/conversations/${conversationId}`)
      .set('Cookie', owner.cookieHeader)
      .set('X-CSRF-Token', owner.csrfToken);

    const res = await request(app).get(`/api/conversations/${conversationId}`).set('Cookie', owner.cookieHeader);

    expect(res.status).toBe(404);
  });

  it('returns 401 on all five endpoints with no session at all', async () => {
    const { app } = buildApp();

    const getList = await request(app).get('/api/conversations');
    const post = await request(app).post('/api/conversations').send({ assistantSlug: 'dgta-assistant' });
    const getOne = await request(app).get('/api/conversations/00000000-0000-4000-8000-000000000000');
    const patch = await request(app)
      .patch('/api/conversations/00000000-0000-4000-8000-000000000000')
      .send({ title: 'x' });
    const del = await request(app).delete('/api/conversations/00000000-0000-4000-8000-000000000000');

    expect(getList.status).toBe(401);
    expect(post.status).toBe(401);
    expect(getOne.status).toBe(401);
    expect(patch.status).toBe(401);
    expect(del.status).toBe(401);
  });
});

describe('GET /api/conversations/:id/messages', () => {
  it('returns persisted messages for a conversation the caller owns, oldest first', async () => {
    const { app, mailer } = buildApp();
    await createPublishedAssistant(getTestPrisma(), 'dgta-assistant');
    const member = await createActiveMemberSession(app, mailer, 'messages-owner@test.local');
    const conversationId = await createConversationFor(app, member, 'dgta-assistant');
    await getTestPrisma().message.create({
      data: { conversationId, role: 'USER', content: 'Hallo', status: 'COMPLETED' },
    });
    await getTestPrisma().message.create({
      data: { conversationId, role: 'ASSISTANT', content: 'Hallo zurück', status: 'COMPLETED' },
    });

    const res = await request(app)
      .get(`/api/conversations/${conversationId}/messages`)
      .set('Cookie', member.cookieHeader);

    expect(res.status).toBe(200);
    const body = res.body as { items: Array<{ role: string; content: string }> };
    expect(body.items).toHaveLength(2);
    expect(body.items[0]?.role).toBe('USER');
    expect(body.items[0]?.content).toBe('Hallo');
    expect(body.items[1]?.role).toBe('ASSISTANT');
    expect(body.items[1]?.content).toBe('Hallo zurück');
  });

  it("404s for another member's conversation (same IDOR discipline as the other /:id routes)", async () => {
    const { app, mailer } = buildApp();
    await createPublishedAssistant(getTestPrisma(), 'dgta-assistant');
    const owner = await createActiveMemberSession(app, mailer, 'messages-owner2@test.local');
    const attacker = await createActiveMemberSession(app, mailer, 'messages-attacker@test.local');
    const conversationId = await createConversationFor(app, owner, 'dgta-assistant');

    const res = await request(app)
      .get(`/api/conversations/${conversationId}/messages`)
      .set('Cookie', attacker.cookieHeader);

    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
  });

  it('404s for a soft-deleted conversation, even for its own owner', async () => {
    const { app, mailer } = buildApp();
    await createPublishedAssistant(getTestPrisma(), 'dgta-assistant');
    const owner = await createActiveMemberSession(app, mailer, 'messages-owner3@test.local');
    const conversationId = await createConversationFor(app, owner, 'dgta-assistant');
    await request(app)
      .delete(`/api/conversations/${conversationId}`)
      .set('Cookie', owner.cookieHeader)
      .set('X-CSRF-Token', owner.csrfToken);

    const res = await request(app)
      .get(`/api/conversations/${conversationId}/messages`)
      .set('Cookie', owner.cookieHeader);

    expect(res.status).toBe(404);
  });

  it('returns 401 with no session at all', async () => {
    const { app } = buildApp();

    const res = await request(app).get('/api/conversations/00000000-0000-4000-8000-000000000000/messages');

    expect(res.status).toBe(401);
  });
});

describe('PATCH /api/conversations/:id', () => {
  it('renames a conversation the caller owns', async () => {
    const { app, mailer } = buildApp();
    await createPublishedAssistant(getTestPrisma(), 'dgta-assistant');
    const member = await createActiveMemberSession(app, mailer, 'grace@test.local');
    const conversationId = await createConversationFor(app, member, 'dgta-assistant');

    const res = await request(app)
      .patch(`/api/conversations/${conversationId}`)
      .set('Cookie', member.cookieHeader)
      .set('X-CSRF-Token', member.csrfToken)
      .send({ title: 'My renamed conversation' });

    expect(res.status).toBe(200);
    expect((res.body as { title: string }).title).toBe('My renamed conversation');
  });

  it('rejects an empty title with 400', async () => {
    const { app, mailer } = buildApp();
    await createPublishedAssistant(getTestPrisma(), 'dgta-assistant');
    const member = await createActiveMemberSession(app, mailer, 'henry@test.local');
    const conversationId = await createConversationFor(app, member, 'dgta-assistant');

    const res = await request(app)
      .patch(`/api/conversations/${conversationId}`)
      .set('Cookie', member.cookieHeader)
      .set('X-CSRF-Token', member.csrfToken)
      .send({ title: '' });

    expect(res.status).toBe(400);
  });

  it('rejects an attempt to smuggle a status field alongside title (mass assignment), leaving the row unchanged', async () => {
    const { app, mailer } = buildApp();
    await createPublishedAssistant(getTestPrisma(), 'dgta-assistant');
    const member = await createActiveMemberSession(app, mailer, 'ivy@test.local');
    const conversationId = await createConversationFor(app, member, 'dgta-assistant');

    const res = await request(app)
      .patch(`/api/conversations/${conversationId}`)
      .set('Cookie', member.cookieHeader)
      .set('X-CSRF-Token', member.csrfToken)
      .send({ title: 'Still mine', status: 'DELETED' });

    expect(res.status).toBe(400);
    const row = await getTestPrisma().conversation.findUnique({ where: { id: conversationId } });
    expect(row?.status).toBe('ACTIVE');
    expect(row?.title).toBeNull();
  });
});

describe('GET /api/conversations', () => {
  it("paginates with a cursor and does not return another user's conversations", async () => {
    const { app, mailer, clock } = buildApp();
    await createPublishedAssistant(getTestPrisma(), 'dgta-assistant');
    const alice = await createActiveMemberSession(app, mailer, 'paginate-alice@test.local');
    const bob = await createActiveMemberSession(app, mailer, 'paginate-bob@test.local');

    const aliceIds: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      aliceIds.push(await createConversationFor(app, alice, 'dgta-assistant'));
      clock.advance(1000);
    }
    for (let i = 0; i < 2; i += 1) {
      await createConversationFor(app, bob, 'dgta-assistant');
      clock.advance(1000);
    }

    const page1 = await request(app).get('/api/conversations?limit=2').set('Cookie', alice.cookieHeader);
    expect(page1.status).toBe(200);
    const page1Body = page1.body as { items: Array<{ id: string }>; nextCursor: string | null };
    expect(page1Body.items).toHaveLength(2);
    expect(page1Body.nextCursor).not.toBeNull();

    const page2 = await request(app)
      .get(`/api/conversations?limit=2&cursor=${encodeURIComponent(page1Body.nextCursor!)}`)
      .set('Cookie', alice.cookieHeader);
    expect(page2.status).toBe(200);
    const page2Body = page2.body as { items: Array<{ id: string }>; nextCursor: string | null };
    expect(page2Body.items).toHaveLength(1);
    expect(page2Body.nextCursor).toBeNull();

    const allReturnedIds = [...page1Body.items, ...page2Body.items].map((item) => item.id);
    expect(new Set(allReturnedIds)).toEqual(new Set(aliceIds));
    for (const id of allReturnedIds) {
      expect(aliceIds).toContain(id);
    }
  });

  it('handles a tie-break correctly when two conversations share the exact same createdAt millisecond', async () => {
    const { app, mailer } = buildApp();
    await createPublishedAssistant(getTestPrisma(), 'dgta-assistant');
    const member = await createActiveMemberSession(app, mailer, 'tiebreak@test.local');

    // Clock is never advanced between these two creations — both rows get
    // the exact same createdAt, forcing the cursor's compound (createdAt,
    // id) comparison to do the tie-breaking instead of createdAt alone.
    const idA = await createConversationFor(app, member, 'dgta-assistant');
    const idB = await createConversationFor(app, member, 'dgta-assistant');

    const page1 = await request(app).get('/api/conversations?limit=1').set('Cookie', member.cookieHeader);
    expect(page1.status).toBe(200);
    const page1Body = page1.body as { items: Array<{ id: string }>; nextCursor: string | null };
    expect(page1Body.items).toHaveLength(1);
    expect(page1Body.nextCursor).not.toBeNull();

    const page2 = await request(app)
      .get(`/api/conversations?limit=1&cursor=${encodeURIComponent(page1Body.nextCursor!)}`)
      .set('Cookie', member.cookieHeader);
    expect(page2.status).toBe(200);
    const page2Body = page2.body as { items: Array<{ id: string }>; nextCursor: string | null };
    expect(page2Body.items).toHaveLength(1);
    expect(page2Body.nextCursor).toBeNull();

    const returnedIds = [page1Body.items[0]!.id, page2Body.items[0]!.id];
    expect(new Set(returnedIds)).toEqual(new Set([idA, idB]));
    // orderBy [createdAt desc, id desc] — with createdAt tied, the higher id (lexically) comes first.
    expect(returnedIds[0]).toBe([idA, idB].sort().reverse()[0]);
  });

  it('returns 400 for a malformed cursor instead of a 500 or a silently-wrong page', async () => {
    const { app, mailer } = buildApp();
    const member = await createActiveMemberSession(app, mailer, 'badcursor@test.local');

    const res = await request(app).get('/api/conversations?cursor=not-base64url-garbage').set('Cookie', member.cookieHeader);

    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
  });

  it('returns an empty list, not an error, for a member with no conversations', async () => {
    const { app, mailer } = buildApp();
    const member = await createActiveMemberSession(app, mailer, 'nobody@test.local');

    const res = await request(app).get('/api/conversations').set('Cookie', member.cookieHeader);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ items: [], nextCursor: null });
  });
});

describe('DELETE /api/conversations/:id', () => {
  it('soft-deletes: the conversation no longer appears in the list but the row still exists', async () => {
    const { app, mailer, clock } = buildApp();
    await createPublishedAssistant(getTestPrisma(), 'dgta-assistant');
    const member = await createActiveMemberSession(app, mailer, 'delete-me@test.local');
    const conversationId = await createConversationFor(app, member, 'dgta-assistant');
    clock.advance(5000);

    const deleteRes = await request(app)
      .delete(`/api/conversations/${conversationId}`)
      .set('Cookie', member.cookieHeader)
      .set('X-CSRF-Token', member.csrfToken);

    expect(deleteRes.status).toBe(200);

    const listRes = await request(app).get('/api/conversations').set('Cookie', member.cookieHeader);
    expect(listRes.status).toBe(200);
    expect((listRes.body as { items: unknown[] }).items).toHaveLength(0);

    const row = await getTestPrisma().conversation.findUnique({ where: { id: conversationId } });
    expect(row).not.toBeNull();
    expect(row?.status).toBe('DELETED');
    expect(row?.deletedAt?.toISOString()).toBe(clock.now().toISOString());
    // updatedAt must come from the injected ManualClock, not Prisma's
    // schema-level @updatedAt (which would read the real system clock).
    expect(row?.updatedAt.toISOString()).toBe(clock.now().toISOString());
  });

  it('returns 404 (not a crash) when deleting an already-deleted conversation again', async () => {
    const { app, mailer } = buildApp();
    await createPublishedAssistant(getTestPrisma(), 'dgta-assistant');
    const member = await createActiveMemberSession(app, mailer, 'delete-twice@test.local');
    const conversationId = await createConversationFor(app, member, 'dgta-assistant');
    await request(app)
      .delete(`/api/conversations/${conversationId}`)
      .set('Cookie', member.cookieHeader)
      .set('X-CSRF-Token', member.csrfToken);

    const secondDelete = await request(app)
      .delete(`/api/conversations/${conversationId}`)
      .set('Cookie', member.cookieHeader)
      .set('X-CSRF-Token', member.csrfToken);

    expect(secondDelete.status).toBe(404);
  });
});

describe('CSRF protection on a real conversations route (Fix 5 of the final whole-branch review, docs/decisions.md)', () => {
  it('returns 403 (not 201) when POST /api/conversations is sent with a valid session but no CSRF token', async () => {
    const { app, mailer } = buildApp();
    await createPublishedAssistant(getTestPrisma(), 'dgta-assistant');
    const member = await createActiveMemberSession(app, mailer, 'csrf-missing@test.local');

    const res = await request(app)
      .post('/api/conversations')
      // Deliberately no `.set('X-CSRF-Token', ...)` — only the session cookie is present.
      .set('Cookie', member.cookieHeader)
      .send({ assistantSlug: 'dgta-assistant' });

    expect(res.status).toBe(403);
    expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
    expect(await getTestPrisma().conversation.count()).toBe(0);
  });

  it('returns 403 when POST /api/conversations is sent with a valid session but a WRONG CSRF token', async () => {
    const { app, mailer } = buildApp();
    await createPublishedAssistant(getTestPrisma(), 'dgta-assistant');
    const member = await createActiveMemberSession(app, mailer, 'csrf-wrong@test.local');

    const res = await request(app)
      .post('/api/conversations')
      .set('Cookie', member.cookieHeader)
      .set('X-CSRF-Token', 'not-the-real-token')
      .send({ assistantSlug: 'dgta-assistant' });

    expect(res.status).toBe(403);
    expect(await getTestPrisma().conversation.count()).toBe(0);
  });
});
