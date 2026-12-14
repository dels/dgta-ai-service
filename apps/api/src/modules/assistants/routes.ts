import type { PrismaClient } from '@prisma/client';
import { AssistantSummarySchema, type AssistantSummary } from '@dgta/shared';
import { Router } from 'express';
import { ProblemDetailsError } from '../../lib/errors.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { getPublishedAssistantBySlug, listPublishedAssistants, type PublishedAssistant } from './service.js';

export interface AssistantsRouterDeps {
  prisma: PrismaClient;
}

function toSummary(entry: PublishedAssistant): AssistantSummary {
  return AssistantSummarySchema.parse({
    slug: entry.assistant.slug,
    name: entry.assistant.name,
    description: entry.assistant.description,
    welcomeMessage: entry.version.welcomeMessage,
    conversationStarters: entry.version.conversationStarters,
  });
}

/**
 * Read-only in Plan 1 — admin CRUD for creating/editing assistants is Plan
 * 2. Both routes require a logged-in member (`requireAuth`, Task 6); there
 * is no public marketing page in this plan's scope.
 */
export function createAssistantsRouter(deps: AssistantsRouterDeps): Router {
  const router = Router();
  router.use(requireAuth());

  router.get('/', (_req, res, next) => {
    listPublishedAssistants(deps.prisma)
      .then((entries) => {
        res.status(200).json(entries.map(toSummary));
      })
      .catch(next);
  });

  router.get('/:slug', (req, res, next) => {
    getPublishedAssistantBySlug(deps.prisma, req.params['slug'])
      .then((entry) => {
        if (!entry) {
          next(
            new ProblemDetailsError({
              status: 404,
              title: 'Not Found',
              detail: 'No published assistant with this slug exists.',
            }),
          );
          return;
        }
        res.status(200).json(toSummary(entry));
      })
      .catch(next);
  });

  return router;
}
