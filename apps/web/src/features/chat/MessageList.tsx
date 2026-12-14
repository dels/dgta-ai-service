import { useEffect, useRef } from 'react';
import Markdown from 'react-markdown';
import rehypeSanitize from 'rehype-sanitize';
import remarkGfm from 'remark-gfm';
import { Avatar, AvatarFallback } from '@/components/ui/avatar.js';
import { ScrollArea } from '@/components/ui/scroll-area.js';
import { Skeleton } from '@/components/ui/skeleton.js';
import type { StreamingCitation, StreamingStatus } from '@/hooks/useStreamingMessage.js';

export interface DisplayMessage {
  id: string;
  role: 'USER' | 'ASSISTANT';
  content: string;
  citations?: StreamingCitation[];
}

/**
 * `@dgta/shared`'s `citation.url` is deliberately a plain, unvalidated
 * string (Task 5's interfaces note: a real provider citation URL may be
 * non-standard, so the *schema* never restricts it) — which means this is
 * the one place that must, since it's rendered as a clickable `href`.
 * Restrict to `http(s)` only; anything else (most importantly a
 * `javascript:` URL) renders the citation as plain, non-clickable text
 * instead.
 */
function isSafeCitationUrl(url: string): boolean {
  try {
    const parsed = new URL(url, window.location.origin);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

interface MessageListProps {
  messages: DisplayMessage[];
  isLoadingHistory: boolean;
  streaming?: {
    status: StreamingStatus;
    content: string;
    citations: StreamingCitation[];
  };
}

function Bubble({ message }: { message: DisplayMessage }) {
  const isUser = message.role === 'USER';
  return (
    <div className={`flex items-start gap-3 ${isUser ? 'flex-row-reverse' : ''}`}>
      <Avatar className="mt-1 size-8 shrink-0">
        <AvatarFallback>{isUser ? 'Du' : 'KI'}</AvatarFallback>
      </Avatar>
      <div
        data-testid={isUser ? undefined : 'assistant-message'}
        className={`max-w-[80%] rounded-2xl px-4 py-2 text-sm ${
          isUser ? 'bg-primary text-primary-foreground' : 'bg-muted text-foreground'
        }`}
      >
        {/* rehype-sanitize's DEFAULT schema is used deliberately, never
            extended to allow raw HTML/script — a message's content is
            untrusted (it is, after all, LLM output derived from member
            input) and must never be able to inject a <script>, an
            event-handler attribute, or a javascript: URL. */}
        <div className="markdown-content max-w-none break-words">
          <Markdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeSanitize]}>
            {message.content || '…'}
          </Markdown>
        </div>
        {message.citations && message.citations.length > 0 && (
          <ul className="mt-2 space-y-1 border-t pt-2 text-xs opacity-80">
            {message.citations.map((citation, index) => (
              <li key={index}>
                {citation.url && isSafeCitationUrl(citation.url) ? (
                  <a href={citation.url} target="_blank" rel="noreferrer noopener" className="underline">
                    {citation.title}
                  </a>
                ) : (
                  citation.title
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

export function MessageList({ messages, isLoadingHistory, streaming }: MessageListProps) {
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, streaming?.content]);

  if (isLoadingHistory) {
    return (
      <div className="flex-1 space-y-4 p-4">
        <Skeleton className="h-16 w-2/3" />
        <Skeleton className="ml-auto h-10 w-1/2" />
      </div>
    );
  }

  const showStreamingBubble = streaming && streaming.status !== 'idle' && streaming.status !== 'cancelled';

  return (
    <ScrollArea className="flex-1">
      <div className="mx-auto flex max-w-3xl flex-col gap-4 p-4">
        {messages.length === 0 && !showStreamingBubble && (
          <p className="text-muted-foreground mt-8 text-center text-sm">
            Noch keine Nachrichten. Schreibe unten eine Nachricht, um die Unterhaltung zu beginnen.
          </p>
        )}
        {messages.map((message) => (
          <Bubble key={message.id} message={message} />
        ))}
        {showStreamingBubble && (
          <Bubble
            message={{
              id: 'streaming',
              role: 'ASSISTANT',
              content: streaming.content,
              citations: streaming.citations,
            }}
          />
        )}
        <div ref={bottomRef} />
      </div>
    </ScrollArea>
  );
}
