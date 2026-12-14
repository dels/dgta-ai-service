import { Navigate } from 'react-router';
import { Skeleton } from '@/components/ui/skeleton.js';
import { useAssistants } from '@/hooks/useAssistants.js';

/**
 * `/` redirects to the first published assistant's `/assistants/:slug`
 * page — this app seeds exactly one assistant in Plan 1, but the slug is
 * deliberately never hardcoded here; it's read from `GET /api/assistants`,
 * same as every other assistant-slug lookup in this app.
 */
export default function AssistantIndexPage() {
  const assistants = useAssistants();

  if (assistants.isLoading) {
    return (
      <div className="flex h-dvh flex-col gap-4 p-8">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-full w-full" />
      </div>
    );
  }

  const first = assistants.data?.[0];
  if (!first) {
    return (
      <div className="flex h-dvh items-center justify-center p-8 text-center">
        <p className="text-muted-foreground">Es ist derzeit kein Assistent verfügbar.</p>
      </div>
    );
  }

  return <Navigate to={`/assistants/${first.slug}`} replace />;
}
