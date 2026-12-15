import { once } from 'node:events';
import type { Conversation, PrismaClient } from '@prisma/client';
import { encodeSseEvent, type SendMessage, type SseEvent } from '@dgta/shared';
import type { Request, Response } from 'express';
import type { Clock } from '../../lib/clock.js';
import { ProblemDetailsError } from '../../lib/errors.js';
import type { AIProvider, AIRequest, AIStreamEvent } from '../ai/aiProvider.js';
import { GenerationAlreadySettledError, reserveBudget, settleGeneration } from '../usage/budgetService.js';
import { checkRateLimit } from '../usage/rateLimitService.js';

/**
 * The streaming integration layer: ties Task 9 (conversation ownership), Task 10 (the
 * `AIProvider` contract), Task 11 (budget reservation/settlement + rate limiting), and Task 5
 * (the `SseEvent` wire protocol) together behind `POST /:id/messages/stream` and
 * `POST /:id/cancel`. See routes.ts for the two route handlers; everything below is pure-ish
 * logic operating directly on `req`/`res` (kept together with the Express types rather than
 * behind an abstraction, since this module's whole job is producing/observing HTTP streaming
 * behavior — res.write/res.on('close')/backpressure — not something worth hiding).
 *
 * Deliberate design decisions this module makes that neither the brief nor earlier tasks fully
 * specified:
 *
 * 1. `message.started`'s `messageId` (and every other SSE event's `messageId`) IS the
 *    `Generation.id` — reused directly as the assistant reply's message identifier. The
 *    assistant's `Message` row (persisted at completion/cancellation, never for a temporary
 *    conversation) is created with an EXPLICIT `id: generationId`, not Prisma's default `uuid()`.
 *    This avoids minting a placeholder empty `Message` row before any content exists, AND is what
 *    makes a `COMPLETED`-idempotency-replay's stored-result lookup trivial: `Message.id ===
 *    Generation.id`, so `prisma.message.findUnique({ where: { id: generationId } })` finds it
 *    directly — there is no other link between the two tables (`Message` has no
 *    `generationId` column).
 * 2. `AIStreamEvent.error` → `SseEvent` `error`: the provider's own `code`/`message` are NEVER
 *    forwarded verbatim to the client — `message` may be in English and may contain
 *    provider-internal detail, and the Global Constraint on UI copy requires every member-facing
 *    string to be German. `mapProviderErrorToSse` below maps each of the three `code`s to a fixed
 *    German title/detail pair instead; the original `code`/`message` are logged server-side only
 *    (`req.log`), same posture as `problemDetailsMiddleware`'s generic-500 behavior.
 * 3. Message sourcing: for a non-temporary conversation, the member's own turn is persisted
 *    (`role: USER`, `status: COMPLETED`) once this request has WON the atomic claim below (see
 *    decision 4) — never earlier, so a rejected/duplicate request never leaves an orphaned
 *    `Message` row — and `AIRequest.messages` is built from every prior persisted `Message` row
 *    (`createdAt asc`) plus this new turn. A client-supplied `body.history` is IGNORED for a
 *    non-temporary conversation (the DB is the one authoritative source once persistence exists
 *    at all) — never 400s on it being present, since a well-behaved client may send it
 *    defensively regardless of `isTemporary`. For a TEMPORARY conversation, no `Message` row is
 *    EVER written (Global Constraint: temporary-chat privacy) — `AIRequest.messages` is built
 *    entirely from `body.history` (the client's own resend) plus the new turn.
 * 4. Idempotency has TWO layers, not one: (a) a lightweight pre-check (`findFirst` on
 *    `(conversationId, idempotencyKey, userId)`) BEFORE touching `checkRateLimit`/`reserveBudget`
 *    at all — a `COMPLETED` non-temporary replay streams the stored result without calling the AI
 *    provider or re-spending budget/rate-limit allowance; anything else found (including a
 *    `COMPLETED` generation belonging to a TEMPORARY conversation — see its own note below) is a
 *    409 conflict. (b) an ATOMIC CLAIM (`generation.updateMany({ where: { id, userId, status:
 *    'RESERVED' }, data: { status: 'RUNNING', ... } })`) immediately after `reserveBudget`
 *    returns — `reserveBudget`'s OWN internal idempotency handling (Task 11) can hand two
 *    genuinely-concurrent duplicate requests (e.g. a client double-click, both racing past layer
 *    (a) before either had inserted a row yet) the SAME `generationId`, in ANY status; without
 *    this second claim, both requests would then stream, settle, and persist independently
 *    against the same `Generation`/`Message` id — a double-settle (caught, see decision 5) and,
 *    worse, two independent HTTP responses racing to write the "same" content. The claim's
 *    `WHERE status: 'RESERVED'` makes exactly one of them win; the loser gets a 409, same as
 *    layer (a)'s conflict case.
 *    **A known, documented brief-vs-implementation gap**: with the spec's
 *    `maxConcurrentGenerationsPerMember: 1` default, the task-12 brief's own "rejects a second
 *    concurrent stream request ... with 409 ... mapped from reserveBudget's 'concurrent_generation'
 *    rejection" scenario in practice surfaces as `member_concurrency_limit` instead (the
 *    member-concurrency check runs, and rejects, before the per-conversation partial-unique-index
 *    insert is ever attempted) — both map to the same HTTP 409, so the externally-observable
 *    behavior the brief's test describes is correct, but the INTERNAL rejection reason differs
    * from what the brief's prose literally names. Documented here and in the test file, not
 *    "fixed" by weakening the concurrency limit, which would be a real regression.
 * 5. `settleGeneration`'s `GenerationAlreadySettledError`: caught and logged-then-ignored
 *    (`req.log.info`, never `.error`) — a legitimate, benign outcome of an explicit `/cancel`
 *    request and this handler's own disconnect-detected abort racing each other for the SAME
 *    generation. Whichever call reaches `settleGeneration` second finds the reservation already
 *    `RELEASED` and has nothing useful left to do; by construction (the atomic claim in decision
 *    4), this is the ONLY way two settle attempts for the same generation can ever happen in this
 *    module, so treating it as a no-op here can't silently mask some other double-settle bug.
 *
 * **Known Plan-1 limitation (documented, not fixed — flagged as a Plan 3 follow-up)**: the
 * `GenerationRegistry` below is a transient, in-process `Map<generationId, AbortController>` — the
 * brief's own text explicitly sanctions this (not the kind of durable state the Global
 * Constraints forbid: losing it on a crash/restart just means an in-flight generation is cleaned
 * up later by its own eventual settlement/timeout rather than cleanly cancelled). If this API
 * ever runs as more than one process/instance, a `/cancel` request can land on a DIFFERENT
 * instance than the one actually running the stream, and has no way to reach across processes to
 * abort it — Plan 3's follow-up is Postgres `LISTEN`/`NOTIFY` instead of this in-process map.
 * Relatedly: a process CRASH mid-stream leaves that generation's `Generation`/`UsageReservation`
 * rows `RUNNING`/`OPEN` forever — no sweeper/reaper job exists in this plan to reconcile an
 * orphaned reservation, so (combined with the spec's `maxConcurrentGenerationsPerMember: 1`
 * default) a member whose single in-flight generation is orphaned this way is locked out of
 * starting a new one until an operator manually intervenes. Flagged as a real, open gap — not
 * addressed by this task, and intentionally NOT fixed by Fix 4 of the final whole-branch review
 * (docs/decisions.md), which only covers the different, fully-recoverable case of an ORDINARY,
 * controlled shutdown (SIGTERM, `tsx watch`'s reload, Ctrl-C): `GenerationRegistry.abortAll()`
 * (above) plus `gracefulShutdown.ts` awaiting `waitForIdle()` now ensures every in-flight
 * generation is actually aborted and settled/persisted BEFORE the process exits in that case, so
 * it no longer needs the crash-only reaper at all.
 */

// --- Rate limit / concurrency constants -------------------------------------------------------

/**
 * Spec defaults (init.md §11: "5 Nachrichten pro Minute" / "50 ... pro Tag" / "500 ... pro
 * Monat" / "1 gleichzeitige Generierung pro Mitglied") — hardcoded for Plan 1, same
 * future-admin-config comment pattern already used for the session/magic-link token TTLs
 * (Tasks 4/6): a later plan may move these into `AppSettings` once an admin UI exists to edit
 * them.
 */
const PER_MINUTE_LIMIT = 5;
const PER_DAY_LIMIT = 50;
const PER_MONTH_LIMIT = 500;
export const MAX_CONCURRENT_GENERATIONS_PER_MEMBER = 1;

/** How often a `: ping` comment line is written to keep an idle SSE connection (and any
 * intermediary proxy/load balancer's own idle timeout) alive. */
const HEARTBEAT_INTERVAL_MS = 15_000;

const MICROS_PER_UNIT = 1_000_000n;

// --- Generation registry (transient, in-process — see module doc comment) ---------------------

export interface GenerationRegistry {
  register(generationId: string, controller: AbortController): void;
  get(generationId: string): AbortController | undefined;
  unregister(generationId: string): void;
  /** Fire-and-forget route handlers register their own top-level promise here (see routes.ts) so
   * a caller — chiefly a test's `afterEach` — can `await waitForIdle()` before e.g. `resetTestDb()`,
   * which would otherwise race a generation's still-in-flight settle/persist work from a
   * previous test (a documented flakiness root-cause this task was specifically warned about). */
  trackInFlight(promise: Promise<unknown>): void;
  waitForIdle(): Promise<void>;
  /**
   * Aborts every currently-registered `AbortController` — used by `gracefulShutdown.ts` so an
   * ordinary, controlled shutdown (SIGTERM, `tsx watch`'s reload, Ctrl-C) actually drains
   * in-flight generations instead of leaving them `RUNNING` forever once the drain timeout force-
   * closes the HTTP connections out from under them (Fix 4 of the final whole-branch review,
   * docs/decisions.md). Deliberately NOT the same thing as the orphan-generation-reaper gap
   * tracked in docs/follow-ups.md for an actual process *crash* — that gap is about a case this
   * process has no chance to react to at all; this method only covers the case where the process
   * DOES get a chance (a clean shutdown) and previously didn't take it.
   */
  abortAll(): void;
  /**
   * Count of currently in-flight generations (`inFlight`'s size — not `controllers`', which can
   * briefly include a registered-but-not-yet-tracked generation; see `trackInFlight`'s own call
   * site in routes.ts for why those two collections aren't always in lockstep). Added for Phase
   * 2's blue-green deploy (see
   * docs/superpowers/specs/2026-12-15-blue-green-deploy-and-monitoring-design.md): a VOLUNTARY
   * deploy chooses *when* to retire the old slot, unlike an unplanned SIGTERM — so instead of
   * immediately aborting every in-flight generation (this registry's existing `abortAll()`
   * behavior, an accepted trade-off for an ORDINARY unplanned shutdown per
   * docs/follow-ups.md's "Operational consequence of Fix 4"), the deploy script polls this count
   * on the OLD slot via `/health/live` and waits for it to reach 0 (bounded by a timeout) before
   * stopping it — so a deploy no longer cancels and fully charges every member mid-reply.
   */
  activeCount(): number;
}

export function createGenerationRegistry(): GenerationRegistry {
  const controllers = new Map<string, AbortController>();
  const inFlight = new Set<Promise<unknown>>();
  // Set true by abortAll() and never reset: once a shutdown has started aborting everything this
  // registry knows about, a generation that registers AFTER that point (e.g. a request that was
  // already mid-`reserveBudget`/mid-claim when SIGTERM arrived, and only reaches `register()`
  // afterward) must be aborted immediately too — otherwise it streams on, un-aborted, past the
  // drain timeout, and orphans exactly the way this registry's `abortAll()` exists to prevent.
  // `waitForIdle()` alone does NOT catch this: the generation's promise is only tracked (via
  // `trackInFlight`, from routes.ts) once the request reaches that call — a request still inside
  // an earlier await (e.g. `getConversationForUser`) when `waitForIdle()` takes its snapshot isn't
  // in it yet, so `waitForIdle()` can resolve before that request's eventual `register()` call
  // even happens, missing this flag's abort-on-register entirely for that specific window. Without
  // this flag at all, a generation that DOES get tracked before shutdown would wait for a FULL,
  // un-aborted generation to finish on its own, which for a real AI provider can easily outlast
  // the drain timeout — this flag exists for that case, not as a complete fix for every window.
  let aborting = false;

  return {
    register(generationId, controller) {
      controllers.set(generationId, controller);
      if (aborting) {
        controller.abort();
      }
    },
    get(generationId) {
      return controllers.get(generationId);
    },
    unregister(generationId) {
      controllers.delete(generationId);
    },
    trackInFlight(promise) {
      const settled: Promise<unknown> = promise.catch(() => undefined).finally(() => {
        inFlight.delete(settled);
      });
      inFlight.add(settled);
    },
    async waitForIdle() {
      // A single snapshot-and-await would miss a promise added to `inFlight` AFTER this starts
      // (e.g. a request still inside an earlier await, like `getConversationForUser`, when this is
      // first called) — loop until the set is genuinely empty, re-snapshotting each pass. Bounded
      // by the caller's own timeout (see gracefulShutdown.ts's race against its drain timer), not
      // by anything in here.
      while (inFlight.size > 0) {
        await Promise.allSettled([...inFlight]);
      }
    },
    abortAll() {
      aborting = true;
      for (const controller of controllers.values()) {
        controller.abort();
      }
    },
    activeCount() {
      return inFlight.size;
    },
  };
}

// --- Cost estimation (reservation-time only — see budgetService.ts for the actual-cost logic) --

/** Ceiling integer division for bigints. Used ONLY for the conservative RESERVATION-time cost
 * estimate below — the opposite rounding direction from `settleGeneration`'s floor division at
 * ACTUAL-cost time, deliberately: a reservation must never UNDER-estimate what might be spent,
 * while a final settlement rounding down is the already-documented conservative direction for
 * that side (see budgetService.ts). */
function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) {
    return 0n;
  }
  return (numerator + denominator - 1n) / denominator;
}

async function findCurrentModelPrice(prisma: PrismaClient, clock: Clock, provider: string, model: string) {
  const now = clock.now();
  return prisma.modelPrice.findFirst({
    where: { provider, model, validFrom: { lte: now }, OR: [{ validTo: null }, { validTo: { gt: now } }] },
    orderBy: { validFrom: 'desc' },
  });
}

/**
 * Conservative pre-reservation cost estimate: `assistantVersion.maxOutputTokens` at the current
 * `ModelPrice`'s output rate, plus a simple `totalInputChars / 4` token-count heuristic (not a
 * real tokenizer — this only needs to be conservative enough for a RESERVATION ceiling, the real
 * charge at settlement time comes from the provider's own reported token counts) at the regular
 * (non-cached) input rate — assuming no caching discount is the conservative direction here too.
 *
 * No `ModelPrice` row configured for a NON-mock provider is treated as a deployment
 * misconfiguration and fails closed (500) — silently reserving 0 micros for a real,
 * money-spending provider would be a live budget bypass, which this app's CLAUDE.md explicitly
 * forbids ("Do not replace a missing security decision with an insecure default"). The `mock`
 * provider is the one deliberate exception: it never calls a real paid API (Global Constraint:
 * no paid API calls in this plan), so a cost of 0 for it is accurate, not a bypass — and no
 * `ModelPrice` row is seeded for it anywhere in this plan (`apps/api/prisma/seed.ts` seeds none at
 * all), so this exception is also what keeps local dev/test (the default `AI_PROVIDER=mock`)
 * working without an extra seed step.
 */
export async function estimateMaxCostMicros(
  prisma: PrismaClient,
  clock: Clock,
  params: {
    provider: string;
    model: string;
    systemPrompt: string;
    messages: Array<{ content: string }>;
    maxOutputTokens: number;
  },
): Promise<bigint> {
  const price = await findCurrentModelPrice(prisma, clock, params.provider, params.model);
  if (!price) {
    if (params.provider === 'mock') {
      return 0n;
    }
    throw new ProblemDetailsError({
      status: 500,
      title: 'Internal Server Error',
      detail: 'No pricing is configured for this assistant.',
    });
  }

  const totalInputChars =
    params.systemPrompt.length + params.messages.reduce((sum, m) => sum + m.content.length, 0);
  const estimatedInputTokens = BigInt(Math.ceil(totalInputChars / 4));

  const inputCost = ceilDiv(estimatedInputTokens * price.inputPricePerMillionMicros, MICROS_PER_UNIT);
  const outputCost = ceilDiv(BigInt(params.maxOutputTokens) * price.outputPricePerMillionMicros, MICROS_PER_UNIT);
  return inputCost + outputCost;
}

// --- SSE wire helpers -----------------------------------------------------------------------

function writeSseHeaders(res: Response): void {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
}

/** A live connection guard returned by {@link guardSseConnection}. */
interface ConnectionGuard {
  /** True once a client disconnect OR a socket-level `res` error has been detected. Callers check
   * this before writing any further SSE frame — see both call sites below. */
  isDisconnected(): boolean;
  /** Removes the listeners this guard registered. Must be called exactly once, AFTER the final
   * `res.end()` of the caller's handler (see the lifetime discipline note on each call site —
   * removing it any earlier can make a disconnect landing in a later finalize window invisible). */
  release(): void;
}

/**
 * Registers `res.on('close', ...)` AND `res.on('error', ...)` once, up front, before any SSE byte
 * is written — shared by both SSE write paths in this module (the main streaming handler and the
 * idempotency-replay path), closing two independent review findings on Task 12:
 *
 * - `res.on('close', ...)`: fires when the RESPONSE side closes; combined with `!res.writableEnded`
 *   (false only if WE already called `res.end()` ourselves, i.e. a normal finish), this reliably
 *   distinguishes "the client actually went away" from "we finished and closed normally" (see the
 *   original comment on this logic, kept at the main streaming call site, for why `req.on('close')`
 *   alone is NOT a reliable substitute).
 * - `res.on('error', ...)`: `http.ServerResponse` is a Writable stream — a genuine socket-level
 *   error (ECONNRESET, EPIPE, a client that vanishes mid-write) surfaces as an ASYNC `'error'`
 *   event, not a synchronous throw from `.write()`. Node's EventEmitter throws if an `'error'` event
 *   has zero listeners, and because this can happen from inside the heartbeat's bare `setInterval`
 *   callback — outside any of this module's own try/catch stacks — an unhandled one would crash the
 *   ENTIRE process, taking down every other member's in-flight SSE connection along with it. This
 *   listener is the fix: log it, then treat it exactly like a detected disconnect (abort `controller`,
 *   stop writing further frames, let the caller's promise settle cleanly) instead of letting it
 *   escalate.
 *
 * Both branches converge on the same `onDisconnect` handling so there is exactly one place that
 * decides what "the connection is gone" means, rather than two slightly different ones.
 */
function guardSseConnection(req: Request, res: Response, controller: AbortController): ConnectionGuard {
  let disconnected = false;

  const onDisconnect = (): void => {
    if (!res.writableEnded) {
      disconnected = true;
      controller.abort();
    }
  };
  const onClose = (): void => onDisconnect();
  const onError = (err: unknown): void => {
    req.log?.warn({ err }, 'SSE response stream errored (treating as a client disconnect)');
    onDisconnect();
  };

  res.on('close', onClose);
  res.on('error', onError);

  return {
    isDisconnected: () => disconnected,
    release: () => {
      res.off('close', onClose);
      res.off('error', onError);
    },
  };
}

/**
 * Writes one SSE frame, honoring backpressure: if `res.write` returns `false`, awaits the
 * `'drain'` event before returning — `signal` bounds that wait so a dead/backpressured
 * connection whose `'drain'` will never fire (the client vanished) can't hang this handler
 * forever (Task 10's own inactivity timer does NOT run while an AI provider generator is
 * suspended at a `yield` awaiting its consumer, so nothing else would ever un-stick this).
 * Deliberately does NOT itself check `signal.aborted` before writing — the final `message.cancelled`
 * frame must still be written even though the signal is, by definition, already aborted by the
 * time that branch runs.
 */
async function writeSseFrame(res: Response, event: SseEvent, signal: AbortSignal): Promise<void> {
  if (res.writableEnded) {
    return;
  }
  const ok = res.write(encodeSseEvent(event));
  if (!ok && !res.writableEnded) {
    try {
      await once(res, 'drain', { signal });
    } catch {
      // Either `signal` aborted while we were waiting, or the response itself errored — either
      // way, stop waiting. The caller re-checks `signal.aborted`/`res.writableEnded` afterward.
    }
  }
}

/** Fixed German title/detail pairs for a provider-reported error — see module doc comment,
 * decision 2: the provider's own `code`/`message` are never forwarded to the client. */
function mapProviderErrorToSse(code: Extract<AIStreamEvent, { type: 'error' }>['code']): SseEvent {
  const titles: Record<string, string> = {
    rate_limited: 'Der KI-Dienst ist überlastet',
    timeout: 'Zeitüberschreitung beim KI-Dienst',
    provider_error: 'Fehler beim KI-Dienst',
  };
  return {
    type: 'error',
    data: {
      title: titles[code] ?? 'Fehler beim KI-Dienst',
      detail: 'Bitte versuchen Sie es später erneut.',
    },
  };
}

const UNEXPECTED_END_SSE_ERROR: SseEvent = {
  type: 'error',
  data: { title: 'Fehler beim KI-Dienst', detail: 'Bitte versuchen Sie es später erneut.' },
};

const GENERIC_SSE_ERROR: SseEvent = {
  type: 'error',
  data: { title: 'Interner Fehler', detail: 'Bei der Verarbeitung ist ein unerwarteter Fehler aufgetreten.' },
};

// --- Idempotency replay --------------------------------------------------------------------

/**
 * Streams back a previously-COMPLETED, non-temporary generation's stored result without touching
 * the AI provider, `checkRateLimit`, or `reserveBudget` again — see module doc comment, decision
 * 4(a). Relies entirely on decision 1 (`Message.id === Generation.id`) to recover the content;
 * fails closed (500) rather than fabricating content if that invariant is somehow violated.
 *
 * Gets the SAME disconnect-detection treatment as the main streaming path (`guardSseConnection`,
 * shared): a `res.on('close'/'error', ...)` pair is registered BEFORE the first write and spans
 * this function's entire lifetime, released only right after the final `res.end()`. Before this
 * fix, this function wired a throwaway `new AbortController().signal` into `writeSseFrame`'s
 * drain-wait — one that could never actually be aborted — and registered no disconnect handling
 * at all: a client disconnecting while `res.write()` was backpressured could hang this function's
 * `drain`-wait forever, and with it the handler's promise tracked via `registry.trackInFlight`
 * (used by every test's teardown and by graceful shutdown).
 */
async function streamStoredReplay(prisma: PrismaClient, req: Request, res: Response, generationId: string): Promise<void> {
  const [message, generation] = await Promise.all([
    prisma.message.findUnique({ where: { id: generationId } }),
    prisma.generation.findUniqueOrThrow({ where: { id: generationId } }),
  ]);
  if (!message) {
    throw new ProblemDetailsError({
      status: 500,
      title: 'Internal Server Error',
      detail: 'The stored result for this generation is missing.',
    });
  }

  writeSseHeaders(res);
  const controller = new AbortController();
  const guard = guardSseConnection(req, res, controller);
  try {
    await writeSseFrame(res, { type: 'message.started', data: { messageId: generationId } }, controller.signal);
    if (guard.isDisconnected()) {
      return;
    }
    await writeSseFrame(
      res,
      { type: 'usage.updated', data: { inputTokens: generation.inputTokens ?? 0, outputTokens: generation.outputTokens ?? 0 } },
      controller.signal,
    );
    if (guard.isDisconnected()) {
      return;
    }
    await writeSseFrame(res, { type: 'message.completed', data: { messageId: generationId, content: message.content } }, controller.signal);
  } finally {
    if (!res.writableEnded) {
      try {
        res.end();
      } catch {
        // The socket is already gone — nothing left to do.
      }
    }
    guard.release();
  }
}

// --- Main streaming handler ------------------------------------------------------------------

export interface StreamServiceDeps {
  prisma: PrismaClient;
  clock: Clock;
  aiProvider: AIProvider;
  registry: GenerationRegistry;
}

export interface HandleStreamMessageParams {
  req: Request;
  res: Response;
  userId: string;
  conversation: Conversation;
  body: SendMessage;
}

export async function handleStreamMessage(deps: StreamServiceDeps, params: HandleStreamMessageParams): Promise<void> {
  const { prisma, clock, aiProvider, registry } = deps;
  const { req, res, userId, conversation, body } = params;

  // Layer (a) of idempotency — see module doc comment, decision 4.
  const existing = await prisma.generation.findFirst({
    where: { conversationId: conversation.id, idempotencyKey: body.idempotencyKey, userId },
  });
  if (existing) {
    if (existing.status === 'COMPLETED' && !conversation.isTemporary) {
      await streamStoredReplay(prisma, req, res, existing.id);
      return;
    }
    // Any other status, OR a COMPLETED generation belonging to a TEMPORARY conversation (no
    // durable place to recover that conversation's content from — see module doc comment,
    // decision 3) — reported as a conflict either way, never silently re-run.
    throw new ProblemDetailsError({
      status: 409,
      title: 'Conflict',
      detail: 'A generation for this conversation and idempotency key is already in flight or was already finalized.',
    });
  }

  const rateLimitResult = await checkRateLimit(prisma, clock, {
    userId,
    perMinuteLimit: PER_MINUTE_LIMIT,
    perDayLimit: PER_DAY_LIMIT,
    perMonthLimit: PER_MONTH_LIMIT,
  });
  if (!rateLimitResult.allowed) {
    if (rateLimitResult.retryAfterSeconds !== undefined) {
      res.setHeader('Retry-After', String(rateLimitResult.retryAfterSeconds));
    }
    throw new ProblemDetailsError({ status: 429, title: 'Too Many Requests', detail: 'Rate limit exceeded.' });
  }

  const assistantVersion = await prisma.assistantVersion.findUniqueOrThrow({
    where: { id: conversation.assistantVersionId },
  });

  // Fail-closed provider-identity guard (Fix 1 of the final whole-branch review,
  // docs/decisions.md): `assistantVersion.provider` is a DB string (seeded, or later
  // admin-editable once Plan 2 exists), not a guarantee that the provider actually wired up for
  // this whole process (`aiProvider`, built once from `env.AI_PROVIDER` by
  // `providerFactory.ts`'s `createAIProvider`) agrees with it. Without this check, a mismatch
  // (e.g. `env.AI_PROVIDER=openai` while this assistant's seeded row still says `'mock'`) would
  // make `estimateMaxCostMicros` take its zero-cost `provider === 'mock'` branch and reserve 0,
  // while the REAL `OpenAIProvider` below still gets called and spends real money — a live budget
  // bypass. Checked here, BEFORE `estimateMaxCostMicros`/`reserveBudget` ever run, deliberately:
  // rejecting any later (e.g. right before `aiProvider.streamResponse`) would leave a `RESERVED`
  // `Generation`/`OPEN` `UsageReservation` behind with nothing to ever settle it, which — combined
  // with `maxConcurrentGenerationsPerMember: 1` — would lock the member out exactly like the
  // orphaned-generation gap Fix 4 closes for an ordinary shutdown. Same fail-closed 500 pattern as
  // `estimateMaxCostMicros`'s own "no pricing configured" guard just below this.
  if (assistantVersion.provider !== aiProvider.id) {
    throw new ProblemDetailsError({
      status: 500,
      title: 'Internal Server Error',
      detail: 'This assistant is configured for a different AI provider than the one currently running.',
    });
  }

  // See module doc comment, decision 3: a client-supplied `body.history` is ignored for a
  // non-temporary conversation — the DB is authoritative once persistence exists at all.
  const priorTurns: Array<{ role: 'user' | 'assistant'; content: string }> = conversation.isTemporary
    ? (body.history ?? []).map((h) => ({ role: h.role, content: h.content }))
    : (
        await prisma.message.findMany({
          where: { conversationId: conversation.id },
          orderBy: { createdAt: 'asc' },
        })
      )
        .filter((m) => m.role === 'USER' || m.role === 'ASSISTANT')
        .map((m) => ({ role: m.role === 'ASSISTANT' ? ('assistant' as const) : ('user' as const), content: m.content }));

  const messages = [...priorTurns, { role: 'user' as const, content: body.content }];

  const estimatedMaxCostMicros = await estimateMaxCostMicros(prisma, clock, {
    provider: assistantVersion.provider,
    model: assistantVersion.model,
    systemPrompt: assistantVersion.systemPrompt,
    messages,
    maxOutputTokens: assistantVersion.maxOutputTokens,
  });

  const reserveResult = await reserveBudget(prisma, clock, {
    userId,
    conversationId: conversation.id,
    idempotencyKey: body.idempotencyKey,
    assistantVersionId: assistantVersion.id,
    provider: assistantVersion.provider,
    model: assistantVersion.model,
    estimatedMaxCostMicros,
    maxConcurrentGenerationsPerMember: MAX_CONCURRENT_GENERATIONS_PER_MEMBER,
  });

  if ('rejected' in reserveResult) {
    if (reserveResult.reason === 'concurrent_generation' || reserveResult.reason === 'member_concurrency_limit') {
      throw new ProblemDetailsError({
        status: 409,
        title: 'Conflict',
        detail: `Rejected: ${reserveResult.reason}.`,
      });
    }
    throw new ProblemDetailsError({
      status: 402,
      title: 'Payment Required',
      detail: `Rejected: ${reserveResult.reason}.`,
    });
  }

  const generationId = reserveResult.generationId;
  const now = clock.now();

  // Layer (b) of idempotency — see module doc comment, decision 4.
  const claim = await prisma.generation.updateMany({
    where: { id: generationId, userId, status: 'RESERVED' },
    data: { status: 'RUNNING', startedAt: now },
  });
  if (claim.count !== 1) {
    throw new ProblemDetailsError({
      status: 409,
      title: 'Conflict',
      detail: 'This generation is already being handled by another request.',
    });
  }

  if (!conversation.isTemporary) {
    await prisma.message.create({
      data: {
        conversationId: conversation.id,
        role: 'USER',
        content: body.content,
        status: 'COMPLETED',
        createdAt: now,
      },
    });
  }

  const aiRequest: AIRequest = {
    systemPrompt: assistantVersion.systemPrompt,
    messages,
    model: assistantVersion.model,
    modelParameters: (assistantVersion.modelParameters ?? {}) as Record<string, unknown>,
    maxOutputTokens: assistantVersion.maxOutputTokens,
    ...(assistantVersion.knowledgeBaseId ? { knowledgeVectorStoreId: assistantVersion.knowledgeBaseId } : {}),
  };

  await runGenerationStream({
    prisma,
    clock,
    aiProvider,
    registry,
    req,
    res,
    generationId,
    conversationId: conversation.id,
    isTemporary: conversation.isTemporary,
    request: aiRequest,
  });
}

interface RunGenerationStreamParams {
  prisma: PrismaClient;
  clock: Clock;
  aiProvider: AIProvider;
  registry: GenerationRegistry;
  req: Request;
  res: Response;
  generationId: string;
  conversationId: string;
  isTemporary: boolean;
  request: AIRequest;
}

type Outcome = 'COMPLETED' | 'CANCELLED' | 'FAILED';

async function runGenerationStream(ctx: RunGenerationStreamParams): Promise<void> {
  const { prisma, clock, aiProvider, registry, req, res, generationId, conversationId, isTemporary, request } = ctx;

  const controller = new AbortController();
  registry.register(generationId, controller);

  // Disconnect AND socket-error detection: see `guardSseConnection`'s own doc comment for why both
  // `res.on('close', ...)` and `res.on('error', ...)` are needed, and why `req.on('close')` alone
  // is NOT a reliable substitute (it can fire once the request BODY has been fully read — for a
  // small JSON POST body, essentially immediately, long before the response is done — not only on
  // a real client disconnect). Registered here, before any write below, and released ONLY at the
  // very end of this function (after the final `res.end()`) — proven necessary by this module's
  // own disconnect-handling test (stream.test.ts) and by mutation testing during Task 12 (commit
  // fe74383, self-caught before the task's first handback): releasing it any earlier makes a
  // disconnect landing in the settle/persist window below invisible.
  const guard = guardSseConnection(req, res, controller);

  const heartbeat = setInterval(() => {
    if (!res.writableEnded && !guard.isDisconnected()) {
      res.write(': ping\n\n');
    }
  }, HEARTBEAT_INTERVAL_MS);
  heartbeat.unref();

  let outcome: Outcome | undefined;
  let content = '';
  const citations: Array<{ title: string; url?: string; snippet?: string }> = [];
  let usage: { inputTokens: number; cachedInputTokens: number; outputTokens: number } | undefined;
  let providerRequestId: string | undefined;
  let sseError: SseEvent | undefined;

  try {
    writeSseHeaders(res);
    await writeSseFrame(res, { type: 'message.started', data: { messageId: generationId } }, controller.signal);

    for await (const event of aiProvider.streamResponse(request, controller.signal)) {
      if (event.type === 'delta') {
        content += event.text;
        await writeSseFrame(res, { type: 'message.delta', data: { delta: event.text } }, controller.signal);
      } else if (event.type === 'citation') {
        citations.push(event.citation);
        await writeSseFrame(res, { type: 'message.citation', data: { citation: event.citation } }, controller.signal);
      } else if (event.type === 'completed') {
        content = event.content;
        usage = event.usage;
        if (usage === undefined) {
          // Known, documented-as-possible edge case (see AIStreamEvent's doc comment and
          // openAiProvider.ts's mapUsage) — rare, and billed via settleGeneration's conservative
          // full-reservation-charge fallback (hasKnownUsage === false) rather than under-billed as
          // zero. Worth knowing about in production, never silently swallowed.
          req.log?.warn(
            { generationId },
            'AI provider completed without usage data; the full reservation will be conservatively charged',
          );
        }
        providerRequestId = event.providerRequestId;
        outcome = 'COMPLETED';
        break;
      } else if (event.type === 'error') {
        req.log?.warn({ code: event.code, message: event.message }, 'AI provider stream error');
        outcome = 'FAILED';
        sseError = mapProviderErrorToSse(event.code);
        break;
      }
      // 'started' is the provider's OWN internal signal (distinct from the message.started SSE
      // frame we already wrote above) — nothing to do.
      if (controller.signal.aborted) {
        break;
      }
    }

    if (outcome === undefined) {
      // The generator ended without yielding 'completed' or 'error'. Per Task 10's documented
      // consumer contract, this happens on an abort (ours, via /cancel or disconnect detection) —
      // the expected, common case. A generator ending silently with NO abort at all would be a
      // contract violation by whatever AIProvider is wired in; treated conservatively as FAILED
      // (never silently reported as a success) rather than assumed to be a benign cancellation.
      outcome = controller.signal.aborted ? 'CANCELLED' : 'FAILED';
      if (outcome === 'FAILED') {
        sseError = UNEXPECTED_END_SSE_ERROR;
        req.log?.error(
          { generationId },
          'AI provider stream ended without a completed/error event and no abort was requested',
        );
      }
    }
  } catch (err) {
    outcome = 'FAILED';
    sseError = GENERIC_SSE_ERROR;
    req.log?.error({ err, generationId }, 'Unexpected error while streaming a generation');
  } finally {
    // Only the heartbeat timer stops here — the guard's 'close'/'error' listeners deliberately
    // stay registered through settle/persist/the final write below too (released only at the very
    // end of this function, right after `res.end()`), so a disconnect/error that happens during
    // THAT window (e.g. the client vanishes while we're still awaiting
    // `settleGeneration`/`prisma.message.create`) is still caught by `canWrite` below, instead of
    // this handler trying to write a final SSE frame to an already-dead socket. Caught by mutation
    // testing while building Task 12 (commit fe74383, self-caught before the task's first
    // handback): releasing the guard here instead of at the very end made a `!res.writableEnded`
    // regression in disconnect detection invisible to every test in this file.
    clearInterval(heartbeat);
  }

  try {
    await settleGeneration(prisma, clock, {
      generationId,
      status: outcome,
      ...(outcome === 'COMPLETED' && usage
        ? {
            actualInputTokens: usage.inputTokens,
            actualCachedInputTokens: usage.cachedInputTokens,
            actualOutputTokens: usage.outputTokens,
          }
        : {}),
      ...(providerRequestId !== undefined ? { providerRequestId } : {}),
    });
  } catch (err) {
    if (err instanceof GenerationAlreadySettledError) {
      // Benign, documented race — see module doc comment, decision 5.
      req.log?.info({ generationId }, 'Generation was already settled (benign cancel/disconnect race) — ignoring.');
    } else {
      req.log?.error({ err, generationId }, 'Failed to settle generation after streaming ended');
    }
  }

  // FAILED: deliberately no Message row persisted — MessageStatus only has COMPLETED|CANCELLED,
  // neither of which honestly describes a provider failure (see module doc comment, decision 3).
  if (!isTemporary && (outcome === 'COMPLETED' || outcome === 'CANCELLED')) {
    try {
      await prisma.message.create({
        data: {
          id: generationId,
          conversationId,
          role: 'ASSISTANT',
          content,
          status: outcome,
          createdAt: clock.now(),
          ...(citations.length > 0 ? { citations } : {}),
        },
      });
    } catch (err) {
      req.log?.error({ err, generationId }, 'Failed to persist the assistant message after streaming ended');
    }
  }

  const canWrite = !guard.isDisconnected() && !res.writableEnded;
  if (canWrite) {
    try {
      if (outcome === 'COMPLETED') {
        // `usage.updated` is only written when usage is actually known — see the `completed`
        // event handling above (Fix 2 of the final whole-branch review, docs/decisions.md).
        // `message.completed` must ALWAYS be written on a COMPLETED outcome regardless: before
        // this fix, both frames were gated on `usage` being truthy, so a completed generation
        // with genuinely unknown usage (now possible since `usage` can be `undefined`) would
        // write NEITHER frame — the client would hang with no terminal event at all, even though
        // the DB already recorded the generation as COMPLETED.
        if (usage) {
          await writeSseFrame(
            res,
            { type: 'usage.updated', data: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens } },
            controller.signal,
          );
        }
        await writeSseFrame(res, { type: 'message.completed', data: { messageId: generationId, content } }, controller.signal);
      } else if (outcome === 'CANCELLED') {
        await writeSseFrame(res, { type: 'message.cancelled', data: { messageId: generationId } }, controller.signal);
      } else if (outcome === 'FAILED' && sseError) {
        await writeSseFrame(res, sseError, controller.signal);
      }
    } catch (err) {
      req.log?.error({ err, generationId }, 'Failed to write the final SSE frame');
    }
  }

  if (!res.writableEnded) {
    try {
      res.end();
    } catch {
      // The socket is already gone — nothing left to do.
    }
  }

  guard.release();
  registry.unregister(generationId);
}

// --- Cancel ----------------------------------------------------------------------------------

export type CancelGenerationResult = { status: 'accepted' } | { status: 'not_found' };

/**
 * Looks up the single active (`RESERVED`/`RUNNING`) `Generation` for this conversation (there can
 * be at most one — Task 3's partial unique index), scoped by `userId` the same IDOR-safe way as
 * every other conversations-module lookup, and aborts its `AbortController` if one is registered
 * in-process (see module doc comment for the known multi-instance limitation when one isn't).
 */
export async function cancelGeneration(
  deps: { prisma: PrismaClient; registry: GenerationRegistry },
  params: { userId: string; conversationId: string },
): Promise<CancelGenerationResult> {
  const generation = await deps.prisma.generation.findFirst({
    where: { conversationId: params.conversationId, userId: params.userId, status: { in: ['RESERVED', 'RUNNING'] } },
  });
  if (!generation) {
    return { status: 'not_found' };
  }

  deps.registry.get(generation.id)?.abort();
  return { status: 'accepted' };
}
