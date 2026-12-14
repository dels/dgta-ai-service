import type { Conversation, Message, PrismaClient } from '@prisma/client';
import { CreateConversationSchema, SendMessageSchema } from '@dgta/shared';
import { Router } from 'express';
import { z } from 'zod';
import type { Clock } from '../../lib/clock.js';
import { ProblemDetailsError } from '../../lib/errors.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import type { AIProvider } from '../ai/aiProvider.js';
import {
  createConversation,
  getConversationForUser,
  InvalidCursorError,
  listConversationsForUser,
  listMessagesForConversation,
  renameConversation,
  softDeleteConversation,
} from './service.js';
import { cancelGeneration, handleStreamMessage, type GenerationRegistry } from './streamService.js';

export interface ConversationsRouterDeps {
  prisma: PrismaClient;
  clock: Clock;
  aiProvider: AIProvider;
  registry: GenerationRegistry;
}

/** Query params for `GET /api/conversations` — `limit` is clamped (not rejected) by the service; only `cursor` can be rejected (400) if malformed. */
const ListQuerySchema = z.object({
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().optional(),
});

/** `.strict()` so an unknown field (e.g. a client trying to smuggle `status` or `userId` into a rename) is rejected with 400 rather than silently ignored — see routes.test.ts's mass-assignment case. */
const RenameConversationSchema = z
  .object({
    title: z.string().min(1).max(200),
  })
  .strict();

function notFound(): ProblemDetailsError {
  return new ProblemDetailsError({
    status: 404,
    title: 'Not Found',
    detail: 'No conversation with this id exists.',
  });
}

function badRequest(detail: string): ProblemDetailsError {
  return new ProblemDetailsError({ status: 400, title: 'Bad Request', detail });
}

/** Whitelisted response shape — every field is already safe to return to the owning user, but spelled out explicitly rather than `res.json(conversation)` so a future schema field isn't exposed by accident. */
function toResponse(conversation: Conversation) {
  return {
    id: conversation.id,
    assistantId: conversation.assistantId,
    assistantVersionId: conversation.assistantVersionId,
    title: conversation.title,
    isTemporary: conversation.isTemporary,
    status: conversation.status,
    createdAt: conversation.createdAt,
    updatedAt: conversation.updatedAt,
    deletedAt: conversation.deletedAt,
  };
}

/** Same allow-list discipline as `toResponse` above, for a single `Message` row. */
function toMessageResponse(message: Message) {
  return {
    id: message.id,
    role: message.role,
    content: message.content,
    status: message.status,
    createdAt: message.createdAt,
  };
}

/**
 * Every one of `GET/PATCH/DELETE /:id` calls `getConversationForUser`
 * FIRST — before any other logic, including request-body validation — and
 * 404s immediately if it returns `null`. This is the central IDOR
 * discipline of this module: there is exactly one code path that can leak
 * whether a conversation exists, and it's uniform across all three
 * mutating/reading-by-id routes (see routes.test.ts's "conversation
 * ownership" suite).
 */
export function createConversationsRouter(deps: ConversationsRouterDeps): Router {
  const router = Router();
  router.use(requireAuth());

  router.get('/', (req, res, next) => {
    const parseResult = ListQuerySchema.safeParse(req.query);
    if (!parseResult.success) {
      next(badRequest('Invalid query parameters.'));
      return;
    }

    const { cursor, limit } = parseResult.data;
    listConversationsForUser(deps.prisma, req.user!.id, cursor, limit)
      .then((result) => {
        res.status(200).json({
          items: result.items.map(toResponse),
          nextCursor: result.nextCursor,
        });
      })
      .catch((err: unknown) => {
        if (err instanceof InvalidCursorError) {
          next(badRequest('Invalid cursor.'));
          return;
        }
        next(err);
      });
  });

  router.post('/', (req, res, next) => {
    const parseResult = CreateConversationSchema.safeParse(req.body);
    if (!parseResult.success) {
      next(badRequest('Invalid request body.'));
      return;
    }

    createConversation(deps.prisma, deps.clock, {
      userId: req.user!.id,
      assistantSlug: parseResult.data.assistantSlug,
      isTemporary: parseResult.data.isTemporary,
    })
      .then((conversation) => {
        res.status(201).json(toResponse(conversation));
      })
      .catch(next);
  });

  router.get('/:id', (req, res, next) => {
    getConversationForUser(deps.prisma, req.user!.id, req.params['id'])
      .then((conversation) => {
        if (!conversation) {
          next(notFound());
          return;
        }
        res.status(200).json(toResponse(conversation));
      })
      .catch(next);
  });

  // Added for Task 13 (the web UI): Task 9 shipped no read endpoint for a
  // conversation's persisted messages, which left `MessageList` with no way
  // to render history for a reopened conversation — see task-13-report.md's
  // "deviations" section for the full reasoning. Same ownership discipline
  // as every other `/:id` route: `getConversationForUser` first, 404 on
  // `null`, before any other logic.
  router.get('/:id/messages', (req, res, next) => {
    getConversationForUser(deps.prisma, req.user!.id, req.params['id'])
      .then(async (conversation) => {
        if (!conversation) {
          next(notFound());
          return;
        }
        const messages = await listMessagesForConversation(deps.prisma, conversation.id);
        res.status(200).json({ items: messages.map(toMessageResponse) });
      })
      .catch(next);
  });

  router.patch('/:id', (req, res, next) => {
    getConversationForUser(deps.prisma, req.user!.id, req.params['id'])
      .then(async (conversation) => {
        if (!conversation) {
          next(notFound());
          return;
        }

        const parseResult = RenameConversationSchema.safeParse(req.body);
        if (!parseResult.success) {
          next(badRequest('Invalid request body.'));
          return;
        }

        const updated = await renameConversation(deps.prisma, req.user!.id, conversation.id, parseResult.data.title);
        if (!updated) {
          // TOCTOU: deleted by a concurrent request between the pre-check
          // above and this write — reads as "not found" either way, never
          // a 403/409 that would hint at what happened.
          next(notFound());
          return;
        }
        res.status(200).json(toResponse(updated));
      })
      .catch(next);
  });

  router.delete('/:id', (req, res, next) => {
    getConversationForUser(deps.prisma, req.user!.id, req.params['id'])
      .then(async (conversation) => {
        if (!conversation) {
          next(notFound());
          return;
        }

        const deleted = await softDeleteConversation(deps.prisma, deps.clock, req.user!.id, conversation.id);
        if (!deleted) {
          next(notFound());
          return;
        }
        res.status(200).json(toResponse(deleted));
      })
      .catch(next);
  });

  // Ownership check first (getConversationForUser, 404 on null), THEN body validation (400) — same
  // IDOR-choke-point discipline as every other `/:id` route in this module (see this file's own
  // top comment): a malformed body must never be the thing that reveals whether a conversation
  // exists. This is the one deliberate departure from the task-12 brief's own step-3.1 prose
  // ("Zod-validate body; getConversationForUser"), which lists them in the opposite order.
  router.post('/:id/messages/stream', (req, res, next) => {
    getConversationForUser(deps.prisma, req.user!.id, req.params['id'])
      .then((conversation) => {
        if (!conversation) {
          next(notFound());
          return;
        }

        const parseResult = SendMessageSchema.safeParse(req.body);
        if (!parseResult.success) {
          next(badRequest('Invalid request body.'));
          return;
        }

        // Fire-and-forget from Express's point of view (an SSE response is long-lived — this
        // route handler returns long before the stream itself finishes) — tracked via the
        // registry so a test (or, in principle, graceful shutdown) can wait for every in-flight
        // stream to settle. Any rejection reaching here either happened BEFORE any SSE bytes were
        // written (headersSent === false — a normal `next(err)` renders the usual problem-details
        // JSON body) or is an unexpected error AFTER streaming started, which is already logged
        // from inside streamService.ts and has nothing further this layer can usefully do (the
        // response is either already ended or its socket is already gone).
        const task = handleStreamMessage(
          { prisma: deps.prisma, clock: deps.clock, aiProvider: deps.aiProvider, registry: deps.registry },
          { req, res, userId: req.user!.id, conversation, body: parseResult.data },
        ).catch((err: unknown) => {
          if (!res.headersSent) {
            next(err);
          }
        });
        deps.registry.trackInFlight(task);
      })
      .catch(next);
  });

  router.post('/:id/cancel', (req, res, next) => {
    getConversationForUser(deps.prisma, req.user!.id, req.params['id'])
      .then(async (conversation) => {
        if (!conversation) {
          next(notFound());
          return;
        }

        const result = await cancelGeneration(
          { prisma: deps.prisma, registry: deps.registry },
          { userId: req.user!.id, conversationId: conversation.id },
        );
        if (result.status === 'not_found') {
          next(
            new ProblemDetailsError({
              status: 404,
              title: 'Not Found',
              detail: 'No active generation exists for this conversation.',
            }),
          );
          return;
        }
        // 202: the actual cancellation (aborting the provider call, settling the generation,
        // persisting the partial Message, writing message.cancelled) finishes asynchronously in
        // the original stream request's own handler — this response only acknowledges that the
        // abort signal was raised, it is not itself that completion.
        res.status(202).json({ status: 'cancelling' });
      })
      .catch(next);
  });

  return router;
}
