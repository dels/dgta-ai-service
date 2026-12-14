import { AssistantSummarySchema, type AssistantSummary } from '@dgta/shared';
import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { apiGet } from '../lib/api.js';

const AssistantListSchema = z.array(AssistantSummarySchema);

export function useAssistants() {
  return useQuery({
    queryKey: ['assistants'],
    queryFn: () => apiGet('/api/assistants', AssistantListSchema),
  });
}

export function useAssistant(slug: string | undefined) {
  return useQuery<AssistantSummary>({
    queryKey: ['assistants', slug],
    queryFn: () => apiGet(`/api/assistants/${slug}`, AssistantSummarySchema),
    enabled: slug !== undefined,
  });
}
