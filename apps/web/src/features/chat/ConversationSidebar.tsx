import type { ConversationResponse } from '@dgta/shared';
import { MoreVerticalIcon, PlusIcon } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button.js';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu.js';
import { Input } from '@/components/ui/input.js';
import { ScrollArea } from '@/components/ui/scroll-area.js';
import { Skeleton } from '@/components/ui/skeleton.js';
import {
  useConversations,
  useDeleteConversation,
  useRenameConversation,
} from '@/hooks/useConversations.js';

const dateFormatter = new Intl.DateTimeFormat('de-DE', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Europe/Berlin',
});

interface ConversationSidebarProps {
  selectedConversationId: string | null;
  onSelect: (id: string | null) => void;
}

export function ConversationSidebar({ selectedConversationId, onSelect }: ConversationSidebarProps) {
  const conversations = useConversations();
  const renameConversation = useRenameConversation();
  const deleteConversation = useDeleteConversation();
  const [renameTarget, setRenameTarget] = useState<ConversationResponse | null>(null);
  const [renameValue, setRenameValue] = useState('');

  // Temporary conversations are deliberately never shown here, even though
  // the API currently lists them (an open product question Task 9's
  // interfaces note left unresolved) — see useConversations.ts's comment.
  const items = (conversations.data?.items ?? []).filter((conversation) => !conversation.isTemporary);

  const handleRenameSubmit = () => {
    if (!renameTarget || !renameValue.trim()) return;
    renameConversation.mutate(
      { id: renameTarget.id, title: renameValue.trim() },
      {
        onSuccess: () => setRenameTarget(null),
        onError: () => toast.error('Umbenennen fehlgeschlagen.'),
      },
    );
  };

  const handleDelete = (conversation: ConversationResponse) => {
    if (!window.confirm(`"${conversation.title ?? 'Unbenannter Chat'}" wirklich löschen?`)) {
      return;
    }
    deleteConversation.mutate(conversation.id, {
      onSuccess: () => {
        if (selectedConversationId === conversation.id) {
          onSelect(null);
        }
      },
      onError: () => toast.error('Löschen fehlgeschlagen.'),
    });
  };

  return (
    <div data-testid="conversation-sidebar" className="bg-sidebar flex h-full w-72 shrink-0 flex-col border-r">
      <div className="p-2">
        <Button type="button" className="w-full justify-start" variant="outline" onClick={() => onSelect(null)}>
          <PlusIcon /> Neuer Chat
        </Button>
      </div>

      <ScrollArea className="flex-1">
        <div className="flex flex-col gap-1 p-2">
          {conversations.isLoading &&
            Array.from({ length: 4 }).map((_, index) => <Skeleton key={index} className="h-10 w-full" />)}

          {conversations.isError && (
            <p className="text-destructive p-2 text-sm">Unterhaltungen konnten nicht geladen werden.</p>
          )}

          {!conversations.isLoading && items.length === 0 && (
            <p className="text-muted-foreground p-2 text-sm">Noch keine Unterhaltungen.</p>
          )}

          {items.map((conversation) => (
            <div
              key={conversation.id}
              className={`group flex items-center gap-1 rounded-md ${
                conversation.id === selectedConversationId ? 'bg-sidebar-accent' : 'hover:bg-sidebar-accent/50'
              }`}
            >
              <button
                type="button"
                onClick={() => onSelect(conversation.id)}
                className="min-w-0 flex-1 truncate px-2 py-2 text-left text-sm"
                title={dateFormatter.format(new Date(conversation.createdAt))}
              >
                {conversation.title ?? 'Unbenannter Chat'}
              </button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="mr-1 opacity-0 group-hover:opacity-100 data-[state=open]:opacity-100"
                    aria-label="Chat-Optionen"
                  >
                    <MoreVerticalIcon />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem
                    onSelect={() => {
                      setRenameTarget(conversation);
                      setRenameValue(conversation.title ?? '');
                    }}
                  >
                    Umbenennen
                  </DropdownMenuItem>
                  <DropdownMenuItem variant="destructive" onSelect={() => handleDelete(conversation)}>
                    Löschen
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          ))}
        </div>
      </ScrollArea>

      <Dialog open={renameTarget !== null} onOpenChange={(open) => !open && setRenameTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Chat umbenennen</DialogTitle>
          </DialogHeader>
          <Input
            id="conversation-rename-title"
            name="title"
            value={renameValue}
            onChange={(event) => setRenameValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') handleRenameSubmit();
            }}
            autoFocus
            maxLength={200}
          />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setRenameTarget(null)}>
              Abbrechen
            </Button>
            <Button type="button" onClick={handleRenameSubmit} disabled={!renameValue.trim()}>
              Speichern
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
