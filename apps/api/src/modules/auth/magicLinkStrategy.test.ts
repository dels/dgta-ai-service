import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ManualClock } from '../../lib/clock.js';
import { hashToken } from '../../lib/crypto.js';
import { normalizeEmail } from '../../lib/email.js';
import { getTestPrisma, resetTestDb } from '../../test/testPrisma.js';
import { MagicLinkStrategy } from './magicLinkStrategy.js';
import type { Mailer } from './mailer.js';

/**
 * Extracts the magic-link token from a sent message's plain-text body
 * (`msg.text`, not `msg.html`): the brief's own literal test code matches
 * against `html` with a bare `/http:\/\/\S+/`, which also swallows the
 * closing `">...</a>` of the surrounding `<a href="...">` markup and yields
 * a wrong (too-long) token, so this parses the URL out of `text` instead,
 * and additionally excludes quote/angle-bracket characters defensively.
 */
function extractToken(text: string): string {
  const match = text.match(/http:\/\/[^\s"'<>]+/);
  if (!match) {
    throw new Error(`No verify URL found in mail body: ${text}`);
  }
  return new URL(match[0]).searchParams.get('token')!;
}

function fakeMailer(): { send: ReturnType<typeof vi.fn> } & Mailer {
  return { send: vi.fn().mockResolvedValue(undefined) };
}

let clock: ManualClock;
let mailer: { send: ReturnType<typeof vi.fn> } & Mailer;
let strategy: MagicLinkStrategy;
let email: string;

beforeEach(async () => {
  await resetTestDb();
  clock = new ManualClock(new Date('2026-01-01T00:00:00Z'));
  mailer = fakeMailer();
  strategy = new MagicLinkStrategy(getTestPrisma(), clock, mailer, 'http://localhost:5173');
  email = `u-${crypto.randomUUID()}@test.local`;
  await getTestPrisma().user.create({ data: { email, role: 'MEMBER', status: 'ACTIVE' } });
});

describe('MagicLinkStrategy', () => {
  it('sends an email containing a token link for an allow-listed, active user', async () => {
    await strategy.requestLink(email);
    expect(mailer.send).toHaveBeenCalledTimes(1);
    const [msg] = mailer.send.mock.calls[0] as [{ to: string; html: string; text: string }];
    expect(msg.to).toBe(email);
    expect(msg.html).toContain('http://localhost:5173/auth/verify?token=');
    expect(msg.text).toContain('http://localhost:5173/auth/verify?token=');
  });

  it('builds a single-slash verify URL even when appUrl has a trailing slash', async () => {
    const strategyWithTrailingSlash = new MagicLinkStrategy(
      getTestPrisma(),
      clock,
      mailer,
      'http://localhost:5173/',
    );
    await strategyWithTrailingSlash.requestLink(email);
    const [msg] = mailer.send.mock.calls[0] as [{ text: string }];
    expect(msg.text).toContain('http://localhost:5173/auth/verify?token=');
    expect(msg.text).not.toContain('//auth/verify');
  });

  it('normalizes (lowercases/trims) the email before lookup', async () => {
    await strategy.requestLink(`  ${email.toUpperCase()}  `);
    expect(mailer.send).toHaveBeenCalledTimes(1);
  });

  it('does not send an email for an unknown address, but resolves without error', async () => {
    await expect(strategy.requestLink('nobody@test.local')).resolves.toBeUndefined();
    expect(mailer.send).not.toHaveBeenCalled();
  });

  it('does not send an email for a PENDING (not yet unlocked) user', async () => {
    const pendingEmail = `pending-${crypto.randomUUID()}@test.local`;
    await getTestPrisma().user.create({ data: { email: pendingEmail, role: 'MEMBER', status: 'PENDING' } });
    await strategy.requestLink(pendingEmail);
    expect(mailer.send).not.toHaveBeenCalled();
  });

  it('does not send an email for a DISABLED user', async () => {
    const disabledEmail = `disabled-${crypto.randomUUID()}@test.local`;
    await getTestPrisma().user.create({ data: { email: disabledEmail, role: 'MEMBER', status: 'DISABLED' } });
    await strategy.requestLink(disabledEmail);
    expect(mailer.send).not.toHaveBeenCalled();
  });

  it('does not throw when the mailer rejects for a known, active user (no enumeration oracle via a failed send)', async () => {
    const failingMailer: { send: ReturnType<typeof vi.fn> } & Mailer = {
      send: vi.fn().mockRejectedValue(new Error('SMTP connection refused')),
    };
    const failingStrategy = new MagicLinkStrategy(getTestPrisma(), clock, failingMailer, 'http://localhost:5173');
    await expect(failingStrategy.requestLink(email)).resolves.toBeUndefined();
    expect(failingMailer.send).toHaveBeenCalledTimes(1);
  });

  it('logs a mailer-send failure with only the hashed email, never the raw address (so an SMTP outage is observable server-side without reopening the enumeration oracle)', async () => {
    const failingMailer: { send: ReturnType<typeof vi.fn> } & Mailer = {
      send: vi.fn().mockRejectedValue(new Error('SMTP connection refused')),
    };
    const errorSpy = vi.fn();
    const failingStrategy = new MagicLinkStrategy(getTestPrisma(), clock, failingMailer, 'http://localhost:5173', {
      error: errorSpy,
    });

    await failingStrategy.requestLink(email);

    expect(errorSpy).toHaveBeenCalledTimes(1);
    const loggedPayload = JSON.stringify(errorSpy.mock.calls[0]);
    expect(loggedPayload).toContain(hashToken(normalizeEmail(email)));
    expect(loggedPayload).not.toContain(email);
  });

  it('verify() resolves the correct userId for a valid, unexpired, unconsumed token', async () => {
    await strategy.requestLink(email);
    const [msg] = mailer.send.mock.calls[0] as [{ text: string }];
    const token = extractToken(msg.text);
    const user = await getTestPrisma().user.findUniqueOrThrow({ where: { email } });
    const result = await strategy.verify(token);
    expect(result?.userId).toBe(user.id);
  });

  it('verify() returns null for an already-consumed token', async () => {
    await strategy.requestLink(email);
    const [msg] = mailer.send.mock.calls[0] as [{ text: string }];
    const token = extractToken(msg.text);
    await strategy.verify(token);
    expect(await strategy.verify(token)).toBeNull();
  });

  it('verify() returns null for an expired token', async () => {
    await strategy.requestLink(email);
    const [msg] = mailer.send.mock.calls[0] as [{ text: string }];
    const token = extractToken(msg.text);
    clock.advance(1000 * 60 * 20); // 20 minutes
    expect(await strategy.verify(token)).toBeNull();
  });

  it('verify() returns null for a bogus token', async () => {
    expect(await strategy.verify('not-a-real-token')).toBeNull();
  });

  it('verify() returns null if the user was disabled after the token was issued', async () => {
    await strategy.requestLink(email);
    const [msg] = mailer.send.mock.calls[0] as [{ text: string }];
    const token = extractToken(msg.text);
    await getTestPrisma().user.update({ where: { email }, data: { status: 'DISABLED' } });
    expect(await strategy.verify(token)).toBeNull();
  });

  it('exactly one of several concurrent verify() calls for the same token succeeds (closes the consumption race)', async () => {
    await strategy.requestLink(email);
    const [msg] = mailer.send.mock.calls[0] as [{ text: string }];
    const token = extractToken(msg.text);

    const results = await Promise.all(Array.from({ length: 5 }, () => strategy.verify(token)));
    const successes = results.filter((r) => r !== null);
    expect(successes).toHaveLength(1);
  });
});
