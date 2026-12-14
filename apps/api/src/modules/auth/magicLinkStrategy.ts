import type { PrismaClient } from '@prisma/client';
import type { Clock } from '../../lib/clock.js';
import { generateOpaqueToken, hashToken } from '../../lib/crypto.js';
import { normalizeEmail } from '../../lib/email.js';
import type { AuthStrategy } from './authStrategy.js';
import type { Mailer } from './mailer.js';

/**
 * Magic-link token lifetime ("zeitlich begrenzt" per spec). Hardcoded for
 * Plan 1, same future-admin-config comment as SessionService's
 * SESSION_TTL_MS — not built as an admin setting in this task.
 */
const MAGIC_LINK_TOKEN_TTL_MS = 1000 * 60 * 15; // 15 minutes

export interface MinimalLogger {
  error: (obj: Record<string, unknown>, msg: string) => void;
}

const noopLogger: MinimalLogger = { error: () => undefined };

/**
 * Passwordless login: `requestLink` emails a one-time verify URL to an
 * allow-listed, active member; `verify` consumes it exactly once. No
 * self-registration — a `requestLink` call for an email with no matching
 * `User` row, or a `User` row that isn't `ACTIVE` (e.g. still `PENDING` or
 * `DISABLED`), is indistinguishable from the outside: it always resolves
 * the same way, with no error and no email sent. This is the core
 * no-user-enumeration property the Global Constraints require — see
 * routes.test.ts for the HTTP-level assertion of this (status, body, and
 * headers identical for a known vs. unknown address) and this file's own
 * tests for the mailer-failure case (a known user whose SMTP send fails
 * must still resolve exactly like an unknown user, or the failure mode
 * itself becomes a timing/error oracle).
 */
export class MagicLinkStrategy implements AuthStrategy {
  readonly id = 'magic-link';

  private readonly appUrl: string;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly clock: Clock,
    private readonly mailer: Mailer,
    appUrl: string,
    private readonly logger: MinimalLogger = noopLogger,
  ) {
    // `AppEnv.appUrl` is only `z.url()`-validated (see env.ts) — it may
    // legitimately end in a trailing slash (e.g. `http://localhost:5173/`).
    // Strip it once here so `${this.appUrl}/auth/verify?...` always has
    // exactly one slash, never `//auth/verify` (which a client-side SPA
    // router would most likely fail to match).
    this.appUrl = appUrl.replace(/\/+$/, '');
  }

  async requestLink(email: string): Promise<void> {
    const normalizedEmail = normalizeEmail(email);
    // Always perform the same Prisma lookup regardless of outcome — no
    // short-circuit before hitting the database — so a found vs. not-found
    // address doesn't trivially diverge in latency shape from the very
    // first step.
    const user = await this.prisma.user.findUnique({ where: { email: normalizedEmail } });

    if (!user || user.status !== 'ACTIVE') {
      return;
    }

    const rawToken = generateOpaqueToken();
    const now = this.clock.now();
    const expiresAt = new Date(now.getTime() + MAGIC_LINK_TOKEN_TTL_MS);

    await this.prisma.magicLinkToken.create({
      data: {
        userId: user.id,
        tokenHash: hashToken(rawToken),
        createdAt: now,
        expiresAt,
      },
    });

    const verifyUrl = `${this.appUrl}/auth/verify?token=${rawToken}`;
    try {
      await this.mailer.send({
        to: user.email,
        subject: 'Ihr Anmeldelink für den DGTA AI Assistant',
        html:
          `<p>Klicken Sie auf den folgenden Link, um sich anzumelden. ` +
          `Der Link ist 15 Minuten gültig und nur einmal verwendbar:</p>` +
          `<p><a href="${verifyUrl}">${verifyUrl}</a></p>` +
          `<p>Falls Sie diese Anmeldung nicht angefordert haben, können Sie diese E-Mail ignorieren.</p>`,
        text:
          `Klicken Sie auf den folgenden Link, um sich anzumelden ` +
          `(15 Minuten gültig, nur einmal verwendbar):\n${verifyUrl}\n\n` +
          `Falls Sie diese Anmeldung nicht angefordert haben, können Sie diese E-Mail ignorieren.`,
      });
    } catch {
      // Swallow deliberately: a transport failure for a known, active user
      // must still resolve exactly like the "not found"/"not active" path
      // above — surfacing it (rethrow, or a differently-shaped resolution)
      // would make mail-server downtime an enumeration oracle. Only the
      // email's hash is logged, never the raw address.
      this.logger.error(
        { emailHash: hashToken(normalizedEmail) },
        'Failed to send magic-link email; request still resolves normally to avoid a user-enumeration oracle',
      );
    }
  }

  async verify(rawToken: string): Promise<{ userId: string } | null> {
    const tokenHash = hashToken(rawToken);
    const now = this.clock.now();

    // Atomic consume: the WHERE clause only matches a token that is still
    // unconsumed AND unexpired, so two concurrent verify() calls for the
    // same rawToken can never both succeed — Postgres serializes the two
    // UPDATEs, and only the first to commit affects a row (count === 1);
    // the second matches zero rows (count === 0) because by the time it
    // runs, consumedAt is no longer null.
    const consumeResult = await this.prisma.magicLinkToken.updateMany({
      where: { tokenHash, consumedAt: null, expiresAt: { gt: now } },
      data: { consumedAt: now },
    });

    if (consumeResult.count !== 1) {
      return null;
    }

    const token = await this.prisma.magicLinkToken.findUniqueOrThrow({ where: { tokenHash } });
    const user = await this.prisma.user.findUnique({ where: { id: token.userId } });

    // The token itself is already consumed at this point regardless of what
    // we return below — a disabled-between-request-and-click user's link is
    // correctly dead either way, and it can't be replayed later if the user
    // is re-enabled.
    if (!user || user.status !== 'ACTIVE') {
      return null;
    }

    return { userId: user.id };
  }
}
