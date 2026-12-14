import type { Conversation, PrismaClient } from '@prisma/client';
import { CreateConversationSchema } from '@dgta/shared';
import { Router } from 'express';
import { z } from 'zod';
import type { Clock } from '../../lib/clock.js';
import { ProblemDetailsError } from '../../lib/errors.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import {
  createConversation,
  getConversationForUser,
  InvalidCursorError,
  listConversationsForUser,
  renameConversation,
  softDeleteConversation,
} from './service.js';

export interface ConversationsRouterDeps {
  prisma: PrismaClient;
  clock: Clock;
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

        const updated = await renameConversation(
          deps.prisma,
          deps.clock,
          req.user!.id,
          conversation.id,
          parseResult.data.title,
        );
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

  return router;
}
