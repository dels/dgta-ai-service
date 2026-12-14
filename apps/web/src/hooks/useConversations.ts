import { ConversationListResponseSchema, ConversationSchema, MessageListResponseSchema } from '@dgta/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiDelete, apiGet, apiPatch, apiPost } from '../lib/api.js';

export function useConversations() {
  return useQuery({
    queryKey: ['conversations'],
    queryFn: () => apiGet('/api/conversations', ConversationListResponseSchema),
  });
}

export function useConversationMessages(conversationId: string | null) {
  return useQuery({
    queryKey: ['conversations', conversationId, 'messages'],
    queryFn: () => apiGet(`/api/conversations/${conversationId}/messages`, MessageListResponseSchema),
    enabled: conversationId !== null,
  });
}

export function useCreateConversation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (params: { assistantSlug: string; isTemporary: boolean }) =>
      apiPost('/api/conversations', params, ConversationSchema),
    onSuccess: () => {
      // The sidebar (ConversationSidebar) filters isTemporary conversations
      // out client-side regardless of this invalidation — see its own
      // comment: the API currently lists them too (an open product
      // question Task 9 left unresolved), but a "temporary chat" should
      // never visibly persist in the sidebar, so this app doesn't rely on
      // the server's list ever being the enforcement point for that.
      //
      // `exact: true` (Task 14 fix — found by apps/web/e2e/chat.spec.ts
      // deleting its own just-created conversation): React Query's default
      // `invalidateQueries({ queryKey: ['conversations'] })` is a *prefix*
      // match, so without `exact: true` it also invalidates
      // `['conversations', id, 'messages']` for whichever conversation is
      // currently open — including, for `useDeleteConversation` below, the
      // one that was just deleted, whose still-mounted `ActiveConversation`
      // then refetches `GET /api/conversations/:id/messages` for an
      // already-deleted conversation and gets a real 404 (visible as a
      // genuine browser console error, not swallowed anywhere). `exact:
      // true` scopes every one of these three mutations to only the
      // sidebar's own `['conversations']` list query, which is all any of
      // them actually need to refresh.
      void queryClient.invalidateQueries({ queryKey: ['conversations'], exact: true });
    },
  });
}

export function useRenameConversation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) =>
      apiPatch(`/api/conversations/${id}`, { title }, ConversationSchema),
    onSuccess: () => {
      // See useCreateConversation's comment above for why `exact: true`.
      void queryClient.invalidateQueries({ queryKey: ['conversations'], exact: true });
    },
  });
}

export function useDeleteConversation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiDelete(`/api/conversations/${id}`, ConversationSchema),
    onSuccess: () => {
      // See useCreateConversation's comment above — this is the mutation
      // where the bug was actually observed (a just-deleted conversation's
      // still-mounted messages query refetching into a 404).
      void queryClient.invalidateQueries({ queryKey: ['conversations'], exact: true });
    },
  });
}
