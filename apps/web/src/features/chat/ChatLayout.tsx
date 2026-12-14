import type { AssistantSummary } from '@dgta/shared';
import { useQueryClient } from '@tanstack/react-query';
import { MenuIcon, MoonIcon, SunIcon } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button.js';
import { useConversationMessages, useCreateConversation } from '@/hooks/useConversations.js';
import { useStreamingMessage } from '@/hooks/useStreamingMessage.js';
import { apiFetch } from '@/lib/api.js';
import { useTheme } from '@/lib/theme.js';
import { ConversationSidebar } from './ConversationSidebar.js';
import { MessageComposer } from './MessageComposer.js';
import { MessageList, type DisplayMessage } from './MessageList.js';
import { filterUnconfirmedTurns, resolvePendingTurn, type PendingTurn } from './pendingTurns.js';

interface ActiveConversationProps {
  conversationId: string;
  isTemporary: boolean;
  pendingFirstMessage?: string;
}

// Exported (only) so ChatLayout.test.tsx can mount it in isolation under
// <StrictMode> and assert the pendingFirstMessage-send-once guard above —
// not part of this module's intended public surface otherwise (ChatLayout
// itself is the real entry point every other caller should use).
export function ActiveConversation({ conversationId, isTemporary, pendingFirstMessage }: ActiveConversationProps) {
  const queryClient = useQueryClient();
  const stream = useStreamingMessage(conversationId);
  const history = useConversationMessages(isTemporary ? null : conversationId);
  // Optimistic turns not yet confirmed by a (re)fetch of persisted history —
  // for a non-temporary conversation, a turn is dropped from here the
  // moment `fetchedMessages` (the server's authoritative copy, refetched
  // after `message.completed`) already contains its assistant message id,
  // which is exactly how a send-then-refetch cycle avoids ever rendering
  // the same turn twice (once optimistically, once from the server).
  const [pendingTurns, setPendingTurns] = useState<PendingTurn[]>([]);
  const prevStatusRef = useRef(stream.status);
  const activeTurnKeyRef = useRef<string | undefined>(undefined);
  const firstMessageSentRef = useRef(false);

  const fetchedMessages = useMemo<DisplayMessage[]>(
    () =>
      (history.data?.items ?? []).map((message) => ({
        id: message.id,
        role: message.role,
        content: message.content,
      })),
    [history.data],
  );

  const unconfirmedTurns = useMemo(
    () => filterUnconfirmedTurns(pendingTurns, fetchedMessages, isTemporary),
    [pendingTurns, fetchedMessages, isTemporary],
  );

  const messages = useMemo<DisplayMessage[]>(
    () => [
      ...fetchedMessages,
      ...unconfirmedTurns.flatMap((turn) => (turn.assistant ? [turn.user, turn.assistant] : [turn.user])),
    ],
    [fetchedMessages, unconfirmedTurns],
  );

  // Drop fully-confirmed turns from state once nothing references them any
  // more (purely a cleanup for `pendingTurns` itself — `unconfirmedTurns`
  // above already keeps them out of what's rendered before this runs).
  useEffect(() => {
    if (!isTemporary && pendingTurns.length !== unconfirmedTurns.length) {
      setPendingTurns(unconfirmedTurns);
    }
  }, [isTemporary, pendingTurns.length, unconfirmedTurns]);

  const handleSend = (content: string) => {
    const idempotencyKey = crypto.randomUUID();
    activeTurnKeyRef.current = idempotencyKey;
    const userMessage: DisplayMessage = { id: `local-${idempotencyKey}`, role: 'USER', content };
    setPendingTurns((prev) => [...prev, { key: idempotencyKey, user: userMessage }]);

    stream.send({
      content,
      idempotencyKey,
      ...(isTemporary
        ? {
            history: [...fetchedMessages, ...pendingTurns.flatMap((t) => (t.assistant ? [t.user, t.assistant] : [t.user]))].map(
              (m) => ({
                role: m.role === 'USER' ? ('user' as const) : ('assistant' as const),
                content: m.content,
              }),
            ),
          }
        : {}),
    });
  };

  // Runs once per mount (this component is remounted via `key={conversationId}`
  // whenever the active conversation changes — see ChatLayout below) to send
  // the very first message of a brand-new conversation, once this component
  // (and its freshly-constructed useStreamingMessage instance) actually exists.
  //
  // Task 14 fix — found by apps/web/e2e/chat.spec.ts's first real runs
  // against the actual `vite dev` server (the one test in this plan that
  // exercises a real browser against development-mode React, where
  // StrictMode — enabled in main.tsx — is active):
  //
  // A bare `useRef` guard alone is NOT enough here, even though it is the
  // standard fix for most "run exactly once despite StrictMode" effects.
  // StrictMode's double-invoke is mount → synthetic cleanup → mount again,
  // all synchronously in the same commit, BEFORE the browser's event loop
  // gets to run anything else. `useStreamingMessage`'s own unmount effect
  // aborts whatever fetch is currently in flight (correct, desirable
  // behavior for a real navigation-away) — so calling `handleSend`
  // synchronously from THIS effect's first invocation starts a fetch that
  // the synthetic cleanup then immediately aborts, and a ref guard alone
  // only prevents the second invocation from *retrying* it, leaving the
  // turn permanently cancelled with no content (dropped entirely by
  // `resolvePendingTurn`'s empty-cancelled-turn rule — observed as the
  // conversation silently never sending its first message at all).
  //
  // Deferring the actual send past the current synchronous tick (via a 0ms
  // `setTimeout`, cleared by this effect's own cleanup) sidesteps this: the
  // synthetic mount's timeout is always cancelled before it fires, so only
  // the real, surviving mount's timeout ever actually calls `handleSend` —
  // by which point React's StrictMode dance has already fully settled and
  // there is no further synthetic cleanup left to race against.
  useEffect(() => {
    if (!pendingFirstMessage) {
      return undefined;
    }
    const timeoutId = setTimeout(() => {
      if (!firstMessageSentRef.current) {
        firstMessageSentRef.current = true;
        handleSend(pendingFirstMessage);
      }
    }, 0);
    return () => clearTimeout(timeoutId);
    // Deliberately run only once per mount — this component is remounted
    // (key={conversationId}) whenever the active conversation changes, so
    // `pendingFirstMessage` is only ever meant to fire for the mount that
    // introduced it, not on every later render.
  }, []);

  useEffect(() => {
    const prevStatus = prevStatusRef.current;
    prevStatusRef.current = stream.status;
    if (prevStatus === stream.status) return;

    // All three terminal statuses go through the same resolution — see
    // pendingTurns.ts's doc comment for why 'cancelled'/'error' need the
    // same treatment as 'completed' (not just the latter, which was this
    // app's original, buggy behavior: found via real browser verification,
    // see Task 13's report).
    if (stream.status === 'completed' || stream.status === 'cancelled' || stream.status === 'error') {
      const turnKey = activeTurnKeyRef.current;
      setPendingTurns((prev) =>
        resolvePendingTurn({
          turns: prev,
          turnKey,
          outcome: stream.status as 'completed' | 'cancelled' | 'error',
          messageId: stream.messageId,
          content: stream.content,
          citations: stream.citations,
          isTemporary,
        }),
      );
      if (!isTemporary) {
        void queryClient.invalidateQueries({ queryKey: ['conversations', conversationId, 'messages'] });
      }
    }
    if (stream.status === 'error' && stream.errorTitle) {
      toast.error(stream.errorTitle, stream.errorDetail ? { description: stream.errorDetail } : undefined);
    }
    // Intentionally keyed on stream.status alone — the effect only ever
    // needs to react to a status *transition*, and the closed-over
    // `stream`/`fetchedMessages`/`isTemporary` values read inside are
    // always this render's current ones regardless.
  }, [stream.status]);

  const handleStop = () => {
    stream.cancel();
    void apiFetch(`/api/conversations/${conversationId}/cancel`, { method: 'POST' }).catch(() => {
      // Best effort: the local stream is already aborted either way.
    });
  };

  const lastUserMessage = [...messages].reverse().find((m) => m.role === 'USER');
  const lastAssistantMessage = [...messages].reverse().find((m) => m.role === 'ASSISTANT');

  const handleRegenerate = () => {
    if (!lastUserMessage || stream.status === 'streaming') return;
    handleSend(lastUserMessage.content);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <MessageList
        messages={messages}
        isLoadingHistory={!isTemporary && history.isLoading}
        {...(stream.status === 'streaming'
          ? {
              streaming: {
                status: stream.status,
                content: stream.content,
                citations: stream.citations,
              },
            }
          : {})}
      />
      <MessageComposer
        status={stream.status}
        isTemporary={isTemporary}
        temporaryToggleLocked
        onToggleTemporary={() => {
          // No-op once a conversation exists — isTemporary is fixed at
          // creation time (see CreateConversationSchema). The checkbox is
          // rendered disabled in this state; see MessageComposer.
        }}
        onSend={handleSend}
        onStop={handleStop}
        onRegenerate={handleRegenerate}
        canRegenerate={Boolean(lastUserMessage) && stream.status !== 'streaming'}
        lastAssistantContent={lastAssistantMessage?.content}
      />
    </div>
  );
}

interface NewConversationComposerProps {
  onCreate: (firstMessage: string, isTemporary: boolean) => void;
}

function NewConversationComposer({ onCreate }: NewConversationComposerProps) {
  const [isTemporary, setIsTemporary] = useState(false);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-1 items-center justify-center p-8">
        <p className="text-muted-foreground text-center text-sm">
          Beginne eine neue Unterhaltung, indem du unten eine Nachricht schreibst.
        </p>
      </div>
      <MessageComposer
        status="idle"
        isTemporary={isTemporary}
        temporaryToggleLocked={false}
        onToggleTemporary={setIsTemporary}
        onSend={(content) => onCreate(content, isTemporary)}
        onStop={() => {
          // Nothing to stop — no request is in flight before a conversation exists.
        }}
        onRegenerate={() => {
          // Nothing to regenerate yet.
        }}
        canRegenerate={false}
        lastAssistantContent={undefined}
      />
    </div>
  );
}

export function ChatLayout({ assistant }: { assistant: AssistantSummary }) {
  const { theme, toggleTheme } = useTheme();
  const createConversation = useCreateConversation();
  const [selected, setSelected] = useState<{ id: string; isTemporary: boolean } | null>(null);
  const [pendingFirstMessage, setPendingFirstMessage] = useState<string | undefined>(undefined);
  // Below the `md` breakpoint the sidebar is an off-canvas drawer (hidden by
  // default, toggled by the header's menu button) instead of a permanently
  // visible 288px-wide column — at a phone width that column alone would
  // leave barely 100px for the chat area itself.
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);

  const handleLogout = async () => {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } finally {
      window.location.assign('/login');
    }
  };

  const handleCreateAndSend = async (content: string, isTemporary: boolean) => {
    try {
      const conversation = await createConversation.mutateAsync({ assistantSlug: assistant.slug, isTemporary });
      setPendingFirstMessage(content);
      setSelected({ id: conversation.id, isTemporary: conversation.isTemporary });
    } catch {
      toast.error('Chat konnte nicht erstellt werden.');
    }
  };

  return (
    <div className="flex h-dvh flex-col">
      <header className="flex items-center justify-between gap-2 border-b px-4 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="md:hidden"
            onClick={() => setMobileSidebarOpen(true)}
            aria-label="Unterhaltungen anzeigen"
          >
            <MenuIcon />
          </Button>
          <div className="min-w-0">
            <h1 className="truncate font-semibold">{assistant.name}</h1>
            <p className="text-muted-foreground truncate text-xs">{assistant.description}</p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button type="button" variant="ghost" size="icon-sm" onClick={toggleTheme} aria-label="Farbschema wechseln">
            {theme === 'dark' ? <SunIcon /> : <MoonIcon />}
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => void handleLogout()}>
            Abmelden
          </Button>
        </div>
      </header>

      <div className="relative flex min-h-0 flex-1">
        {mobileSidebarOpen && (
          <button
            type="button"
            aria-label="Unterhaltungen schließen"
            className="fixed inset-0 z-30 bg-black/50 md:hidden"
            onClick={() => setMobileSidebarOpen(false)}
          />
        )}
        <div
          className={`fixed inset-y-0 left-0 z-40 transition-transform duration-200 md:static md:z-auto md:translate-x-0 ${
            mobileSidebarOpen ? 'translate-x-0' : '-translate-x-full'
          }`}
        >
          <ConversationSidebar
            selectedConversationId={selected?.id ?? null}
            onSelect={(id) => {
              setPendingFirstMessage(undefined);
              setSelected(id ? { id, isTemporary: false } : null);
              setMobileSidebarOpen(false);
            }}
          />
        </div>

        {selected ? (
          <ActiveConversation
            key={selected.id}
            conversationId={selected.id}
            isTemporary={selected.isTemporary}
            {...(pendingFirstMessage ? { pendingFirstMessage } : {})}
          />
        ) : (
          <NewConversationComposer onCreate={(content, isTemporary) => void handleCreateAndSend(content, isTemporary)} />
        )}
      </div>
    </div>
  );
}
