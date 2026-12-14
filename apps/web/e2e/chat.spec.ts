import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { Client } from 'pg';

// `playwright.config.ts`'s webServer entries run apps/api/apps/web's own
// `dev` scripts, which each load the repo-root `.env` themselves (see
// apps/api/src/server.ts) — but THIS file runs in Playwright's own Node
// process (not spawned via either `dev` script), so it needs the same load
// to see DATABASE_URL, same relative-path convention as
// apps/api/prisma/seed.ts / prisma.config.ts (adjusted for this file being
// one directory deeper: apps/web/e2e, not apps/api or apps/api/prisma).
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRootEnvFile = path.resolve(here, '..', '..', '..', '.env');
if (existsSync(repoRootEnvFile)) {
  process.loadEnvFile(repoRootEnvFile);
}

const MAILPIT_API = 'http://localhost:8025/api/v1';

/**
 * `AI_PROVIDER=mock`'s one, deterministic, canned reply (see
 * apps/api/src/modules/ai/mockAiProvider.ts) — used for an exact-match
 * assertion on the streamed assistant bubble, not just "it's non-empty".
 */
const MOCK_REPLY = 'Hallo! Dies ist eine simulierte Antwort des Mock-Assistenten zu Testzwecken.';

/**
 * This plan has no self-service signup: `MagicLinkStrategy.requestLink`
 * (apps/api/src/modules/auth/magicLinkStrategy.ts) only ever emails a link
 * for a `User` row that already exists with `status: 'ACTIVE'` — anything
 * else (no row, PENDING, DISABLED) resolves identically and silently (the
 * non-enumeration guarantee), so this test must create that row itself
 * before it can log in at all.
 *
 * Deliberately raw `pg`, not Prisma's generated client: apps/web has no
 * access to apps/api's generated Prisma Client in this pnpm workspace
 * without either duplicating its `prisma generate` output or adding a
 * cross-package dependency that would need its own generate step pointed
 * at apps/api's schema — a small parameterized INSERT against the exact two
 * tables a real signup would populate (`User`, `Membership`) is simpler and
 * just as direct. This is NOT a test-only HTTP endpoint added to apps/api's
 * real surface (which the brief explicitly steers away from) — it's a
 * direct database write from the test's own Node process, same as Prisma
 * would have done, against the same dev database the running API (started
 * by playwright.config.ts's webServer) itself connects to.
 *
 * A `Membership` row is inserted too (for data-shape realism, mirroring
 * what a real onboarding flow would create) even though verified-by-reading
 * `magicLinkStrategy.ts`/`routes.ts`, nothing in the login or conversation
 * path actually queries `Membership` to gate magic-link access — only
 * `User.status === 'ACTIVE'` is checked. `Membership.userId` is `@unique`
 * with no other required fields, so inserting just `(id, userId)` is valid.
 */
async function seedActiveMember(email: string): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error(
      'DATABASE_URL is not set. This must point at the same dev database the ' +
        'running API connects to (see .env.example) — never DATABASE_URL_TEST, ' +
        'which only apps/api\'s own Vitest suite uses.',
    );
  }

  const normalizedEmail = email.trim().toLowerCase();
  const client = new Client({ connectionString });
  await client.connect();
  try {
    // `createdAt`/`updatedAt` have no DB-level default for this column —
    // `@default(now())`/`@updatedAt` in schema.prisma are Prisma Client-side
    // behaviors, applied only when a write goes through that client. A raw
    // SQL INSERT (bypassing Prisma entirely, as this one deliberately does)
    // must supply both explicitly, or Postgres rejects the NOT NULL column.
    const userResult = await client.query<{ id: string }>(
      `INSERT INTO "User" (id, email, role, status, "createdAt", "updatedAt")
       VALUES ($1, $2, 'MEMBER', 'ACTIVE', now(), now()) RETURNING id`,
      [randomUUID(), normalizedEmail],
    );
    const userId = userResult.rows[0]?.id;
    if (!userId) {
      throw new Error(`Failed to insert seed User row for ${normalizedEmail}`);
    }
    await client.query(
      `INSERT INTO "Membership" (id, "userId", "createdAt", "updatedAt") VALUES ($1, $2, now(), now())`,
      [randomUUID(), userId],
    );
  } finally {
    await client.end();
  }
}

interface MailpitMessageSummary {
  ID: string;
  To: { Address: string }[];
}

interface MailpitMessageDetail {
  Text: string;
}

/**
 * Polls Mailpit's real HTTP API (v1.35.1, confirmed directly against a
 * running instance at http://localhost:8025 — not assumed from the brief's
 * sketch) until a message addressed to `email` shows up, then extracts the
 * `/auth/verify?token=...` URL from its plain-text body. A real wait here
 * (via `expect.poll`, not a fixed sleep) is polling an external test
 * dependency's delivery latency, not application/business-logic time, so
 * it's not a violation of this project's "no real clock in tests" rule,
 * which governs application logic — not E2E test plumbing waiting on a
 * real asynchronous mail server.
 */
async function getLatestMagicLinkFor(email: string): Promise<string> {
  const normalizedEmail = email.trim().toLowerCase();
  let found: MailpitMessageSummary | undefined;

  await expect
    .poll(
      async () => {
        const res = await fetch(`${MAILPIT_API}/search?query=${encodeURIComponent(`to:${normalizedEmail}`)}`);
        if (!res.ok) return false;
        const body = (await res.json()) as { messages: MailpitMessageSummary[] };
        found = body.messages.find((message) =>
          message.To.some((to) => to.Address.toLowerCase() === normalizedEmail),
        );
        return found !== undefined;
      },
      { timeout: 10_000, message: `No magic-link email arrived in Mailpit for ${normalizedEmail}` },
    )
    .toBe(true);

  const messageId = found?.ID;
  if (!messageId) {
    throw new Error('Unreachable: expect.poll resolved true without setting `found`.');
  }

  const detailRes = await fetch(`${MAILPIT_API}/message/${messageId}`);
  const detail = (await detailRes.json()) as MailpitMessageDetail;
  const match = /https?:\/\/\S*\/auth\/verify\?token=\S+/.exec(detail.Text);
  if (!match) {
    throw new Error(`Magic-link email body did not contain a /auth/verify URL. Body was:\n${detail.Text}`);
  }
  return match[0];
}

test('member logs in via magic link, sends a message, sees a streamed reply, and can delete the conversation', async ({
  page,
}) => {
  const email = `e2e-${randomUUID()}@test.local`;
  await seedActiveMember(email);

  // Browser console errors/warnings are never printed by Playwright's own
  // reporter — collect them so an "all green" run can't still be hiding a
  // React `act()` warning or some other console.error (this project's
  // CLAUDE.md: "green means clean", not just a passing assertion count).
  const consoleIssues: string[] = [];
  page.on('console', (msg) => {
    const type = msg.type();
    if (type === 'error' || type === 'warning') {
      consoleIssues.push(`[console.${type}] ${msg.text()}`);
    }
  });
  page.on('pageerror', (error) => {
    consoleIssues.push(`[pageerror] ${error.message}`);
  });

  // Deterministic guard against a real regression found while building this
  // test (Task 14, see ChatLayout.tsx's `firstMessageSentRef`/`setTimeout`
  // comment): React StrictMode double-invoking the "send the first message
  // of a brand-new conversation" effect could send the SAME first message
  // twice. Depending on exact timing that bug is not always visible in the
  // final UI state (a dropped/aborted duplicate can look identical to a
  // clean single send by the time assertions run) — counting the actual
  // HTTP requests is the only way to catch it reliably, so this is checked
  // regardless of what the UI ends up showing.
  const streamRequestUrls: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && /\/api\/conversations\/[^/]+\/messages\/stream$/.test(request.url())) {
      streamRequestUrls.push(request.url());
    }
  });

  await page.goto('/login');
  await page.getByLabel(/E-Mail-Adresse/i).fill(email);

  // The magic-link request endpoint is rate-limited per-IP (5 per 15
  // minutes, apps/api/src/modules/auth/rateLimit.ts) and LoginPage
  // deliberately shows the exact same confirmation regardless of outcome
  // (no user-enumeration oracle) — so a 429 here would otherwise surface
  // only as a confusing Mailpit timeout several seconds later. Asserting
  // the actual response status turns that into an immediate, legible
  // failure.
  const magicLinkRequest = page.waitForResponse(
    (res) => res.url().endsWith('/api/auth/magic-link') && res.request().method() === 'POST',
  );
  await page.getByRole('button', { name: /Anmeldelink anfordern/i }).click();
  const magicLinkResponse = await magicLinkRequest;
  expect(
    magicLinkResponse.status(),
    'Expected 202 from POST /api/auth/magic-link — a 429 here means the per-IP rate limit ' +
      '(5 requests / 15 minutes) was already exhausted by earlier runs in this window.',
  ).toBe(202);
  await expect(page.getByText(/Anmeldelink verschickt/i)).toBeVisible();

  const verifyUrl = await getLatestMagicLinkFor(email);
  await page.goto(verifyUrl);
  await page.getByRole('button', { name: /Jetzt anmelden/i }).click();

  // `/assistants/:slug`, not `/assistant/:slug` (apps/web/src/App.tsx) —
  // VerifyPage navigates to `/`, which redirects to the first published
  // assistant's slug (seeded as `dgta-assistant`, apps/api/prisma/seed.ts).
  await expect(page).toHaveURL(/\/assistants\/dgta-assistant$/);

  await page.getByPlaceholder(/Schreibe eine Nachricht/i).fill('Hallo, wer bist du?');
  await page.getByRole('button', { name: /Senden/i }).click();

  await expect(page.getByTestId('assistant-message')).toHaveText(MOCK_REPLY, { timeout: 10_000 });
  // "Kopieren"/"Neu generieren" only enable once the stream has fully
  // settled (MessageComposer.tsx) — waiting for this before deleting avoids
  // a race against the `message.completed` SSE event / history refetch.
  await expect(page.getByRole('button', { name: /Kopieren/i })).toBeEnabled();
  expect(
    streamRequestUrls.length,
    `Expected exactly one POST .../messages/stream request for the first message of this new ` +
      `conversation, got ${streamRequestUrls.length}: ${streamRequestUrls.join(', ')}`,
  ).toBe(1);
  // The user bubble itself must also appear exactly once (the other half
  // of the same regression: a duplicate send also means a duplicate
  // locally-rendered user bubble).
  await expect(page.getByText('Hallo, wer bist du?')).toHaveCount(1);

  await expect(page.getByTestId('conversation-sidebar')).toContainText('Unbenannter Chat');

  // Real flow verified by manual testing (Task 13 review), not the
  // in-page "Bestätigen" button an earlier draft of this test assumed:
  // deleting opens the "Chat-Optionen" menu, and "Löschen" immediately
  // triggers a native `window.confirm(...)` dialog — no second
  // button-click step exists. The handler is registered *before* the click
  // that triggers it, and never throws (an exception here would leave the
  // dialog open and hang the page until timeout).
  let dialogMessage: string | undefined;
  page.once('dialog', (dialog) => {
    dialogMessage = dialog.message();
    void dialog.accept();
  });
  await page.getByRole('button', { name: 'Chat-Optionen' }).click();
  await page.getByRole('menuitem', { name: 'Löschen' }).click();

  await expect.poll(() => dialogMessage).toContain('wirklich löschen?');

  await expect(page.getByTestId('conversation-sidebar')).toContainText('Noch keine Unterhaltungen.');
  await expect(page.getByTestId('conversation-sidebar')).not.toContainText('Unbenannter Chat');

  expect(consoleIssues, `Unexpected browser console errors/warnings:\n${consoleIssues.join('\n')}`).toEqual([]);
});
