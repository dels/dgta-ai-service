import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { normalizeEmail } from '../src/lib/email.js';

const PLACEHOLDER_SYSTEM_PROMPT =
  '[PLACEHOLDER: Original-Systemprompt noch nicht eingefügt — ersetzen vor Produktivbetrieb]';

/**
 * Synthetic, idempotent bootstrap data — no real DGTA branding text, logo,
 * or copy anywhere in this file. Safe to run repeatedly (dev, CI, or a
 * freshly migrated environment): every row is keyed so a re-run updates
 * in place instead of duplicating.
 */
export async function runSeed(prisma: PrismaClient, opts: { adminEmail: string }): Promise<void> {
  // Normalized the same way every login-time lookup normalizes an email
  // (see apps/api/src/lib/email.ts, Task 6) — User.email is a
  // case-sensitive Postgres @unique column, so storing INITIAL_ADMIN_EMAIL
  // verbatim (e.g. mixed-case) here while magic-link requests look it up
  // lowercased would permanently lock the seeded admin out of their own
  // account.
  const adminEmail = normalizeEmail(opts.adminEmail);

  await prisma.user.upsert({
    where: { email: adminEmail },
    update: { role: 'ADMIN', status: 'ACTIVE' },
    create: { email: adminEmail, role: 'ADMIN', status: 'ACTIVE' },
  });

  const assistant = await prisma.assistant.upsert({
    where: { slug: 'dgta-assistant' },
    update: {},
    create: {
      slug: 'dgta-assistant',
      name: '[Platzhalter] DGTA Assistent',
      description:
        '[Platzhalter] Platzhalter-Beschreibung des DGTA Assistenten — synthetische Seed-Daten, keine echten Inhalte.',
    },
  });

  const version = await prisma.assistantVersion.upsert({
    where: { assistantId_versionNumber: { assistantId: assistant.id, versionNumber: 1 } },
    update: {
      status: 'PUBLISHED',
      systemPrompt: PLACEHOLDER_SYSTEM_PROMPT,
      welcomeMessage: '[Platzhalter] Willkommen! Wie kann ich dir heute helfen?',
      conversationStarters: [
        '[Platzhalter] Was kannst du für mich tun?',
        '[Platzhalter] Erkläre mir ein Beispielthema.',
        '[Platzhalter] Fasse das folgende Dokument zusammen.',
      ],
      provider: 'mock',
      model: 'mock-default',
      modelParameters: {},
      maxOutputTokens: 2048,
    },
    create: {
      assistantId: assistant.id,
      versionNumber: 1,
      status: 'PUBLISHED',
      systemPrompt: PLACEHOLDER_SYSTEM_PROMPT,
      welcomeMessage: '[Platzhalter] Willkommen! Wie kann ich dir heute helfen?',
      conversationStarters: [
        '[Platzhalter] Was kannst du für mich tun?',
        '[Platzhalter] Erkläre mir ein Beispielthema.',
        '[Platzhalter] Fasse das folgende Dokument zusammen.',
      ],
      provider: 'mock',
      model: 'mock-default',
      modelParameters: {},
      maxOutputTokens: 2048,
    },
  });

  if (assistant.currentPublishedVersionId !== version.id) {
    await prisma.assistant.update({
      where: { id: assistant.id },
      data: { currentPublishedVersionId: version.id },
    });
  }

  // Deliberately NOT a plain upsert keyed on the (scope, userId) compound unique:
  // Postgres treats NULL "userId" values as distinct from each other in that
  // ordinary unique index, so an upsert's ON CONFLICT(scope, userId) target
  // never matches an existing GLOBAL (userId IS NULL) row — a second runSeed()
  // call would attempt a genuine INSERT, which the hand-added partial unique
  // index "usage_budget_one_global" (see migrations/0001_init) then rejects as
  // a raw unique-violation error instead of a clean no-op. findFirst + create
  // sidesteps that: it never issues an INSERT once a GLOBAL row already exists.
  const existingGlobalBudget = await prisma.usageBudget.findFirst({
    where: { scope: 'GLOBAL', userId: null },
  });
  if (!existingGlobalBudget) {
    await prisma.usageBudget.create({
      data: { scope: 'GLOBAL', userId: null, monthlyLimitMicros: 250_000_000n },
    });
  }

  await prisma.appSettings.upsert({
    where: { id: 'singleton' },
    update: {},
    create: {
      id: 'singleton',
      branding: {
        productName: '[Platzhalter] DGTA AI Assistant',
      },
      usageLimits: {
        globalMonthlyLimitMicros: '250000000',
      },
      privacyNotices: {
        storeNoticeDe:
          '[Platzhalter] Datenschutzhinweis — Inhalt folgt vor Produktivbetrieb.',
      },
      enabledFeatures: {
        oidcLogin: false,
      },
    },
  });
}

// Only run the connect-and-seed flow when this file is executed directly
// (e.g. via `pnpm --filter @dgta/api exec tsx prisma/seed.ts`), not when
// seed.test.ts imports { runSeed } from it — that would otherwise open a
// second, unwanted PrismaClient connection cycle on every test run.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // `pnpm --filter @dgta/api exec tsx prisma/seed.ts` (bin/dev-up's documented
  // "next steps") runs with this package directory as cwd, but the repo's
  // single .env file lives at the repo root — same mismatch as
  // apps/api/prisma.config.ts, same fix: load it explicitly, without
  // overwriting a variable the caller already set inline (e.g.
  // `DATABASE_URL=... pnpm --filter @dgta/api exec tsx prisma/seed.ts`).
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRootEnvFile = path.resolve(here, '..', '..', '..', '.env');
  if (existsSync(repoRootEnvFile)) {
    process.loadEnvFile(repoRootEnvFile);
  }

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL is required to run prisma/seed.ts directly.');
  }
  const adminEmail = process.env.INITIAL_ADMIN_EMAIL;
  if (!adminEmail) {
    throw new Error('INITIAL_ADMIN_EMAIL is required to run prisma/seed.ts directly.');
  }

  const adapter = new PrismaPg({ connectionString });
  const prisma = new PrismaClient({ adapter });

  runSeed(prisma, { adminEmail })
    .then(async () => {
      await prisma.$disconnect();
    })
    .catch(async (error: unknown) => {
      console.error(error);
      await prisma.$disconnect();
      process.exitCode = 1;
    });
}
