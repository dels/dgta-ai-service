import type { PrismaClient } from '@prisma/client';
import type { Clock } from '../../lib/clock.js';
import { generateOpaqueToken, hashToken } from '../../lib/crypto.js';

/**
 * Session lifetime. Hardcoded for Plan 1 — the eventual home for this as an
 * admin-configurable value is `AppSettings.usageLimits`-style JSON (see
 * spec's admin-configurable limits section), not built in this task. Kept
 * as a single named constant so wiring that up later is a one-line change,
 * not a refactor.
 */
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 30; // 30 days

export interface SessionMeta {
  userAgent?: string;
  ip?: string;
}

export interface CreatedSession {
  sessionId: string;
  rawToken: string;
  csrfSecret: string;
  expiresAt: Date;
}

export interface VerifiedSession {
  userId: string;
  sessionId: string;
  csrfSecret: string;
}

/**
 * DB-backed session lifecycle. `rawToken` is the only secret that ever
 * leaves this class (it goes straight into the session cookie); everything
 * persisted is a hash or a derived value. A raw IP address is never
 * persisted either — `meta.ip` is hashed into `Session.ipHash` before the
 * `create()` call returns, consistent with this codebase's privacy-by-design
 * pattern for anything that could otherwise identify a member indirectly.
 */
export class SessionService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly clock: Clock,
  ) {}

  async create(userId: string, meta: SessionMeta): Promise<CreatedSession> {
    const rawToken = generateOpaqueToken();
    const csrfSecret = generateOpaqueToken();
    const now = this.clock.now();
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);

    const session = await this.prisma.session.create({
      data: {
        userId,
        tokenHash: hashToken(rawToken),
        csrfSecret,
        createdAt: now,
        expiresAt,
        lastSeenAt: now,
        ...(meta.userAgent !== undefined ? { userAgent: meta.userAgent } : {}),
        ...(meta.ip !== undefined ? { ipHash: hashToken(meta.ip) } : {}),
      },
    });

    return { sessionId: session.id, rawToken, csrfSecret, expiresAt };
  }

  async verify(rawToken: string): Promise<VerifiedSession | null> {
    const tokenHash = hashToken(rawToken);
    const session = await this.prisma.session.findUnique({ where: { tokenHash } });

    if (!session || session.revokedAt !== null || session.expiresAt <= this.clock.now()) {
      return null;
    }

    await this.prisma.session.update({
      where: { id: session.id },
      data: { lastSeenAt: this.clock.now() },
    });

    return { userId: session.userId, sessionId: session.id, csrfSecret: session.csrfSecret };
  }

  async revoke(sessionId: string): Promise<void> {
    // updateMany (not findUnique+update) so revoking an already-revoked or
    // nonexistent session is a harmless no-op rather than a thrown error —
    // logout must always succeed from the caller's point of view.
    await this.prisma.session.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: this.clock.now() },
    });
  }

  async revokeAllForUser(userId: string): Promise<void> {
    await this.prisma.session.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: this.clock.now() },
    });
  }
}
