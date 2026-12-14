import type { PrismaClient } from '@prisma/client';
import { AssistantSummarySchema } from '@dgta/shared';
import type { Express } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../app.js';
import { ManualClock } from '../../lib/clock.js';
import { type CapturingMailer, fakeMailer, loginViaMagicLink } from '../../test/authTestHelpers.js';
import { testEnv } from '../../test/testEnv.js';
import { getTestPrisma, resetTestDb } from '../../test/testPrisma.js';

function buildApp(): { app: Express; mailer: CapturingMailer } {
  const mailer = fakeMailer();
  const app = createApp({
    env: testEnv(),
    clock: new ManualClock(new Date('2026-01-01T00:00:00Z')),
    prisma: getTestPrisma(),
    mailer,
  });
  return { app, mailer };
}

/** Creates an ACTIVE member and logs them in via the real magic-link HTTP flow, returning the `Cookie:` header value. */
async function loggedInMemberCookie(app: Express, mailer: CapturingMailer, email: string): Promise<string> {
  await getTestPrisma().user.create({ data: { email, role: 'MEMBER', status: 'ACTIVE' } });
  const { cookieHeader } = await loginViaMagicLink(app, mailer, email);
  return cookieHeader;
}

/**
 * Inserts an Assistant + published AssistantVersion directly via Prisma —
 * mirrors the shape `apps/api/prisma/seed.ts` creates for the real
 * "dgta-assistant" slug, but seed.ts itself can't be imported from `src/`
 * (it lives outside `tsconfig.json`'s `rootDir: "src"` — see
 * testPrisma.test.ts's comment on the same constraint), so this test builds
 * its own fixture rows instead of reusing `runSeed`.
 */
async function createPublishedAssistant(
  prisma: PrismaClient,
  opts: { slug: string; welcomeMessage?: string; conversationStarters?: string[] },
) {
  const assistant = await prisma.assistant.create({
    data: {
      slug: opts.slug,
      name: `Test assistant ${opts.slug}`,
      description: `Test assistant description for ${opts.slug}`,
    },
  });
  const version = await prisma.assistantVersion.create({
    data: {
      assistantId: assistant.id,
      versionNumber: 1,
      status: 'PUBLISHED',
      systemPrompt: 'Test system prompt',
      welcomeMessage: opts.welcomeMessage ?? 'Welcome!',
      conversationStarters: opts.conversationStarters ?? ['Starter one', 'Starter two'],
      provider: 'mock',
      model: 'mock-default',
      modelParameters: {},
      maxOutputTokens: 1024,
    },
  });
  await prisma.assistant.update({ where: { id: assistant.id }, data: { currentPublishedVersionId: version.id } });
  return { assistant, version };
}

beforeEach(async () => {
  await resetTestDb();
});

describe('GET /api/assistants', () => {
  it('returns the seeded assistant for an authenticated member', async () => {
    const { app, mailer } = buildApp();
    await createPublishedAssistant(getTestPrisma(), { slug: 'dgta-assistant' });
    const cookieHeader = await loggedInMemberCookie(app, mailer, 'member@test.local');

    const res = await request(app).get('/api/assistants').set('Cookie', cookieHeader);

    expect(res.status).toBe(200);
    const body = res.body as unknown[];
    expect(body).toHaveLength(1);
    const summaries = body.map((item) => AssistantSummarySchema.parse(item));
    expect(summaries[0]?.slug).toBe('dgta-assistant');
  });

  it('returns 401 when not authenticated', async () => {
    const { app } = buildApp();

    const res = await request(app).get('/api/assistants');

    expect(res.status).toBe(401);
  });

  it('omits an assistant that has no published version', async () => {
    const { app, mailer } = buildApp();
    await createPublishedAssistant(getTestPrisma(), { slug: 'dgta-assistant' });
    const draftAssistant = await getTestPrisma().assistant.create({
      data: { slug: 'draft-only', name: 'Draft only', description: 'Not published yet' },
    });
    await getTestPrisma().assistantVersion.create({
      data: {
        assistantId: draftAssistant.id,
        versionNumber: 1,
        status: 'DRAFT',
        systemPrompt: 'Test',
        welcomeMessage: 'Hi',
        conversationStarters: [],
        provider: 'mock',
        model: 'mock-default',
        modelParameters: {},
        maxOutputTokens: 1024,
      },
    });
    const cookieHeader = await loggedInMemberCookie(app, mailer, 'member-list@test.local');

    const res = await request(app).get('/api/assistants').set('Cookie', cookieHeader);

    expect(res.status).toBe(200);
    const body = res.body as Array<{ slug: string }>;
    expect(body.map((a) => a.slug)).toEqual(['dgta-assistant']);
  });
});

describe('GET /api/assistants/:slug', () => {
  it('returns the full assistant detail including welcomeMessage and conversationStarters', async () => {
    const { app, mailer } = buildApp();
    await createPublishedAssistant(getTestPrisma(), {
      slug: 'dgta-assistant',
      welcomeMessage: 'Hallo und willkommen!',
      conversationStarters: ['Erste Frage', 'Zweite Frage'],
    });
    const cookieHeader = await loggedInMemberCookie(app, mailer, 'member2@test.local');

    const res = await request(app).get('/api/assistants/dgta-assistant').set('Cookie', cookieHeader);

    expect(res.status).toBe(200);
    const detail = AssistantSummarySchema.parse(res.body);
    expect(detail.slug).toBe('dgta-assistant');
    expect(detail.welcomeMessage).toBe('Hallo und willkommen!');
    expect(detail.conversationStarters).toEqual(['Erste Frage', 'Zweite Frage']);
  });

  it('returns 401 when not authenticated', async () => {
    const { app } = buildApp();
    await createPublishedAssistant(getTestPrisma(), { slug: 'dgta-assistant' });

    const res = await request(app).get('/api/assistants/dgta-assistant');

    expect(res.status).toBe(401);
  });

  it('returns 404 for an unknown slug', async () => {
    const { app, mailer } = buildApp();
    const cookieHeader = await loggedInMemberCookie(app, mailer, 'member3@test.local');

    const res = await request(app).get('/api/assistants/does-not-exist').set('Cookie', cookieHeader);

    expect(res.status).toBe(404);
    // Distinguishes this route's real 404 (application/problem+json, via
    // ProblemDetailsError) from Express's own default 404 fallback
    // (text/html, "Cannot GET ...") — a route that was never mounted at all
    // would also produce a 404 status, so the status code alone can't tell
    // "genuinely not found" apart from "this router doesn't exist".
    expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
  });

  it('returns 404 for an assistant with no published version', async () => {
    const { app, mailer } = buildApp();
    const assistant = await getTestPrisma().assistant.create({
      data: { slug: 'draft-only', name: 'Draft Only', description: 'Not published yet' },
    });
    await getTestPrisma().assistantVersion.create({
      data: {
        assistantId: assistant.id,
        versionNumber: 1,
        status: 'DRAFT',
        systemPrompt: 'Test',
        welcomeMessage: 'Hi',
        conversationStarters: [],
        provider: 'mock',
        model: 'mock-default',
        modelParameters: {},
        maxOutputTokens: 1024,
      },
    });
    const cookieHeader = await loggedInMemberCookie(app, mailer, 'member4@test.local');

    const res = await request(app).get('/api/assistants/draft-only').set('Cookie', cookieHeader);

    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
  });
});
