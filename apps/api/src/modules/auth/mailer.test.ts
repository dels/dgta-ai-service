import { describe, expect, it } from 'vitest';
import { SmtpMailer } from './mailer.js';

// Configurable, not hardcoded to the .env.example defaults — matches
// compose.yaml's MAILPIT_SMTP_PORT/MAILPIT_UI_PORT env vars, so a dev
// environment that changed those (to avoid a port collision, per this
// project's own convention of using non-default ports) doesn't silently
// fail this test against the wrong Mailpit instance.
const MAILPIT_SMTP_PORT = Number(process.env.MAILPIT_SMTP_PORT ?? 1025);
const MAILPIT_UI_PORT = Number(process.env.MAILPIT_UI_PORT ?? 8025);
const MAILPIT_API = `http://localhost:${MAILPIT_UI_PORT}/api/v1`;

interface MailpitSearchResult {
  messages: Array<{ Subject: string; To: Array<{ Address: string }>; From: { Address: string } }>;
}

/**
 * Real integration test against the Mailpit dev stack (`bin/dev-up` already
 * starts it — see compose.yaml). Per this project's CLAUDE.md ("never
 * report an unexecuted integration as verified"): `SmtpMailer` is not just
 * unit-tested against a mock transport — this sends one real message over
 * real SMTP and then independently confirms delivery through Mailpit's own
 * HTTP API, which only ever sees what actually arrived over the wire.
 *
 * This test assumes Mailpit is reachable at the ports configured in
 * `.env.example` (SMTP 1025, HTTP API 8025) — the same assumption
 * `sessionService.test.ts`/`magicLinkStrategy.test.ts` already make about a
 * reachable test Postgres via `DATABASE_URL_TEST`. There is no fallback
 * mock transport here; if Mailpit isn't running, this test fails loudly
 * rather than silently skipping (consistent with this app's "runnable
 * locally with docker compose" convention).
 */
describe('SmtpMailer (integration against the Mailpit dev stack)', () => {
  it('delivers a real message via SMTP, independently verifiable through Mailpit\'s HTTP API', async () => {
    const mailer = new SmtpMailer({
      smtpHost: 'localhost',
      smtpPort: MAILPIT_SMTP_PORT,
      smtpUser: undefined,
      smtpPassword: undefined,
      smtpFrom: 'no-reply@dgta.example',
    });

    const uniqueSubject = `SmtpMailer integration test ${crypto.randomUUID()}`;
    await mailer.send({
      to: 'integration-test@test.local',
      subject: uniqueSubject,
      html: '<p>Integrationstest</p>',
      text: 'Integrationstest',
    });

    const res = await fetch(`${MAILPIT_API}/search?query=${encodeURIComponent(`subject:"${uniqueSubject}"`)}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as MailpitSearchResult;

    expect(body.messages.length).toBeGreaterThanOrEqual(1);
    const message = body.messages[0]!;
    expect(message.Subject).toBe(uniqueSubject);
    expect(message.From.Address).toBe('no-reply@dgta.example');
    expect(message.To.some((to) => to.Address === 'integration-test@test.local')).toBe(true);
  });
});
