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
      void queryClient.invalidateQueries({ queryKey: ['conversations'] });
    },
  });
}

export function useRenameConversation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) =>
      apiPatch(`/api/conversations/${id}`, { title }, ConversationSchema),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['conversations'] });
    },
  });
}

export function useDeleteConversation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiDelete(`/api/conversations/${id}`, ConversationSchema),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['conversations'] });
    },
  });
}
