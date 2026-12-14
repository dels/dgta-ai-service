import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useCreateConversation, useDeleteConversation, useRenameConversation } from './useConversations.js';

/**
 * Regression test for a real bug `apps/web/e2e/chat.spec.ts` found via real
 * browser automation (Task 14): deleting the currently-open conversation
 * produced a genuine browser console error — `GET
 * /api/conversations/:id/messages` returning 404 for the conversation that
 * was just deleted.
 *
 * Root cause: React Query's `invalidateQueries({ queryKey: ['conversations'] })`
 * defaults to a *prefix* match, so it also invalidated
 * `['conversations', id, 'messages']` for whatever conversation happened to
 * be open — including, for delete, the one just removed. Its still-mounted
 * query observer (`ActiveConversation`'s `useConversationMessages`) then
 * refetched it and hit the 404. `useCreateConversation`/`useRenameConversation`
 * had the identical latent shape even though no e2e run happened to trigger
 * a visible failure from them.
 *
 * This test exercises the invalidation logic directly, without a real
 * network or DOM — it pre-seeds the query cache as if a conversation's
 * message history were already loaded and open, then asserts the mutation's
 * `onSuccess` invalidates only the sidebar's own `['conversations']` list
 * query (`exact: true`), never the per-conversation `['conversations', id,
 * 'messages']` query.
 */
vi.mock('../lib/api.js', () => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  apiPatch: vi.fn(),
  apiDelete: vi.fn(),
}));

const { apiPost, apiPatch, apiDelete } = await import('../lib/api.js');

function wrapperFor(queryClient: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  };
}

describe('useConversations mutations — sidebar-list invalidation scope', () => {
  let queryClient: QueryClient;
  const openConversationId = 'conv-1';

  beforeEach(() => {
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // Simulate an already-loaded, currently-open conversation (the state
    // ActiveConversation's useConversationMessages leaves behind) plus the
    // sidebar's own list query.
    queryClient.setQueryData(['conversations'], { items: [] });
    queryClient.setQueryData(['conversations', openConversationId, 'messages'], { items: [] });
    vi.mocked(apiPost).mockReset();
    vi.mocked(apiPatch).mockReset();
    vi.mocked(apiDelete).mockReset();
  });

  it('useDeleteConversation invalidates the sidebar list but not the (just-deleted) conversation\'s messages query', async () => {
    vi.mocked(apiDelete).mockResolvedValue({ id: openConversationId });

    const { result } = renderHook(() => useDeleteConversation(), { wrapper: wrapperFor(queryClient) });
    result.current.mutate(openConversationId);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(queryClient.getQueryState(['conversations'])?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(['conversations', openConversationId, 'messages'])?.isInvalidated).toBe(false);
  });

  it('useRenameConversation invalidates the sidebar list but not the open conversation\'s messages query', async () => {
    vi.mocked(apiPatch).mockResolvedValue({ id: openConversationId, title: 'Neuer Titel' });

    const { result } = renderHook(() => useRenameConversation(), { wrapper: wrapperFor(queryClient) });
    result.current.mutate({ id: openConversationId, title: 'Neuer Titel' });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(queryClient.getQueryState(['conversations'])?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(['conversations', openConversationId, 'messages'])?.isInvalidated).toBe(false);
  });

  it('useCreateConversation invalidates the sidebar list but not an unrelated, currently-open conversation\'s messages query', async () => {
    vi.mocked(apiPost).mockResolvedValue({ id: 'conv-2', isTemporary: false });

    const { result } = renderHook(() => useCreateConversation(), { wrapper: wrapperFor(queryClient) });
    result.current.mutate({ assistantSlug: 'dgta-assistant', isTemporary: false });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(queryClient.getQueryState(['conversations'])?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(['conversations', openConversationId, 'messages'])?.isInvalidated).toBe(false);
  });
});
