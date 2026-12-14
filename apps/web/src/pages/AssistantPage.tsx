import { useParams } from 'react-router';
import { ChatLayout } from '@/features/chat/ChatLayout.js';
import { useAssistant } from '@/hooks/useAssistants.js';
import { Skeleton } from '@/components/ui/skeleton.js';

export default function AssistantPage() {
  const { slug } = useParams<{ slug: string }>();
  const assistant = useAssistant(slug);

  if (assistant.isLoading) {
    return (
      <div className="flex h-dvh flex-col gap-4 p-8">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-full w-full" />
      </div>
    );
  }

  if (assistant.isError || !assistant.data) {
    return (
      <div className="flex h-dvh items-center justify-center p-8 text-center">
        <p className="text-destructive">Dieser Assistent wurde nicht gefunden.</p>
      </div>
    );
  }

  return <ChatLayout assistant={assistant.data} />;
}
