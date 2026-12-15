import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import type { Express, Request, Response } from 'express';
import type { PrismaClient } from '@prisma/client';
import { SseParseError, SseStreamParser, type SseEvent } from '@dgta/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../app.js';
import { ManualClock } from '../../lib/clock.js';
import type { AIProvider, AIRequest, AIStreamEvent } from '../ai/aiProvider.js';
import { MockAIProvider } from '../ai/mockAiProvider.js';
import { fakeMailer, loginViaMagicLink, type CapturingMailer } from '../../test/authTestHelpers.js';
import { testEnv } from '../../test/testEnv.js';
import { getTestPrisma, resetTestDb } from '../../test/testPrisma.js';
import {
  createGenerationRegistry,
  estimateMaxCostMicros,
  handleStreamMessage,
  type GenerationRegistry,
} from './streamService.js';

/**
 * Integration tests for the SSE streaming endpoint — the one test file in this task the brief's
 * own prose flags as "the most likely in this plan to be flaky" (real timing: heartbeats, drain,
 * abort). Per that brief, a raw `http.request` client (`postSse` below) is used for every
 * assertion that needs to observe INCREMENTAL chunks or abort mid-stream — Supertest buffers the
 * whole response and can't do either. A plain `fetch` against the same real `app.listen(0)`
 * instance is used for the handful of assertions that only need a final status code (the
 * early-rejection paths — rate limit, budget, concurrency, cancel's 404 — which never write any
 * SSE bytes at all, see streamService.ts's own ordering comment); Supertest itself isn't used in
 * this file since every request here already needs a real listening port (for the raw SSE client)
 * that Supertest doesn't provide.
 */

const CLOCK_START = new Date('2026-04-01T08:00:00.000Z');

// --- Fixtures -----------------------------------------------------------------------------

async function createPublishedAssistant(
  prisma: PrismaClient,
  slug: string,
  opts: { provider?: string; model?: string } = {},
) {
  const assistant = await prisma.assistant.create({
    data: { slug, name: `Test assistant ${slug}`, description: `Test assistant description for ${slug}` },
  });
  const version = await prisma.assistantVersion.create({
    data: {
      assistantId: assistant.id,
      versionNumber: 1,
      status: 'PUBLISHED',
      systemPrompt: 'You are a helpful test assistant.',
      welcomeMessage: 'Welcome!',
      conversationStarters: [],
      provider: opts.provider ?? 'mock',
      model: opts.model ?? 'mock-default',
      modelParameters: {},
      maxOutputTokens: 256,
    },
  });
  await prisma.assistant.update({ where: { id: assistant.id }, data: { currentPublishedVersionId: version.id } });
  return { assistant, version };
}

async function createMember(prisma: PrismaClient, email: string) {
  return prisma.user.create({ data: { email, role: 'MEMBER', status: 'ACTIVE' } });
}

async function seedGlobalBudget(prisma: PrismaClient, monthlyLimitMicros: bigint): Promise<void> {
  await prisma.usageBudget.create({ data: { scope: 'GLOBAL', monthlyLimitMicros } });
}

/** Wraps an inner `AIProvider`, recording every `AIRequest` it was called with and every
 * `AbortSignal` it was given — used to assert (a) a replay never re-invokes the provider, (b) the
 * conversation history assembled into `AIRequest.messages` is what this task's design decision
 * says it should be, and (c) a disconnect really does abort the signal the provider observed. */
class SpyAIProvider implements AIProvider {
  readonly calls: AIRequest[] = [];
  readonly signals: Array<AbortSignal | undefined> = [];
  readonly id: AIProvider['id'];

  constructor(private readonly inner: AIProvider) {
    this.id = inner.id;
  }

  streamResponse(request: AIRequest, signal?: AbortSignal): AsyncIterable<AIStreamEvent> {
    this.calls.push(request);
    this.signals.push(signal);
    return this.inner.streamResponse(request, signal);
  }
}

/** Wraps an inner `AIProvider` but reports a DIFFERENT `id` — used to simulate a real,
 * non-mock `AIProvider` (e.g. `'openai'`) being wired up for the whole process, without actually
 * depending on the OpenAI SDK/network. Exists only for Fix 1's provider-identity-mismatch tests. */
class RelabeledAIProvider implements AIProvider {
  constructor(
    private readonly inner: AIProvider,
    readonly id: AIProvider['id'],
  ) {}

  streamResponse(request: AIRequest, signal?: AbortSignal): AsyncIterable<AIStreamEvent> {
    return this.inner.streamResponse(request, signal);
  }
}

interface TestContext {
  app: Express;
  server: http.Server;
  port: number;
  prisma: PrismaClient;
  clock: ManualClock;
  mailer: CapturingMailer;
  registry: GenerationRegistry;
  provider: SpyAIProvider;
}

async function setupTestServer(
  opts: { providerDelayMs?: number; script?: AIStreamEvent[]; providerId?: AIProvider['id'] } = {},
): Promise<TestContext> {
  const prisma = getTestPrisma();
  const clock = new ManualClock(CLOCK_START);
  const mailer = fakeMailer();
  const registry = createGenerationRegistry();
  const inner = new MockAIProvider({ delayMs: opts.providerDelayMs ?? 1, ...(opts.script ? { script: opts.script } : {}) });
  const relabeled: AIProvider =
    opts.providerId !== undefined && opts.providerId !== 'mock' ? new RelabeledAIProvider(inner, opts.providerId) : inner;
  const provider = new SpyAIProvider(relabeled);

  const app = createApp({
    env: testEnv(),
    clock,
    prisma,
    mailer,
    aiProvider: provider,
    generationRegistry: registry,
  });

  const server = app.listen(0);
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;

  return { app, server, port, prisma, clock, mailer, registry, provider };
}

async function teardownTestServer(ctx: TestContext): Promise<void> {
  // Wait for every in-flight stream handler to finish settling BEFORE closing the server/returning
  // to the next test's resetTestDb() — otherwise a still-running settle/persist from this test can
  // race the next test's TRUNCATE (a documented root cause of this file's own flakiness risk).
  await ctx.registry.waitForIdle();
  ctx.server.closeAllConnections();
  await new Promise<void>((resolve) => ctx.server.close(() => resolve()));
}

interface SseStreamHandle {
  req: http.ClientRequest;
  events: SseEvent[];
  rawChunks: string[];
  statusCode: Promise<number>;
  finished: Promise<void>;
  waitFor(predicate: (event: SseEvent) => boolean, timeoutMs?: number): Promise<SseEvent>;
}

/** Posts to an SSE endpoint via a raw `http.request` and incrementally parses the response body
 * through `@dgta/shared`'s `SseStreamParser` as chunks arrive — the only way to observe
 * incremental events / abort mid-stream (see this file's own top comment). */
function postSse(opts: { port: number; path: string; body: unknown; cookie: string; csrfToken: string }): SseStreamHandle {
  const events: SseEvent[] = [];
  const rawChunks: string[] = [];
  const parser = new SseStreamParser();
  const waiters: Array<{ predicate: (event: SseEvent) => boolean; resolve: (event: SseEvent) => void }> = [];

  const notifyWaiters = (event: SseEvent): void => {
    for (let i = waiters.length - 1; i >= 0; i--) {
      const waiter = waiters[i]!;
      if (waiter.predicate(event)) {
        waiter.resolve(event);
        waiters.splice(i, 1);
      }
    }
  };

  let resolveStatus!: (code: number) => void;
  const statusCode = new Promise<number>((resolve) => {
    resolveStatus = resolve;
  });

  let resolveFinished!: () => void;
  const finished = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });

  const payload = Buffer.from(JSON.stringify(opts.body));
  const req = http.request({
    host: '127.0.0.1',
    port: opts.port,
    path: opts.path,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': payload.length,
      Cookie: opts.cookie,
      'X-CSRF-Token': opts.csrfToken,
    },
  });

  req.on('response', (res) => {
    resolveStatus(res.statusCode ?? 0);
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => {
      rawChunks.push(chunk);
      let parsed: SseEvent[];
      try {
        parsed = parser.push(chunk);
      } catch (err) {
        parsed = err instanceof SseParseError ? err.partialEvents : [];
      }
      for (const event of parsed) {
        events.push(event);
        notifyWaiters(event);
      }
    });
    res.on('end', resolveFinished);
    res.on('error', resolveFinished);
  });
  req.on('error', resolveFinished);
  req.end(payload);

  return {
    req,
    events,
    rawChunks,
    statusCode,
    finished,
    waitFor(predicate, timeoutMs = 5000) {
      const already = events.find(predicate);
      if (already) {
        return Promise.resolve(already);
      }
      return new Promise<SseEvent>((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === resolveWrapped);
          if (idx !== -1) {
            waiters.splice(idx, 1);
          }
          reject(new Error(`waitFor timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        const resolveWrapped = (event: SseEvent): void => {
          clearTimeout(timer);
          resolve(event);
        };
        waiters.push({ predicate, resolve: resolveWrapped });
      });
    },
  };
}

function isMessageDelta(e: SseEvent): e is Extract<SseEvent, { type: 'message.delta' }> {
  return e.type === 'message.delta';
}

/** Narrows `T | undefined` to `T`, throwing if the value is actually missing — used after an
 * `expect(...).toBeTruthy()` assertion already proved it's present, so Prisma's
 * `exactOptionalPropertyTypes` strictness doesn't require every call site to repeat a non-null
 * assertion. */
function assertDefined<T>(value: T | undefined, message = 'Expected value to be defined'): T {
  if (value === undefined) {
    throw new Error(message);
  }
  return value;
}

/**
 * A minimal, duck-typed `Response` double used ONLY by the "response stream error handling" tests
 * below (Finding 1 + Finding 2 fix pass). Those tests need direct, synchronous control over what
 * `res.write()` returns (to force the backpressure/drain-wait code path deterministically) and the
 * ability to `res.emit('error'/'close', ...)` at the exact moment the test wants to — neither of
 * which a real OS socket/HTTP connection can guarantee on demand. Implements exactly the subset of
 * Express's `Response` that streamService.ts actually touches (see that file:
 * status/setHeader/flushHeaders/write/writableEnded/on/off/end) — nothing more, cast to `Response`
 * at each call site with `as unknown as Response`.
 */
class FakeSseResponse extends EventEmitter {
  writableEnded = false;
  readonly writes: string[] = [];
  readonly headers: Record<string, string> = {};
  statusCode = 0;
  private readonly writeReturnValue: boolean;
  private writeWaiters: Array<() => void> = [];

  constructor(options: { writeReturnValue?: boolean } = {}) {
    super();
    this.writeReturnValue = options.writeReturnValue ?? true;
  }

  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  setHeader(name: string, value: string): this {
    this.headers[name] = value;
    return this;
  }

  flushHeaders(): void {
    // no-op
  }

  write(chunk: string): boolean {
    this.writes.push(chunk);
    const waiters = this.writeWaiters;
    this.writeWaiters = [];
    for (const waiter of waiters) {
      waiter();
    }
    return this.writeReturnValue;
  }

  end(): void {
    this.writableEnded = true;
  }

  /** Resolves once `predicate(this.writes)` is true — event-driven off `write()` calls, not a
   * real-wall-clock poll (same discipline as `postSse`'s own `waitFor` above). */
  async waitForWrite(predicate: (writes: string[]) => boolean, timeoutMs = 5000): Promise<void> {
    if (predicate(this.writes)) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`waitForWrite timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      const check = (): void => {
        if (predicate(this.writes)) {
          clearTimeout(timer);
          resolve();
        } else {
          this.writeWaiters.push(check);
        }
      };
      this.writeWaiters.push(check);
    });
  }
}

interface FakeLogCall {
  level: 'warn' | 'error' | 'info';
  args: unknown[];
}

/** A `req.log`-shaped double (pino-http's real `req.log` is only set up by the full Express
 * middleware chain, which the two tests using `FakeSseResponse` deliberately bypass) — just enough
 * for `req.log?.warn/error/info` call sites in streamService.ts to work and be assertable. */
function createFakeRequest(): { req: Request; logs: FakeLogCall[] } {
  const logs: FakeLogCall[] = [];
  const log = {
    warn: (...args: unknown[]): void => {
      logs.push({ level: 'warn', args });
    },
    error: (...args: unknown[]): void => {
      logs.push({ level: 'error', args });
    },
    info: (...args: unknown[]): void => {
      logs.push({ level: 'info', args });
    },
  };
  return { req: { log } as unknown as Request, logs };
}

/** Awaits `promise`, rejecting instead with a clear message if it doesn't settle within
 * `timeoutMs` — a deterministic, event-driven safety bound (same convention as `postSse`'s own
 * `waitFor` timeout above), never a polling loop. */
async function expectSettlesWithin(promise: Promise<unknown>, timeoutMs: number, what: string): Promise<void> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not settle within ${timeoutMs}ms`)), timeoutMs);
  });
  try {
    await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

beforeEach(async () => {
  await resetTestDb();
});

describe('POST /api/conversations/:id/messages/stream', () => {
  it('streams message.started, one or more message.delta, usage.updated, then message.completed, and persists a COMPLETED assistant Message', async () => {
    const ctx = await setupTestServer();
    try {
      const { assistant, version } = await createPublishedAssistant(ctx.prisma, 'dgta');
      await createMember(ctx.prisma, 'member@example.com');
      await seedGlobalBudget(ctx.prisma, 1_000_000_000n);
      const session = await loginViaMagicLink(ctx.app, ctx.mailer, 'member@example.com');

      const conversation = await ctx.prisma.conversation.create({
        data: { userId: (await ctx.prisma.user.findUniqueOrThrow({ where: { email: 'member@example.com' } })).id, assistantId: assistant.id, assistantVersionId: version.id },
      });

      const stream = postSse({
        port: ctx.port,
        path: `/api/conversations/${conversation.id}/messages/stream`,
        body: { content: 'Hallo, wie geht es dir?', idempotencyKey: randomUUID() },
        cookie: session.cookieHeader,
        csrfToken: session.csrfToken,
      });

      await stream.finished;

      expect(await stream.statusCode).toBe(200);
      const types = stream.events.map((e) => e.type);
      expect(types[0]).toBe('message.started');
      expect(types.filter((t) => t === 'message.delta').length).toBeGreaterThan(0);
      expect(types.at(-2)).toBe('usage.updated');
      expect(types.at(-1)).toBe('message.completed');

      const started = stream.events.find((e) => e.type === 'message.started');
      expect(started?.type).toBe('message.started');
      const maybeMessageId = started && started.type === 'message.started' ? started.data.messageId : undefined;
      expect(maybeMessageId).toBeTruthy();
      const messageId = assertDefined(maybeMessageId);

      const completed = stream.events.find((e) => e.type === 'message.completed');
      expect(completed?.type).toBe('message.completed');
      const completedContent =
        completed && completed.type === 'message.completed' ? completed.data.content : undefined;
      expect(completedContent).toBeTruthy();

      const persisted = await ctx.prisma.message.findUnique({ where: { id: messageId } });
      expect(persisted).not.toBeNull();
      expect(persisted?.role).toBe('ASSISTANT');
      expect(persisted?.status).toBe('COMPLETED');
      expect(persisted?.content).toBe(completedContent);

      const userMessage = await ctx.prisma.message.findFirst({ where: { conversationId: conversation.id, role: 'USER' } });
      expect(userMessage?.content).toBe('Hallo, wie geht es dir?');

      const generation = await ctx.prisma.generation.findUniqueOrThrow({ where: { id: messageId } });
      expect(generation.status).toBe('COMPLETED');

      const reservation = await ctx.prisma.usageReservation.findUniqueOrThrow({ where: { generationId: messageId } });
      expect(reservation.status).toBe('RELEASED');

      expect(ctx.provider.calls).toHaveLength(1);
      // A normal completion must never look like a disconnect: the signal the provider observed
      // must stay un-aborted end to end.
      expect(ctx.provider.signals[0]?.aborted).toBe(false);
    } finally {
      await teardownTestServer(ctx);
    }
  });

  it('assembles AIRequest.messages from persisted conversation history on a second message', async () => {
    const ctx = await setupTestServer();
    try {
      const { assistant, version } = await createPublishedAssistant(ctx.prisma, 'dgta');
      await createMember(ctx.prisma, 'member2@example.com');
      await seedGlobalBudget(ctx.prisma, 1_000_000_000n);
      const session = await loginViaMagicLink(ctx.app, ctx.mailer, 'member2@example.com');
      const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email: 'member2@example.com' } });
      const conversation = await ctx.prisma.conversation.create({
        data: { userId: user.id, assistantId: assistant.id, assistantVersionId: version.id },
      });

      const first = postSse({
        port: ctx.port,
        path: `/api/conversations/${conversation.id}/messages/stream`,
        body: { content: 'Erste Nachricht', idempotencyKey: randomUUID() },
        cookie: session.cookieHeader,
        csrfToken: session.csrfToken,
      });
      await first.finished;
      ctx.clock.advance(1000);

      const second = postSse({
        port: ctx.port,
        path: `/api/conversations/${conversation.id}/messages/stream`,
        body: { content: 'Zweite Nachricht', idempotencyKey: randomUUID() },
        cookie: session.cookieHeader,
        csrfToken: session.csrfToken,
      });
      await second.finished;

      expect(ctx.provider.calls).toHaveLength(2);
      const secondRequest = ctx.provider.calls[1]!;
      expect(secondRequest.messages.at(-1)).toEqual({ role: 'user', content: 'Zweite Nachricht' });
      expect(secondRequest.messages.some((m) => m.role === 'user' && m.content === 'Erste Nachricht')).toBe(true);
      expect(secondRequest.messages.some((m) => m.role === 'assistant')).toBe(true);
    } finally {
      await teardownTestServer(ctx);
    }
  });

  it('replaying the same idempotencyKey for the same conversation returns the original completed message without calling the AI provider again', async () => {
    const ctx = await setupTestServer();
    try {
      const { assistant, version } = await createPublishedAssistant(ctx.prisma, 'dgta');
      await createMember(ctx.prisma, 'replay@example.com');
      await seedGlobalBudget(ctx.prisma, 1_000_000_000n);
      const session = await loginViaMagicLink(ctx.app, ctx.mailer, 'replay@example.com');
      const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email: 'replay@example.com' } });
      const conversation = await ctx.prisma.conversation.create({
        data: { userId: user.id, assistantId: assistant.id, assistantVersionId: version.id },
      });
      const idempotencyKey = randomUUID();

      const first = postSse({
        port: ctx.port,
        path: `/api/conversations/${conversation.id}/messages/stream`,
        body: { content: 'Replay mich', idempotencyKey },
        cookie: session.cookieHeader,
        csrfToken: session.csrfToken,
      });
      await first.finished;
      const firstCompleted = first.events.find((e) => e.type === 'message.completed');
      expect(firstCompleted?.type).toBe('message.completed');
      const firstContent = firstCompleted && firstCompleted.type === 'message.completed' ? firstCompleted.data.content : undefined;

      ctx.clock.advance(1000);

      const second = postSse({
        port: ctx.port,
        path: `/api/conversations/${conversation.id}/messages/stream`,
        body: { content: 'Replay mich', idempotencyKey },
        cookie: session.cookieHeader,
        csrfToken: session.csrfToken,
      });
      await second.finished;

      expect(await second.statusCode).toBe(200);
      const secondCompleted = second.events.find((e) => e.type === 'message.completed');
      expect(secondCompleted?.type).toBe('message.completed');
      const secondContent =
        secondCompleted && secondCompleted.type === 'message.completed' ? secondCompleted.data.content : undefined;
      expect(secondContent).toBe(firstContent);

      // The provider must NOT have been called a second time — the defining property of replay.
      expect(ctx.provider.calls).toHaveLength(1);

      // Only one user Message and one assistant Message exist — the replay must not have
      // persisted a second copy of either.
      const userMessages = await ctx.prisma.message.findMany({ where: { conversationId: conversation.id, role: 'USER' } });
      expect(userMessages).toHaveLength(1);
      const assistantMessages = await ctx.prisma.message.findMany({
        where: { conversationId: conversation.id, role: 'ASSISTANT' },
      });
      expect(assistantMessages).toHaveLength(1);
    } finally {
      await teardownTestServer(ctx);
    }
  });

  it('rejects a second concurrent stream request on the same conversation with 409', async () => {
    const ctx = await setupTestServer({ providerDelayMs: 100 });
    try {
      const { assistant, version } = await createPublishedAssistant(ctx.prisma, 'dgta');
      await createMember(ctx.prisma, 'concurrent@example.com');
      await seedGlobalBudget(ctx.prisma, 1_000_000_000n);
      const session = await loginViaMagicLink(ctx.app, ctx.mailer, 'concurrent@example.com');
      const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email: 'concurrent@example.com' } });
      const conversation = await ctx.prisma.conversation.create({
        data: { userId: user.id, assistantId: assistant.id, assistantVersionId: version.id },
      });

      const first = postSse({
        port: ctx.port,
        path: `/api/conversations/${conversation.id}/messages/stream`,
        body: { content: 'Erste, langsame Anfrage', idempotencyKey: randomUUID() },
        cookie: session.cookieHeader,
        csrfToken: session.csrfToken,
      });
      // Wait until the first request has actually won its reservation/claim and started
      // streaming before firing the second — otherwise the second request could race the first
      // one's own reservation and the test would be asserting the wrong rejection path.
      await first.waitFor((e) => e.type === 'message.started');

      const second = postSse({
        port: ctx.port,
        path: `/api/conversations/${conversation.id}/messages/stream`,
        body: { content: 'Zweite, gleichzeitige Anfrage', idempotencyKey: randomUUID() },
        cookie: session.cookieHeader,
        csrfToken: session.csrfToken,
      });
      await second.finished;
      expect(await second.statusCode).toBe(409);

      await first.finished;
      expect(await first.statusCode).toBe(200);
    } finally {
      await teardownTestServer(ctx);
    }
  });

  it('rejects with 429 when the member rate limit is exceeded', async () => {
    const ctx = await setupTestServer();
    try {
      const { assistant, version } = await createPublishedAssistant(ctx.prisma, 'dgta');
      await createMember(ctx.prisma, 'ratelimited@example.com');
      await seedGlobalBudget(ctx.prisma, 1_000_000_000n);
      const session = await loginViaMagicLink(ctx.app, ctx.mailer, 'ratelimited@example.com');
      const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email: 'ratelimited@example.com' } });
      const conversation = await ctx.prisma.conversation.create({
        data: { userId: user.id, assistantId: assistant.id, assistantVersionId: version.id },
      });

      // Seed 5 already-COMPLETED Generations in the current minute window (PER_MINUTE_LIMIT is a
      // hardcoded 5, per init.md §11) — COMPLETED, not RESERVED/RUNNING, so these don't collide
      // with the partial-unique-index "one active generation per conversation" guard (a different
      // conversationId per row sidesteps it entirely regardless).
      for (let i = 0; i < 5; i++) {
        const other = await ctx.prisma.conversation.create({
          data: { userId: user.id, assistantId: assistant.id, assistantVersionId: version.id },
        });
        await ctx.prisma.generation.create({
          data: {
            userId: user.id,
            conversationId: other.id,
            assistantVersionId: version.id,
            idempotencyKey: randomUUID(),
            provider: 'mock',
            model: 'mock-default',
            status: 'COMPLETED',
            reservedAmountMicros: 0n,
            createdAt: ctx.clock.now(),
          },
        });
      }

      const res = await fetch(`http://127.0.0.1:${ctx.port}/api/conversations/${conversation.id}/messages/stream`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: session.cookieHeader,
          'X-CSRF-Token': session.csrfToken,
        },
        body: JSON.stringify({ content: 'Zu viele Anfragen', idempotencyKey: randomUUID() }),
      });
      expect(res.status).toBe(429);
      expect(res.headers.get('retry-after')).toBeTruthy();
      expect(ctx.provider.calls).toHaveLength(0);
    } finally {
      await teardownTestServer(ctx);
    }
  });

  it('rejects with 402 Payment Required (RFC 9457 problem-details) when the budget is exceeded', async () => {
    const ctx = await setupTestServer();
    try {
      const { assistant, version } = await createPublishedAssistant(ctx.prisma, 'dgta');
      await createMember(ctx.prisma, 'nobudget@example.com');
      // A tiny global budget, PLUS a real ModelPrice row (so the estimate is nonzero — the mock
      // provider's own estimate is 0 micros when no ModelPrice row exists, specifically so a
      // real/non-mock-provider misconfiguration can't silently reserve 0 and bypass the budget —
      // see streamService.ts's own doc comment on this).
      await seedGlobalBudget(ctx.prisma, 1n);
      await ctx.prisma.modelPrice.create({
        data: {
          provider: 'mock',
          model: 'mock-default',
          inputPricePerMillionMicros: 1_000_000n,
          outputPricePerMillionMicros: 1_000_000n,
          validFrom: new Date('2020-01-01T00:00:00.000Z'),
        },
      });
      const session = await loginViaMagicLink(ctx.app, ctx.mailer, 'nobudget@example.com');
      const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email: 'nobudget@example.com' } });
      const conversation = await ctx.prisma.conversation.create({
        data: { userId: user.id, assistantId: assistant.id, assistantVersionId: version.id },
      });

      const res = await fetch(`http://127.0.0.1:${ctx.port}/api/conversations/${conversation.id}/messages/stream`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: session.cookieHeader,
          'X-CSRF-Token': session.csrfToken,
        },
        body: JSON.stringify({ content: 'Das wird zu teuer', idempotencyKey: randomUUID() }),
      });
      expect(res.status).toBe(402);
      const body: unknown = await res.json();
      expect(body).toMatchObject({ status: 402 });
      expect(ctx.provider.calls).toHaveLength(0);
    } finally {
      await teardownTestServer(ctx);
    }
  });

  it('a temporary conversation (isTemporary: true) never writes a Message row, uses the client-sent history, and still creates a content-free Generation row', async () => {
    const ctx = await setupTestServer();
    try {
      const { assistant, version } = await createPublishedAssistant(ctx.prisma, 'dgta');
      await createMember(ctx.prisma, 'temporary@example.com');
      await seedGlobalBudget(ctx.prisma, 1_000_000_000n);
      const session = await loginViaMagicLink(ctx.app, ctx.mailer, 'temporary@example.com');
      const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email: 'temporary@example.com' } });
      const conversation = await ctx.prisma.conversation.create({
        data: { userId: user.id, assistantId: assistant.id, assistantVersionId: version.id, isTemporary: true },
      });

      const stream = postSse({
        port: ctx.port,
        path: `/api/conversations/${conversation.id}/messages/stream`,
        body: {
          content: 'Temporäre Frage',
          idempotencyKey: randomUUID(),
          history: [
            { role: 'user', content: 'Frühere Frage aus dem Client' },
            { role: 'assistant', content: 'Frühere Antwort aus dem Client' },
          ],
        },
        cookie: session.cookieHeader,
        csrfToken: session.csrfToken,
      });
      await stream.finished;

      expect(await stream.statusCode).toBe(200);
      const completed = stream.events.find((e) => e.type === 'message.completed');
      expect(completed?.type).toBe('message.completed');

      expect(await ctx.prisma.message.count({ where: { conversationId: conversation.id } })).toBe(0);

      expect(ctx.provider.calls).toHaveLength(1);
      const sentMessages = ctx.provider.calls[0]!.messages;
      expect(sentMessages[0]).toEqual({ role: 'user', content: 'Frühere Frage aus dem Client' });
      expect(sentMessages[1]).toEqual({ role: 'assistant', content: 'Frühere Antwort aus dem Client' });
      expect(sentMessages.at(-1)).toEqual({ role: 'user', content: 'Temporäre Frage' });

      const generations = await ctx.prisma.generation.findMany({ where: { conversationId: conversation.id } });
      expect(generations).toHaveLength(1);
      expect(generations[0]?.status).toBe('COMPLETED');
    } finally {
      await teardownTestServer(ctx);
    }
  });
});

describe('POST /api/conversations/:id/cancel', () => {
  it('aborting an in-flight generation stops the stream with a message.cancelled event, stores the partial content with status CANCELLED, and releases the reservation', async () => {
    const ctx = await setupTestServer({
      script: [
        { type: 'started' },
        { type: 'delta', text: 'Teil eins ' },
        { type: 'delta', text: 'Teil zwei ' },
        { type: 'delta', text: 'Teil drei ' },
        { type: 'delta', text: 'Teil vier ' },
        {
          type: 'completed',
          content: 'Teil eins Teil zwei Teil drei Teil vier ',
          usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 4 },
        },
      ],
      providerDelayMs: 150,
    });
    try {
      const { assistant, version } = await createPublishedAssistant(ctx.prisma, 'dgta');
      await createMember(ctx.prisma, 'cancel@example.com');
      await seedGlobalBudget(ctx.prisma, 1_000_000_000n);
      const session = await loginViaMagicLink(ctx.app, ctx.mailer, 'cancel@example.com');
      const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email: 'cancel@example.com' } });
      const conversation = await ctx.prisma.conversation.create({
        data: { userId: user.id, assistantId: assistant.id, assistantVersionId: version.id },
      });

      const stream = postSse({
        port: ctx.port,
        path: `/api/conversations/${conversation.id}/messages/stream`,
        body: { content: 'Bitte abbrechen', idempotencyKey: randomUUID() },
        cookie: session.cookieHeader,
        csrfToken: session.csrfToken,
      });

      await stream.waitFor(isMessageDelta);

      const cancelRes = await fetch(`http://127.0.0.1:${ctx.port}/api/conversations/${conversation.id}/cancel`, {
        method: 'POST',
        headers: { Cookie: session.cookieHeader, 'X-CSRF-Token': session.csrfToken, 'Content-Type': 'application/json' },
      });
      expect(cancelRes.status).toBe(202);

      await stream.finished;

      expect(stream.events.at(-1)?.type).toBe('message.cancelled');
      expect(stream.events.some((e) => e.type === 'message.completed')).toBe(false);

      const cancelledEvent = stream.events.at(-1);
      const maybeMessageId =
        cancelledEvent && cancelledEvent.type === 'message.cancelled' ? cancelledEvent.data.messageId : undefined;
      expect(maybeMessageId).toBeTruthy();
      const messageId = assertDefined(maybeMessageId);

      const message = await ctx.prisma.message.findUnique({ where: { id: messageId } });
      expect(message?.status).toBe('CANCELLED');
      expect(message?.content.length).toBeGreaterThan(0);
      expect(message?.content).not.toBe('Teil eins Teil zwei Teil drei Teil vier ');

      const generation = await ctx.prisma.generation.findUniqueOrThrow({ where: { id: messageId } });
      expect(generation.status).toBe('CANCELLED');

      const reservation = await ctx.prisma.usageReservation.findUniqueOrThrow({ where: { generationId: messageId } });
      expect(reservation.status).toBe('RELEASED');
    } finally {
      await teardownTestServer(ctx);
    }
  });

  it('responds 404 when there is no active generation for the conversation', async () => {
    const ctx = await setupTestServer();
    try {
      const { assistant, version } = await createPublishedAssistant(ctx.prisma, 'dgta');
      await createMember(ctx.prisma, 'nothingtocancel@example.com');
      const session = await loginViaMagicLink(ctx.app, ctx.mailer, 'nothingtocancel@example.com');
      const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email: 'nothingtocancel@example.com' } });
      const conversation = await ctx.prisma.conversation.create({
        data: { userId: user.id, assistantId: assistant.id, assistantVersionId: version.id },
      });

      const res = await fetch(`http://127.0.0.1:${ctx.port}/api/conversations/${conversation.id}/cancel`, {
        method: 'POST',
        headers: { Cookie: session.cookieHeader, 'X-CSRF-Token': session.csrfToken, 'Content-Type': 'application/json' },
      });
      expect(res.status).toBe(404);
    } finally {
      await teardownTestServer(ctx);
    }
  });
});

describe('disconnect handling', () => {
  it('when the client aborts the HTTP request mid-stream, the provider request is also aborted and the generation is settled as CANCELLED', async () => {
    const ctx = await setupTestServer({ providerDelayMs: 150 });
    try {
      const { assistant, version } = await createPublishedAssistant(ctx.prisma, 'dgta');
      await createMember(ctx.prisma, 'disconnect@example.com');
      await seedGlobalBudget(ctx.prisma, 1_000_000_000n);
      const session = await loginViaMagicLink(ctx.app, ctx.mailer, 'disconnect@example.com');
      const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email: 'disconnect@example.com' } });
      const conversation = await ctx.prisma.conversation.create({
        data: { userId: user.id, assistantId: assistant.id, assistantVersionId: version.id },
      });

      const stream = postSse({
        port: ctx.port,
        path: `/api/conversations/${conversation.id}/messages/stream`,
        body: { content: 'Verbindung wird getrennt', idempotencyKey: randomUUID() },
        cookie: session.cookieHeader,
        csrfToken: session.csrfToken,
      });

      await stream.waitFor(isMessageDelta);
      stream.req.destroy();

      // Deterministic, not a timing-based poll: waits for the server-side handler's own tracked
      // promise to actually finish (settle + persist), not an arbitrary wall-clock delay.
      await ctx.registry.waitForIdle();

      const generation = await ctx.prisma.generation.findFirstOrThrow({ where: { conversationId: conversation.id } });
      expect(generation.status).toBe('CANCELLED');

      const reservation = await ctx.prisma.usageReservation.findUniqueOrThrow({ where: { generationId: generation.id } });
      expect(reservation.status).toBe('RELEASED');

      const message = await ctx.prisma.message.findUnique({ where: { id: generation.id } });
      expect(message?.status).toBe('CANCELLED');

      expect(ctx.provider.signals).toHaveLength(1);
      expect(ctx.provider.signals[0]?.aborted).toBe(true);
    } finally {
      await teardownTestServer(ctx);
    }
  });
});

describe('response stream error handling (fix pass: res.on("error") process-crash guard)', () => {
  it('a socket-level res "error" mid-stream does not crash the process and settles the generation as CANCELLED', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);
    const registry = createGenerationRegistry();
    const inner = new MockAIProvider({ delayMs: 5 });
    const provider = new SpyAIProvider(inner);

    const { assistant, version } = await createPublishedAssistant(prisma, 'dgta-res-error');
    await createMember(prisma, 'reserror@example.com');
    await seedGlobalBudget(prisma, 1_000_000_000n);
    const user = await prisma.user.findUniqueOrThrow({ where: { email: 'reserror@example.com' } });
    const conversation = await prisma.conversation.create({
      data: { userId: user.id, assistantId: assistant.id, assistantVersionId: version.id },
    });

    const res = new FakeSseResponse();
    const { req, logs } = createFakeRequest();

    // Deliberately not awaited yet — this is the long-lived SSE handler promise, same as the
    // `task`/`registry.trackInFlight(task)` pattern routes.ts uses in production.
    const promise = handleStreamMessage(
      { prisma, clock, aiProvider: provider, registry },
      {
        req,
        res: res as unknown as Response,
        userId: user.id,
        conversation,
        body: { content: 'Verbindung bricht mitten im Stream ab', idempotencyKey: randomUUID() },
      },
    );
    registry.trackInFlight(promise);

    // Wait for at least one real delta frame — i.e. the stream is actively in flight — before
    // simulating the socket error, same timing discipline as the disconnect-handling test above.
    await res.waitForWrite((writes) => writes.some((w) => w.includes('event: message.delta')));

    // Simulate a genuine socket-level write error (ECONNRESET/EPIPE/etc.) arriving ASYNCHRONOUSLY,
    // exactly as Node's real `http.ServerResponse` would deliver it — NOT a synchronous throw from
    // `.write()`. Before the fix, nothing in this module ever called `res.on('error', ...)`, so an
    // event emitted with zero listeners would make Node's EventEmitter throw — this `emit()` call
    // itself is where that would have happened (uncaught, since nothing here guards it externally
    // either), proving directly that a listener is now registered rather than inferring it
    // indirectly.
    res.emit('error', new Error('ECONNRESET'));

    // The core assertion: the handler's promise must settle (not reject, not hang, and critically
    // not escape as an unhandled exception from the `res.emit('error', ...)` call above).
    await expect(promise).resolves.toBeUndefined();

    expect(res.writableEnded).toBe(true);
    // The provider must have observed the abort — same signal-based proof the disconnect test above uses.
    expect(provider.signals[0]?.aborted).toBe(true);
    // Logged (not silently swallowed), consistent with this module's existing logging conventions.
    expect(logs.some((l) => l.level === 'warn')).toBe(true);

    const generation = await prisma.generation.findFirstOrThrow({ where: { conversationId: conversation.id } });
    expect(generation.status).toBe('CANCELLED');

    const reservation = await prisma.usageReservation.findUniqueOrThrow({ where: { generationId: generation.id } });
    expect(reservation.status).toBe('RELEASED');

    const message = await prisma.message.findUnique({ where: { id: generation.id } });
    expect(message?.status).toBe('CANCELLED');

    await registry.waitForIdle();
  });
});

describe('idempotency replay disconnect handling (fix pass: Finding 2)', () => {
  it('a client disconnecting mid-replay while backpressured settles the handler promise instead of hanging forever', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);
    const registry = createGenerationRegistry();
    const inner = new MockAIProvider({ delayMs: 5 });
    const provider = new SpyAIProvider(inner);

    const { assistant, version } = await createPublishedAssistant(prisma, 'dgta-replay-disc');
    await createMember(prisma, 'replaydisc@example.com');
    const user = await prisma.user.findUniqueOrThrow({ where: { email: 'replaydisc@example.com' } });
    const conversation = await prisma.conversation.create({
      data: { userId: user.id, assistantId: assistant.id, assistantVersionId: version.id },
    });

    // A pre-existing COMPLETED generation + its stored assistant Message — exactly the invariant
    // (`Message.id === Generation.id`) `streamStoredReplay` relies on to recover content, seeded
    // directly rather than via a real first request, since only the REPLAY path is under test here.
    const idempotencyKey = randomUUID();
    const generation = await prisma.generation.create({
      data: {
        userId: user.id,
        conversationId: conversation.id,
        assistantVersionId: version.id,
        idempotencyKey,
        provider: 'mock',
        model: 'mock-default',
        status: 'COMPLETED',
        reservedAmountMicros: 0n,
        inputTokens: 3,
        outputTokens: 7,
        createdAt: clock.now(),
      },
    });
    await prisma.message.create({
      data: {
        id: generation.id,
        conversationId: conversation.id,
        role: 'ASSISTANT',
        content: 'Gespeicherte frühere Antwort',
        status: 'COMPLETED',
        createdAt: clock.now(),
      },
    });

    // `write()` always reports backpressure (`false`) and this fake NEVER emits `'drain'` on its
    // own — the only way `streamStoredReplay`'s drain-wait can ever resolve is via a REAL,
    // wired-up `AbortController` reacting to the disconnect below. Before the fix, the function
    // wired a throwaway, never-aborted `AbortController` into that wait, so this would hang
    // forever.
    const res = new FakeSseResponse({ writeReturnValue: false });
    const { req } = createFakeRequest();

    const promise = handleStreamMessage(
      { prisma, clock, aiProvider: provider, registry },
      {
        req,
        res: res as unknown as Response,
        userId: user.id,
        conversation,
        body: { content: 'Replay mich erneut', idempotencyKey },
      },
    );
    registry.trackInFlight(promise);

    // Wait until the replay has actually started writing (backpressured on its very first frame)
    // before simulating the disconnect.
    await res.waitForWrite((writes) => writes.some((w) => w.includes('event: message.started')));

    res.emit('close');

    const TIMEOUT_MS = 2000;
    await expectSettlesWithin(promise, TIMEOUT_MS, 'handleStreamMessage (idempotency replay)');
    await expectSettlesWithin(registry.waitForIdle(), TIMEOUT_MS, 'registry.waitForIdle()');

    expect(res.writableEnded).toBe(true);
    // The defining property of a replay: the AI provider is never touched.
    expect(provider.calls).toHaveLength(0);
  });
});

describe('conversation ownership (IDOR): a different member must get 404, not 403 (Fix 5 of the final whole-branch review, docs/decisions.md)', () => {
  it("POST /:id/messages/stream 404s for another member's conversation, without ever invoking the AI provider or creating a Generation", async () => {
    const ctx = await setupTestServer();
    try {
      const { assistant, version } = await createPublishedAssistant(ctx.prisma, 'dgta-idor-stream');
      await createMember(ctx.prisma, 'idor-owner@example.com');
      await createMember(ctx.prisma, 'idor-attacker@example.com');
      await seedGlobalBudget(ctx.prisma, 1_000_000_000n);
      const attacker = await loginViaMagicLink(ctx.app, ctx.mailer, 'idor-attacker@example.com');
      const ownerUser = await ctx.prisma.user.findUniqueOrThrow({ where: { email: 'idor-owner@example.com' } });
      const conversation = await ctx.prisma.conversation.create({
        data: { userId: ownerUser.id, assistantId: assistant.id, assistantVersionId: version.id },
      });

      const res = await fetch(`http://127.0.0.1:${ctx.port}/api/conversations/${conversation.id}/messages/stream`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: attacker.cookieHeader,
          'X-CSRF-Token': attacker.csrfToken,
        },
        body: JSON.stringify({ content: 'Versuchter Zugriff auf fremde Unterhaltung', idempotencyKey: randomUUID() }),
      });

      expect(res.status).toBe(404);
      expect(res.headers.get('content-type')).toMatch(/application\/problem\+json/);
      expect(ctx.provider.calls).toHaveLength(0);
      expect(await ctx.prisma.generation.count({ where: { conversationId: conversation.id } })).toBe(0);
      expect(await ctx.prisma.message.count({ where: { conversationId: conversation.id } })).toBe(0);
    } finally {
      await teardownTestServer(ctx);
    }
  });

  it("POST /:id/cancel 404s for another member's conversation and has zero effect — the owner's own in-flight stream still completes normally", async () => {
    const ctx = await setupTestServer({ providerDelayMs: 150 });
    try {
      const { assistant, version } = await createPublishedAssistant(ctx.prisma, 'dgta-idor-cancel');
      await createMember(ctx.prisma, 'idor-cancel-owner@example.com');
      await createMember(ctx.prisma, 'idor-cancel-attacker@example.com');
      await seedGlobalBudget(ctx.prisma, 1_000_000_000n);
      const owner = await loginViaMagicLink(ctx.app, ctx.mailer, 'idor-cancel-owner@example.com');
      const attacker = await loginViaMagicLink(ctx.app, ctx.mailer, 'idor-cancel-attacker@example.com');
      const ownerUser = await ctx.prisma.user.findUniqueOrThrow({ where: { email: 'idor-cancel-owner@example.com' } });
      const conversation = await ctx.prisma.conversation.create({
        data: { userId: ownerUser.id, assistantId: assistant.id, assistantVersionId: version.id },
      });

      const stream = postSse({
        port: ctx.port,
        path: `/api/conversations/${conversation.id}/messages/stream`,
        body: { content: 'Eine langsame, legitime Anfrage', idempotencyKey: randomUUID() },
        cookie: owner.cookieHeader,
        csrfToken: owner.csrfToken,
      });
      await stream.waitFor(isMessageDelta);

      const attackerCancelRes = await fetch(`http://127.0.0.1:${ctx.port}/api/conversations/${conversation.id}/cancel`, {
        method: 'POST',
        headers: { Cookie: attacker.cookieHeader, 'X-CSRF-Token': attacker.csrfToken, 'Content-Type': 'application/json' },
      });
      expect(attackerCancelRes.status).toBe(404);

      // The defining property: the attacker's 404 must have had ZERO effect — the owner's own
      // in-flight stream completes exactly as if the attacker's request never happened, rather
      // than merely returning the right status code while still cancelling it underneath.
      await stream.finished;
      expect(await stream.statusCode).toBe(200);
      expect(stream.events.some((e) => e.type === 'message.completed')).toBe(true);
      expect(stream.events.some((e) => e.type === 'message.cancelled')).toBe(false);

      const generation = await ctx.prisma.generation.findFirstOrThrow({ where: { conversationId: conversation.id } });
      expect(generation.status).toBe('COMPLETED');
    } finally {
      await teardownTestServer(ctx);
    }
  });
});

describe('GenerationRegistry.abortAll (Fix 4: ordinary shutdown must actually drain in-flight generations)', () => {
  it('aborts every currently-registered AbortController', () => {
    const registry = createGenerationRegistry();
    const a = new AbortController();
    const b = new AbortController();
    registry.register('gen-a', a);
    registry.register('gen-b', b);

    expect(a.signal.aborted).toBe(false);
    expect(b.signal.aborted).toBe(false);

    registry.abortAll();

    expect(a.signal.aborted).toBe(true);
    expect(b.signal.aborted).toBe(true);
  });

  it('is a no-op when nothing is registered', () => {
    const registry = createGenerationRegistry();
    expect(() => registry.abortAll()).not.toThrow();
  });

  it('aborts a generation registered AFTER abortAll() has already run — a late-arriving request (e.g. mid-reserveBudget when shutdown started) must not stream on un-aborted', () => {
    const registry = createGenerationRegistry();
    registry.abortAll(); // Nothing registered yet — simulates shutdown starting before this request reached register().

    const lateController = new AbortController();
    expect(lateController.signal.aborted).toBe(false);
    registry.register('late-gen', lateController);

    expect(lateController.signal.aborted).toBe(true);
  });
});

describe('AI provider identity guard (Fix 1: assistantVersion.provider must match the wired AIProvider.id)', () => {
  it('rejects with 500 and reserves nothing when the assistant is seeded for "mock" but the real wired provider reports a different id', async () => {
    // A real GLOBAL budget row IS seeded here (unlike the other early-rejection tests) — this
    // assistant is seeded for 'mock', so estimateMaxCostMicros takes its zero-cost 'mock' branch
    // regardless of whether the guard runs, and reserveBudget would otherwise succeed cleanly.
    // Without this, a missing GLOBAL budget row would make the request fail for an unrelated
    // reason, which would make this test pass even without the real guard in place — not a valid
    // discrimination (confirmed empirically: see the final report's revert-and-rerun check).
    const ctx = await setupTestServer({ providerId: 'openai' });
    try {
      const { assistant, version } = await createPublishedAssistant(ctx.prisma, 'provider-mismatch');
      await createMember(ctx.prisma, 'mismatch@example.com');
      await seedGlobalBudget(ctx.prisma, 1_000_000_000n);
      const session = await loginViaMagicLink(ctx.app, ctx.mailer, 'mismatch@example.com');
      const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email: 'mismatch@example.com' } });
      const conversation = await ctx.prisma.conversation.create({
        data: { userId: user.id, assistantId: assistant.id, assistantVersionId: version.id },
      });

      const res = await fetch(`http://127.0.0.1:${ctx.port}/api/conversations/${conversation.id}/messages/stream`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: session.cookieHeader,
          'X-CSRF-Token': session.csrfToken,
        },
        body: JSON.stringify({ content: 'Das sollte nie laufen', idempotencyKey: randomUUID() }),
      });

      expect(res.status).toBe(500);
      // Failed CLOSED: the real provider must never have been invoked, and nothing was reserved.
      expect(ctx.provider.calls).toHaveLength(0);
      expect(await ctx.prisma.generation.count({ where: { conversationId: conversation.id } })).toBe(0);
      expect(await ctx.prisma.usageReservation.count()).toBe(0);
    } finally {
      await teardownTestServer(ctx);
    }
  });

  it('proceeds normally when assistantVersion.provider matches the wired AIProvider.id, even for a non-mock provider', async () => {
    const ctx = await setupTestServer({ providerId: 'openai' });
    try {
      const { assistant, version } = await createPublishedAssistant(ctx.prisma, 'provider-match', {
        provider: 'openai',
        model: 'openai-test-model',
      });
      await createMember(ctx.prisma, 'match@example.com');
      await seedGlobalBudget(ctx.prisma, 1_000_000_000n);
      await ctx.prisma.modelPrice.create({
        data: {
          provider: 'openai',
          model: 'openai-test-model',
          inputPricePerMillionMicros: 1_000_000n,
          outputPricePerMillionMicros: 1_000_000n,
          validFrom: new Date('2020-01-01T00:00:00.000Z'),
        },
      });
      const session = await loginViaMagicLink(ctx.app, ctx.mailer, 'match@example.com');
      const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email: 'match@example.com' } });
      const conversation = await ctx.prisma.conversation.create({
        data: { userId: user.id, assistantId: assistant.id, assistantVersionId: version.id },
      });

      const stream = postSse({
        port: ctx.port,
        path: `/api/conversations/${conversation.id}/messages/stream`,
        body: { content: 'Das sollte normal laufen', idempotencyKey: randomUUID() },
        cookie: session.cookieHeader,
        csrfToken: session.csrfToken,
      });
      await stream.finished;

      expect(await stream.statusCode).toBe(200);
      expect(stream.events.some((e) => e.type === 'message.completed')).toBe(true);
      expect(ctx.provider.calls).toHaveLength(1);

      const generation = await ctx.prisma.generation.findFirstOrThrow({ where: { conversationId: conversation.id } });
      expect(generation.status).toBe('COMPLETED');
    } finally {
      await teardownTestServer(ctx);
    }
  });
});

describe('usage settlement when the provider reports no usage (Fix 2: undefined, never laundered into zero)', () => {
  it('conservatively charges the full reservation, records null token counts, logs a warning, and still writes message.completed with no usage.updated frame', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);
    const registry = createGenerationRegistry();
    // A ModelPrice row for 'mock' makes the reservation NONZERO — proving the conservative full
    // charge actually happened, rather than coincidentally matching an already-zero reservation
    // (which would prove nothing; see the Fix 2 discrimination check in the final report).
    await prisma.modelPrice.create({
      data: {
        provider: 'mock',
        model: 'mock-default',
        inputPricePerMillionMicros: 1_000_000n,
        outputPricePerMillionMicros: 1_000_000n,
        validFrom: new Date('2020-01-01T00:00:00.000Z'),
      },
    });
    // Script's terminal 'completed' event carries no `usage` field at all — simulating the OpenAI
    // Responses API's documented-as-possible "terminal event with no usage data" edge case
    // (openAiProvider.ts's mapUsage now returns `undefined` for this, never an all-zero object).
    const inner = new MockAIProvider({
      delayMs: 1,
      script: [{ type: 'started' }, { type: 'delta', text: 'Teilantwort' }, { type: 'completed', content: 'Teilantwort' }],
    });
    const provider = new SpyAIProvider(inner);

    const { assistant, version } = await createPublishedAssistant(prisma, 'no-usage');
    await createMember(prisma, 'nousage@example.com');
    await seedGlobalBudget(prisma, 1_000_000_000n);
    const user = await prisma.user.findUniqueOrThrow({ where: { email: 'nousage@example.com' } });
    const conversation = await prisma.conversation.create({
      data: { userId: user.id, assistantId: assistant.id, assistantVersionId: version.id },
    });

    const res = new FakeSseResponse();
    const { req, logs } = createFakeRequest();

    const promise = handleStreamMessage(
      { prisma, clock, aiProvider: provider, registry },
      {
        req,
        res: res as unknown as Response,
        userId: user.id,
        conversation,
        body: { content: 'Wie viele Token wurden verbraucht?', idempotencyKey: randomUUID() },
      },
    );
    registry.trackInFlight(promise);

    await expect(promise).resolves.toBeUndefined();
    await registry.waitForIdle();

    expect(logs.some((l) => l.level === 'warn')).toBe(true);
    expect(res.writes.some((w) => w.includes('event: message.completed'))).toBe(true);
    expect(res.writes.some((w) => w.includes('event: usage.updated'))).toBe(false);

    const generation = await prisma.generation.findFirstOrThrow({ where: { conversationId: conversation.id } });
    expect(generation.status).toBe('COMPLETED');
    expect(generation.inputTokens).toBeNull();
    expect(generation.outputTokens).toBeNull();
    expect(generation.cachedInputTokens).toBeNull();
    // The conservative-charge discrimination: the full reservation was charged, not a laundered
    // zero. reservedAmountMicros is nonzero because of the ModelPrice row seeded above.
    expect(generation.reservedAmountMicros).toBeGreaterThan(0n);
    expect(generation.estimatedCostMicros).toBe(generation.reservedAmountMicros);
  });
});

describe('estimateMaxCostMicros', () => {
  it('returns 0 for the mock provider when no ModelPrice row is configured', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);

    const result = await estimateMaxCostMicros(prisma, clock, {
      provider: 'mock',
      model: 'mock-default',
      systemPrompt: 'x'.repeat(100),
      messages: [{ content: 'y'.repeat(100) }],
      maxOutputTokens: 1000,
    });

    expect(result).toBe(0n);
  });

  it('fails closed (throws) for a NON-mock provider with no ModelPrice row configured — never silently reserves 0 for a real, money-spending provider', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);

    await expect(
      estimateMaxCostMicros(prisma, clock, {
        provider: 'openai',
        model: 'gpt-real',
        systemPrompt: 'x',
        messages: [{ content: 'y' }],
        maxOutputTokens: 1000,
      }),
    ).rejects.toThrow(/pricing/i);
  });

  it('computes a ceiling-rounded, conservative estimate from the current ModelPrice row', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);
    await prisma.modelPrice.create({
      data: {
        provider: 'mock',
        model: 'priced',
        inputPricePerMillionMicros: 2_000_000n,
        outputPricePerMillionMicros: 4_000_000n,
        validFrom: new Date('2020-01-01T00:00:00.000Z'),
      },
    });

    // systemPrompt (4 chars) + message (4 chars) = 8 chars -> ceil(8/4) = 2 estimated input tokens.
    // inputCost = ceil(2 * 2_000_000 / 1_000_000) = ceil(4_000_000/1_000_000) = 4.
    // outputCost = ceil(10 * 4_000_000 / 1_000_000) = ceil(40_000_000/1_000_000) = 40.
    const result = await estimateMaxCostMicros(prisma, clock, {
      provider: 'mock',
      model: 'priced',
      systemPrompt: 'abcd',
      messages: [{ content: 'efgh' }],
      maxOutputTokens: 10,
    });

    expect(result).toBe(44n);
  });

  it('rounds the input-token estimate UP (ceiling), never down, for a non-multiple-of-4 character count', async () => {
    const prisma = getTestPrisma();
    const clock = new ManualClock(CLOCK_START);
    await prisma.modelPrice.create({
      data: {
        provider: 'mock',
        model: 'priced-odd',
        inputPricePerMillionMicros: 1_000_000n,
        outputPricePerMillionMicros: 0n,
        validFrom: new Date('2020-01-01T00:00:00.000Z'),
      },
    });

    // 5 chars -> ceil(5/4) = 2 tokens (not 1, which a floor/truncating division would give).
    const result = await estimateMaxCostMicros(prisma, clock, {
      provider: 'mock',
      model: 'priced-odd',
      systemPrompt: '',
      messages: [{ content: 'abcde' }],
      maxOutputTokens: 0,
    });

    expect(result).toBe(2n);
  });
});
