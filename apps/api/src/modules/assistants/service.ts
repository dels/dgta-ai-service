import type { Assistant, AssistantVersion, PrismaClient } from '@prisma/client';

export interface PublishedAssistant {
  assistant: Assistant;
  version: AssistantVersion;
}

/**
 * Returns the assistant row plus its currently published version row by
 * slug — `null` both when no assistant has that slug AND when the assistant
 * exists but has no published version yet (`currentPublishedVersionId ===
 * null`). The HTTP layer maps both cases to the same generic 404, same as
 * auth's magic-link endpoint deliberately not distinguishing "unknown email"
 * from "known but inactive" — a member has no legitimate reason to learn
 * that an unpublished/draft assistant exists at all.
 */
export async function getPublishedAssistantBySlug(
  prisma: PrismaClient,
  slug: string,
): Promise<PublishedAssistant | null> {
  const assistant = await prisma.assistant.findUnique({
    where: { slug },
    include: { currentPublishedVersion: true },
  });
  if (!assistant || !assistant.currentPublishedVersion) {
    return null;
  }
  return { assistant, version: assistant.currentPublishedVersion };
}

/**
 * All assistants that currently have a published version, for the list
 * endpoint. An assistant with `currentPublishedVersionId: null` (no
 * published version yet, e.g. still in DRAFT) is simply omitted — never
 * returned with placeholder/null fields a client would have to special-case.
 */
export async function listPublishedAssistants(prisma: PrismaClient): Promise<PublishedAssistant[]> {
  const assistants = await prisma.assistant.findMany({
    where: { currentPublishedVersionId: { not: null } },
    include: { currentPublishedVersion: true },
    orderBy: { slug: 'asc' },
  });

  const published: PublishedAssistant[] = [];
  for (const assistant of assistants) {
    // The `where` clause above already guarantees this at the DB level, but
    // Prisma's generated type for `currentPublishedVersion` is still
    // nullable (it can't express "not null because of a sibling filter") —
    // this re-check keeps the function's return type honest without a
    // non-null assertion.
    if (assistant.currentPublishedVersion) {
      published.push({ assistant, version: assistant.currentPublishedVersion });
    }
  }
  return published;
}
