import { CopyIcon, RotateCcwIcon, SquareIcon } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button.js';
import { Textarea } from '@/components/ui/textarea.js';
import type { StreamingStatus } from '@/hooks/useStreamingMessage.js';

interface MessageComposerProps {
  status: StreamingStatus;
  isTemporary: boolean;
  temporaryToggleLocked: boolean;
  onToggleTemporary: (value: boolean) => void;
  onSend: (content: string) => void;
  onStop: () => void;
  onRegenerate: () => void;
  canRegenerate: boolean;
  lastAssistantContent: string | undefined;
}

export function MessageComposer({
  status,
  isTemporary,
  temporaryToggleLocked,
  onToggleTemporary,
  onSend,
  onStop,
  onRegenerate,
  canRegenerate,
  lastAssistantContent,
}: MessageComposerProps) {
  const [value, setValue] = useState('');
  const isStreaming = status === 'streaming';

  const submit = () => {
    const trimmed = value.trim();
    if (!trimmed || isStreaming) return;
    onSend(trimmed);
    setValue('');
  };

  const handleCopy = async () => {
    if (!lastAssistantContent) return;
    try {
      await navigator.clipboard.writeText(lastAssistantContent);
      toast.success('In die Zwischenablage kopiert.');
    } catch {
      toast.error('Kopieren fehlgeschlagen.');
    }
  };

  return (
    <div className="border-t p-4">
      <div className="mx-auto flex max-w-3xl flex-col gap-2">
        <div className="flex flex-col-reverse flex-wrap items-start justify-between gap-2 sm:flex-row sm:items-center">
          <label
            className="text-muted-foreground flex shrink-0 items-center gap-2 text-sm"
            title="Temporäre Chats werden nicht gespeichert."
          >
            <input
              type="checkbox"
              id="temporary-chat-toggle"
              name="temporaryChat"
              checked={isTemporary}
              disabled={temporaryToggleLocked}
              onChange={(event) => onToggleTemporary(event.target.checked)}
              className="size-4"
            />
            <span className="whitespace-nowrap">
              Temporärer Chat <span className="hidden sm:inline">(wird nicht gespeichert)</span>
            </span>
          </label>

          <div className="flex items-center gap-1">
            {isStreaming ? (
              <Button type="button" variant="outline" size="sm" onClick={onStop}>
                <SquareIcon /> Stoppen
              </Button>
            ) : (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={onRegenerate}
                  disabled={!canRegenerate}
                  title="Antwort erneut generieren"
                >
                  <RotateCcwIcon /> Neu generieren
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void handleCopy()}
                  disabled={!lastAssistantContent}
                  title="Letzte Antwort kopieren"
                >
                  <CopyIcon /> Kopieren
                </Button>
              </>
            )}
          </div>
        </div>

        <div className="flex items-end gap-2">
          <Textarea
            id="message-composer-input"
            name="message"
            value={value}
            onChange={(event) => setValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                submit();
              }
            }}
            placeholder="Schreibe eine Nachricht …"
            rows={2}
            disabled={isStreaming}
            className="flex-1 resize-none"
          />
          <Button type="button" onClick={submit} disabled={isStreaming || value.trim().length === 0}>
            Senden
          </Button>
        </div>
      </div>
    </div>
  );
}
