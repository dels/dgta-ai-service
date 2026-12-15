import { Prisma } from '@prisma/client';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import type { Clock } from '../../lib/clock.js';

export type ReserveBudgetRejectionReason =
  | 'member_budget_exceeded'
  | 'global_budget_exceeded'
  | 'concurrent_generation'
  | 'member_concurrency_limit';

export type ReserveBudgetResult = { generationId: string } | { rejected: true; reason: ReserveBudgetRejectionReason };

export interface ReserveBudgetParams {
  userId: string;
  conversationId: string;
  idempotencyKey: string;
  assistantVersionId: string;
  provider: string;
  model: string;
  estimatedMaxCostMicros: bigint;
  maxConcurrentGenerationsPerMember: number;
}

/** Thrown by {@link settleGeneration} when the targeted generation's reservation is no longer OPEN (already settled once — see the guard at the top of that function). */
export class GenerationAlreadySettledError extends Error {
  constructor(generationId: string) {
    super(`Generation ${generationId} has already been settled (its UsageReservation is not OPEN).`);
    this.name = 'GenerationAlreadySettledError';
  }
}

export interface SettleGenerationParams {
  generationId: string;
  status: 'COMPLETED' | 'CANCELLED' | 'FAILED';
  actualInputTokens?: number;
  actualCachedInputTokens?: number;
  actualOutputTokens?: number;
  providerRequestId?: string;
}

/**
 * Postgres unique-constraint names a `Generation` insert can violate (Task 3's schema/migration).
 * `reserveBudget` must translate each to a DIFFERENT outcome — see the big comment above the
 * catch block in {@link reserveBudget} for the full reasoning. Both constraints were confirmed
 * distinguishable via the driver-adapter error's `meta` by triggering each against the real test
 * database (commit 0cc2002, this module's original implementation).
 */
const PARTIAL_INDEX_ACTIVE_PER_CONVERSATION = 'generation_one_active_per_conversation';
const UNIQUE_CONVERSATION_IDEMPOTENCY_KEY = 'Generation_conversationId_idempotencyKey_key';

/**
 * Shape of `PrismaClientKnownRequestError.meta` for a P2002 raised through the `@prisma/adapter-pg`
 * driver adapter (Prisma 7.10.1) — confirmed empirically against the real test database for both
 * constraints above, not assumed from documentation (see commit 0cc2002's raw console output this
 * schema was derived from). Parsed with Zod instead of a chain of
 * `as Record<string, unknown>` casts, consistent with this codebase's "validate, don't assume"
 * posture elsewhere (e.g. `@dgta/shared`'s SSE parser).
 */
const DriverAdapterUniqueViolationMetaSchema = z.object({
  driverAdapterError: z.object({
    cause: z.object({
      constraint: z.object({
        index: z.string(),
      }),
    }),
  }),
});

function violatedConstraintIndex(meta: Record<string, unknown> | undefined): string | undefined {
  const parsed = DriverAdapterUniqueViolationMetaSchema.safeParse(meta);
  return parsed.success ? parsed.data.driverAdapterError.cause.constraint.index : undefined;
}

/** 'YYYY-MM' in UTC — the unit `UsageReservation`/`UsageRecord.periodMonth` is keyed by. */
export function periodMonthFor(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

const OPEN_GENERATION_STATUSES = ['RESERVED', 'RUNNING'] as const;

/**
 * Transactionally reserves budget for one generation: locks the single GLOBAL `UsageBudget` row
 * (`SELECT ... FOR UPDATE`), sums this period's committed spend (OPEN reservations + settled
 * UsageRecords) for both the GLOBAL scope and — if a MEMBER-scoped override exists — the caller's
 * own scope, enforces the per-member concurrency limit, and only then inserts the `Generation` +
 * `UsageReservation` pair.
 *
 * Locking strategy (deliberate, do not "optimize" to a per-user lock — see the task-11 brief for
 * the full reasoning): the GLOBAL row lock is taken FIRST, before any other read, and is the ONLY
 * lock taken. Because every single `reserveBudget` call anywhere in the system — for any member —
 * takes this same lock first, it fully serializes all reservation attempts system-wide. That is
 * what makes both the member-budget sum and the member-concurrency count below race-free without a
 * second, per-user lock: while this transaction holds the GLOBAL row lock, no other
 * `reserveBudget` call (for this member or any other) can even begin reading budget/concurrency
 * state, let alone write a conflicting Generation row. Reservation transactions are brief, so
 * serializing all of them through one row is an acceptable, much simpler trade-off than per-user
 * locking at this scale (~2,000 members with occasional messages, not a high-throughput system).
 */
export async function reserveBudget(
  prisma: PrismaClient,
  clock: Clock,
  params: ReserveBudgetParams,
): Promise<ReserveBudgetResult> {
  // Read once, up front — Global Constraint: no real clock reads in business logic, and every
  // "now" used below (periodMonth, and the Generation/UsageReservation createdAt timestamps) must
  // come from this single injected Clock read, not the DB's own `now()`/`@default(now())`, so a
  // test using a ManualClock sees fully deterministic, internally consistent timestamps — this
  // matters concretely for checkRateLimit (rateLimitService.ts), which counts Generation.createdAt
  // against its OWN clock.now() reads; those two clocks must agree.
  const now = clock.now();
  const periodMonth = periodMonthFor(now);

  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT * FROM "UsageBudget" WHERE scope = 'GLOBAL' FOR UPDATE`;

    // Idempotency pre-check, BEFORE any budget/concurrency check: if this exact (conversationId,
    // idempotencyKey) pair already has a Generation, this call is a client retry/replay of a
    // request it already made — not a new request — so it must return the existing generation's
    // id unconditionally, without re-evaluating budget/concurrency against it. Checking this FIRST
    // (not only as a fallback reached via the insert's unique-constraint violation, further below)
    // matters for a real reason, not just tidiness: under the realistic spec-default
    // maxConcurrentGenerationsPerMember: 1, a replay of a request whose original generation is
    // still RESERVED would otherwise see its OWN original reservation counted against its OWN
    // member-concurrency limit and be wrongly rejected with 'member_concurrency_limit' (or, if the
    // member's budget has meanwhile filled up, 'member_budget_exceeded') instead of being treated
    // as idempotent — exactly the realistic case (a dropped response, a client double-click) this
    // exists to handle correctly. This is race-free: it runs while this transaction already holds
    // the sole GLOBAL UsageBudget row lock, which serializes every concurrent `reserveBudget` call
    // for this (or any) member behind it, so no other call can insert a conflicting row between
    // this read and this transaction's own insert/return below.
    // Scoped by userId too, not just (conversationId, idempotencyKey) — defense-in-depth against
    // an IDOR-class bug: without it, a caller who supplied ANOTHER user's conversationId (which a
    // route layer's own ownership check should reject before ever reaching here, same posture as
    // Task 9's getConversationForUser) would have this pre-check return that OTHER user's
    // generationId instead of either creating a fresh reservation or failing closed.
    const existingReplay = await tx.generation.findFirst({
      where: { conversationId: params.conversationId, idempotencyKey: params.idempotencyKey, userId: params.userId },
    });
    if (existingReplay) {
      return { generationId: existingReplay.id };
    }

    const globalBudget = await tx.usageBudget.findFirst({ where: { scope: 'GLOBAL' } });
    if (!globalBudget) {
      // Always seeded by apps/api/prisma/seed.ts (Task 3) — a missing GLOBAL row is a deployment
      // misconfiguration, not a business-level rejection reason, so this throws (500, once a route
      // layer exists) rather than returning one of the typed rejection reasons below.
      throw new Error('No GLOBAL UsageBudget row is configured.');
    }

    // A MEMBER-scoped UsageBudget row is an optional per-member override. An absent row means "no
    // member-specific cap — the global limit is the only check" — the simpler, equally-correct
    // reading of "member budget" for Plan 1 (documented choice, per the task-11 brief). No
    // `FOR UPDATE` is needed here: the GLOBAL lock above already serializes every reservation
    // attempt in the system, member-scoped rows included.
    const memberBudget = await tx.usageBudget.findUnique({
      where: { scope_userId: { scope: 'MEMBER', userId: params.userId } },
    });

    if (memberBudget) {
      const [memberReservedAgg, memberRecordAgg] = await Promise.all([
        tx.usageReservation.aggregate({
          where: { status: 'OPEN', periodMonth, userId: params.userId },
          _sum: { reservedAmountMicros: true },
        }),
        tx.usageRecord.aggregate({
          where: { periodMonth, userId: params.userId },
          _sum: { costMicros: true },
        }),
      ]);
      const memberSpent =
        (memberReservedAgg._sum.reservedAmountMicros ?? 0n) + (memberRecordAgg._sum.costMicros ?? 0n);
      if (memberSpent + params.estimatedMaxCostMicros > memberBudget.monthlyLimitMicros) {
        return { rejected: true, reason: 'member_budget_exceeded' };
      }
    }

    const [globalReservedAgg, globalRecordAgg] = await Promise.all([
      tx.usageReservation.aggregate({
        where: { status: 'OPEN', periodMonth },
        _sum: { reservedAmountMicros: true },
      }),
      tx.usageRecord.aggregate({
        where: { periodMonth },
        _sum: { costMicros: true },
      }),
    ]);
    const globalSpent = (globalReservedAgg._sum.reservedAmountMicros ?? 0n) + (globalRecordAgg._sum.costMicros ?? 0n);
    if (globalSpent + params.estimatedMaxCostMicros > globalBudget.monthlyLimitMicros) {
      return { rejected: true, reason: 'global_budget_exceeded' };
    }

    // Per-MEMBER concurrency limit ("1 gleichzeitige Generierung pro Mitglied" by spec default),
    // counted across ALL of this member's conversations — distinct from the always-on,
    // per-CONVERSATION guard enforced below via the partial unique index. This count is race-free
    // without its own lock for the same reason the budget sums above are: it runs while this
    // transaction already holds the sole GLOBAL UsageBudget row lock, which serializes every
    // concurrent `reserveBudget` call for this member (and every other member) behind it.
    const openGenerationCount = await tx.generation.count({
      where: { userId: params.userId, status: { in: [...OPEN_GENERATION_STATUSES] } },
    });
    if (openGenerationCount >= params.maxConcurrentGenerationsPerMember) {
      return { rejected: true, reason: 'member_concurrency_limit' };
    }

    // A SAVEPOINT around the insert attempt: a unique-constraint violation aborts the whole
    // Postgres transaction (error 25P02 — "current transaction is aborted, commands ignored until
    // end of transaction block"), which would make ANY further query in the same `$transaction`
    // callback fail, including the idempotency-replay branch's own lookup below. Confirmed
    // empirically (not assumed) while building this function's test suite — the first
    // implementation attempt, without this SAVEPOINT, failed exactly that way. Rolling back to the
    // savepoint restores the transaction to a usable state without discarding the budget/
    // concurrency checks already performed above it.
    await tx.$executeRaw`SAVEPOINT reservation_insert`;
    try {
      const generation = await tx.generation.create({
        data: {
          userId: params.userId,
          conversationId: params.conversationId,
          assistantVersionId: params.assistantVersionId,
          idempotencyKey: params.idempotencyKey,
          provider: params.provider,
          model: params.model,
          status: 'RESERVED',
          reservedAmountMicros: params.estimatedMaxCostMicros,
          createdAt: now,
        },
      });
      await tx.usageReservation.create({
        data: {
          generationId: generation.id,
          userId: params.userId,
          periodMonth,
          reservedAmountMicros: params.estimatedMaxCostMicros,
          status: 'OPEN',
          createdAt: now,
        },
      });
      return { generationId: generation.id };
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        await tx.$executeRaw`ROLLBACK TO SAVEPOINT reservation_insert`;
        const constraintIndex = violatedConstraintIndex(err.meta);

        if (constraintIndex === PARTIAL_INDEX_ACTIVE_PER_CONVERSATION) {
          // A DIFFERENT idempotencyKey already has an active (RESERVED/RUNNING) generation for
          // this conversation — a genuine concurrent attempt, not a replay.
          return { rejected: true, reason: 'concurrent_generation' };
        }

        if (constraintIndex === UNIQUE_CONVERSATION_IDEMPOTENCY_KEY) {
          // This branch IS reachable, but only for one specific scenario, not as a general
          // fallback: the `@@unique([conversationId, idempotencyKey])` constraint itself is NOT
          // scoped by userId, while the pre-check above IS (see the comment there — IDOR defense).
          // So a DIFFERENT user supplying someone else's conversationId together with that other
          // user's exact idempotencyKey misses the user-scoped pre-check (finds nothing, since the
          // existing row belongs to a different userId) and only THEN collides with this
          // user-agnostic DB constraint at insert time. The lookup below is scoped by userId the
          // same way the pre-check is, so for that cross-user case it also finds nothing and
          // rethrows the raw PrismaClientKnownRequestError below (fails closed — a 500 once a route
          // layer exists, not a leaked id; Task 12 should be aware this is how a cross-user
          // (conversationId, idempotencyKey) collision surfaces, since no typed rejection reason
          // covers it). For the SAME user genuinely racing itself on the exact same key, this
          // branch is unreachable in practice: the pre-check above already catches and returns that
          // case before any insert is attempted.
          const existing = await tx.generation.findFirst({
            where: {
              conversationId: params.conversationId,
              idempotencyKey: params.idempotencyKey,
              userId: params.userId,
            },
          });
          if (!existing) {
            // Either genuinely unreachable (a P2002 on this exact constraint means a conflicting
            // row exists), or it exists but belongs to a DIFFERENT userId than this call's — the
            // same IDOR-defense posture as the pre-check above: fail closed (rethrow) rather than
            // ever return another user's generationId.
            throw err;
          }
          return { generationId: existing.id };
        }
      }
      throw err;
    }
  });
}

/**
 * Transactionally settles a generation: computes the real cost from actual token usage (or, if
 * usage is unknown, conservatively charges the full amount that was reserved — spec: "Behandle
 * ... unbekannte Provider-Verbräuche konservativ"), updates the `Generation` row, creates a
 * `UsageRecord` when there is a nonzero cost to record, and releases the `UsageReservation`.
 *
 * Monetary arithmetic is `bigint` throughout — token counts are converted to `bigint` only at the
 * point of multiplication, cost-per-component division by `1_000_000n` truncates toward zero
 * (floor, since all operands are non-negative), and each component (regular input / cached input /
 * output) is computed and truncated independently before being summed. This is simpler to reason
 * about than summing raw token-price products first and rounding once, and it rounds down
 * consistently in the member's/org's favor — documented here rather than silently chosen.
 */
export async function settleGeneration(
  prisma: PrismaClient,
  clock: Clock,
  params: SettleGenerationParams,
): Promise<void> {
  const now = clock.now();

  await prisma.$transaction(async (tx) => {
    // Atomically claims the right to settle this generation — the VERY FIRST statement in this
    // transaction, deliberately: the WHERE clause requires status: 'OPEN', and a Postgres UPDATE
    // takes a row lock on the matched row for the rest of this transaction. A second
    // settleGeneration call for the SAME generationId — sequential OR truly concurrent
    // (Promise.all) — blocks on this same row lock until this transaction commits or rolls back,
    // then re-evaluates status = 'OPEN' AFTER that (sees 'RELEASED') and affects 0 rows, so it
    // reliably throws below. This does NOT rely on the separate `UsageRecord.generationId` unique
    // constraint also being violated (which only happens to fire when BOTH settle attempts would
    // create a UsageRecord — e.g. both COMPLETED, or both charging a nonzero conservative amount; a
    // double-settle where neither attempt creates a UsageRecord at all, e.g. both CANCELLED with
    // zero actual usage, previously went through with no error at all — found via review,
    // reproduced as a failing test first (commit 2a901c8).
    //
    // Running this claim before ANY other read (including the read below, which exists only to
    // recover `periodMonth`) is not cosmetic: a future change that read the reservation first and
    // used its `status` to decide whether to proceed would silently reintroduce the exact
    // double-settle race this guard exists to prevent (fixed in commit 2a901c8, which reordered
    // this claim ahead of an earlier, wrong ordering that read the reservation first).
    const claim = await tx.usageReservation.updateMany({
      where: { generationId: params.generationId, status: 'OPEN' },
      data: { status: 'RELEASED', releasedAt: now },
    });
    if (claim.count !== 1) {
      // The updateMany above affects 0 rows both when the reservation exists but isn't OPEN
      // (already settled) AND when no UsageReservation for this generationId exists at all (a
      // bogus/nonexistent id). These must not be conflated: a caller passing a nonexistent id has
      // a real bug worth surfacing loudly, whereas GenerationAlreadySettledError is a benign,
      // expected outcome of a double-settle race that a caller (Task 12) may choose to silently
      // ignore — doing that for a bogus id too would swallow the bug instead.
      //
      // This lookup runs ONLY on this failure path, to pick which error to throw — it is not a
      // gate, cannot be skipped-around, and can only ever choose between two REJECTIONS, never
      // turn a rejection into a success. It therefore cannot reintroduce the double-settle race
      // the updateMany above exists to prevent; the atomic claim above remains the sole authority
      // on whether a settle attempt is allowed to proceed. findUniqueOrThrow throws Prisma's own
      // not-found error (P2025) when no such UsageReservation exists, preserving this function's
      // pre-reorder behavior for a nonexistent id (reproduced as a regression test first — see
      // budgetService.test.ts's "settling a generationId that does not exist at all..." test,
      // added alongside this reordering in commit 2a901c8).
      await tx.usageReservation.findUniqueOrThrow({ where: { generationId: params.generationId } });
      throw new GenerationAlreadySettledError(params.generationId);
    }

    // Read AFTER the claim has already succeeded, purely to recover `periodMonth` (not stored on
    // `Generation`) — its `status` field (now 'RELEASED') must never be used to gate anything here;
    // the updateMany above is the sole authority on whether this call is allowed to proceed.
    const reservation = await tx.usageReservation.findUniqueOrThrow({
      where: { generationId: params.generationId },
    });

    const generation = await tx.generation.findUniqueOrThrow({ where: { id: params.generationId } });

    // `undefined` means "the provider outcome for this field is unknown" (e.g. the connection died
    // before any usage event arrived); a numeric `0` means the provider explicitly reported zero
    // usage. Resolution (documented, not silently assumed — tightened after review found the
    // original looser version under-charged a genuinely partial report, e.g. output tokens known
    // but input tokens not, which would have billed the unreported side as free): usage counts as
    // "known" only when BOTH actualInputTokens AND actualOutputTokens are defined — cached tokens
    // may be omitted and default to 0 once the other two are known. Any other combination is
    // treated as fully unknown and conservatively charges the full reservation.
    const hasKnownUsage = params.actualInputTokens !== undefined && params.actualOutputTokens !== undefined;

    let costMicros: bigint;
    let recordedInputTokens: number;
    let recordedOutputTokens: number;

    if (hasKnownUsage) {
      const inputTokens = params.actualInputTokens ?? 0;
      const cachedInputTokens = params.actualCachedInputTokens ?? 0;
      const outputTokens = params.actualOutputTokens ?? 0;

      const price = await tx.modelPrice.findFirst({
        where: {
          provider: generation.provider,
          model: generation.model,
          validFrom: { lte: now },
          OR: [{ validTo: null }, { validTo: { gt: now } }],
        },
        orderBy: { validFrom: 'desc' },
      });

      if (price) {
        // Cached input tokens are a subset of inputTokens served at a discounted rate (standard
        // prompt-caching semantics), not additional tokens on top — only the non-cached remainder
        // is billed at the regular input price.
        const regularInputTokens = Math.max(inputTokens - cachedInputTokens, 0);

        // `cachedInputPricePerMillionMicros` is nullable on ModelPrice. Resolution (documented, not
        // silently assumed): when cached tokens were actually used but this price row has no cached
        // rate configured, fall back to the REGULAR input price for those tokens rather than
        // treating them as free. A missing price field is a data-configuration gap; billing at the
        // (always >= cached) regular rate can only ever over-, never under-, charge — the
        // conservative direction for budget-sum integrity. Silently treating them as free would
        // systematically understate this period's real spend against what the member/org actually
        // owes the provider.
        const cachedPrice = price.cachedInputPricePerMillionMicros ?? price.inputPricePerMillionMicros;

        const inputCost = (BigInt(regularInputTokens) * price.inputPricePerMillionMicros) / 1_000_000n;
        const cachedCost = (BigInt(cachedInputTokens) * cachedPrice) / 1_000_000n;
        const outputCost = (BigInt(outputTokens) * price.outputPricePerMillionMicros) / 1_000_000n;
        costMicros = inputCost + cachedCost + outputCost;
      } else {
        // No current ModelPrice row for this (provider, model) at settlement time — we cannot
        // compute a trustworthy actual cost, so fall back to the same conservative
        // full-reservation charge as the "usage entirely unknown" branch below, rather than
        // silently recording a cost of 0.
        costMicros = generation.reservedAmountMicros;
      }
      recordedInputTokens = inputTokens;
      recordedOutputTokens = outputTokens;
    } else {
      // Spec: "Behandle ... unbekannte Provider-Verbräuche konservativ" — the provider connection
      // died (or similar) before any usage event arrived, so the full amount that was reserved up
      // front is charged, never less. Token counts are genuinely unknown and recorded as 0 — a
      // later audit of this period's totals must reconcile on costMicros, not token counts, for any
      // settlement that went through this branch.
      costMicros = generation.reservedAmountMicros;
      recordedInputTokens = 0;
      recordedOutputTokens = 0;
    }

    await tx.generation.update({
      where: { id: params.generationId },
      data: {
        status: params.status,
        inputTokens: params.actualInputTokens ?? null,
        cachedInputTokens: params.actualCachedInputTokens ?? null,
        outputTokens: params.actualOutputTokens ?? null,
        estimatedCostMicros: costMicros,
        providerRequestId: params.providerRequestId ?? null,
        completedAt: now,
      },
    });

    // Skip creating a UsageRecord for a CANCELLED/FAILED generation with genuinely zero actual
    // usage (nothing was spent) — but still create one for COMPLETED (even a zero-cost completion
    // is a real, recordable event) or whenever a nonzero conservative estimate is being charged
    // (the "usage unknown" branches above, where costMicros > 0 as long as reservedAmountMicros was
    // nonzero).
    const shouldRecordUsage = params.status === 'COMPLETED' || costMicros > 0n;
    if (shouldRecordUsage) {
      await tx.usageRecord.create({
        data: {
          userId: generation.userId,
          generationId: generation.id,
          // Uses the ORIGINATING reservation's periodMonth, not clock.now() at settlement time —
          // budget attribution must match the month the spend was reserved/authorized against
          // (reserveBudget's aggregate sums rely on UsageRecord.periodMonth lining up with the
          // period that was checked at reservation time, even if settlement happens to straddle a
          // month boundary).
          periodMonth: reservation.periodMonth,
          inputTokens: recordedInputTokens,
          outputTokens: recordedOutputTokens,
          costMicros,
          createdAt: now,
        },
      });
    }
    // UsageReservation was already atomically claimed + released by the updateMany above.
  });
}
