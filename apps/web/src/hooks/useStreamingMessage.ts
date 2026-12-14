import type { SendMessage } from '@dgta/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch, ApiError } from '../lib/api.js';
import { consumeSseStream } from '../lib/sse.js';

export type StreamingStatus = 'idle' | 'streaming' | 'completed' | 'error' | 'cancelled';

export interface StreamingCitation {
  title: string;
  url?: string | undefined;
  snippet?: string | undefined;
}

export interface UseStreamingMessageResult {
  status: StreamingStatus;
  content: string;
  citations: StreamingCitation[];
  messageId: string | undefined;
  errorTitle: string | undefined;
  errorDetail: string | undefined;
  send: (params: SendMessage) => void;
  cancel: () => void;
}

/**
 * German UI copy for every pre-flight (before-any-SSE-bytes) HTTP status the
 * streaming endpoint can return — see Task 12's interfaces note: 402/409/429
 * /404/400/401 are all ordinary `application/problem+json` responses, never
 * SSE frames. The server's own `detail` text is English/internal
 * (`"Rejected: member_budget_exceeded."` etc.) and is deliberately never
 * shown to the member directly (Global Constraint: German UI copy) — only
 * logged/used for the German message chosen below.
 */
function germanMessageForStatus(error: ApiError): { title: string; detail: string | undefined } {
  switch (error.status) {
    case 402:
      return {
        title: 'Das Nutzungsbudget ist aufgebraucht.',
        detail: 'Bitte versuche es später erneut oder wende dich an eine Administratorin bzw. einen Administrator.',
      };
    case 409:
      return {
        title: 'Es läuft bereits eine Anfrage für diese Unterhaltung.',
        detail: 'Bitte warte, bis die laufende Antwort abgeschlossen ist.',
      };
    case 429: {
      const wait = error.retryAfterSeconds !== undefined ? ` Bitte warte ${error.retryAfterSeconds} Sekunden.` : '';
      return { title: 'Du hast das Ratenlimit erreicht.', detail: `Bitte versuche es gleich erneut.${wait}` };
    }
    case 404:
      return { title: 'Diese Unterhaltung wurde nicht gefunden.', detail: undefined };
    case 400:
      return { title: 'Die Anfrage war ungültig.', detail: undefined };
    case 401:
      return { title: 'Deine Sitzung ist abgelaufen.', detail: 'Bitte melde dich erneut an.' };
    default:
      return { title: 'Ein unerwarteter Fehler ist aufgetreten.', detail: undefined };
  }
}

/**
 * Drives one streamed assistant reply for `conversationId` via
 * `POST /api/conversations/:id/messages/stream`. Checks the response
 * status/content-type BEFORE assuming an SSE stream exists (Task 12's
 * contract: a pre-flight rejection is an ordinary problem+json response,
 * never SSE frames) — `apiFetch` already throws `ApiError` for any non-2xx
 * status, so only the content-type needs an explicit check here.
 *
 * `consumeSseStream` (Task 13's `lib/sse.ts`) does the actual SSE parsing,
 * reusing `@dgta/shared`'s `SseStreamParser` — never re-implemented here.
 */
export function useStreamingMessage(conversationId: string): UseStreamingMessageResult {
  const [status, setStatus] = useState<StreamingStatus>('idle');
  const [content, setContent] = useState('');
  const [citations, setCitations] = useState<StreamingCitation[]>([]);
  const [messageId, setMessageId] = useState<string | undefined>(undefined);
  const [errorTitle, setErrorTitle] = useState<string | undefined>(undefined);
  const [errorDetail, setErrorDetail] = useState<string | undefined>(undefined);
  const abortControllerRef = useRef<AbortController | null>(null);

  // Abort any in-flight stream on unmount (navigating away mid-response) —
  // never leave a fetch/reader running against an unmounted component.
  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
    };
  }, []);

  const send = useCallback(
    (params: SendMessage) => {
      abortControllerRef.current?.abort();
      const controller = new AbortController();
      abortControllerRef.current = controller;

      setStatus('streaming');
      setContent('');
      setCitations([]);
      setMessageId(undefined);
      setErrorTitle(undefined);
      setErrorDetail(undefined);

      void (async () => {
        try {
          const response = await apiFetch(`/api/conversations/${conversationId}/messages/stream`, {
            method: 'POST',
            body: params,
            signal: controller.signal,
          });

          const contentType = response.headers.get('content-type') ?? '';
          if (!contentType.includes('text/event-stream')) {
            throw new Error(`Expected a text/event-stream response, got "${contentType}".`);
          }

          for await (const event of consumeSseStream(response, controller.signal)) {
            switch (event.type) {
              case 'message.started':
                setMessageId(event.data.messageId);
                break;
              case 'message.delta':
                setContent((prev) => prev + event.data.delta);
                break;
              case 'message.citation':
                setCitations((prev) => [...prev, event.data.citation]);
                break;
              case 'message.completed':
                setContent(event.data.content);
                setMessageId(event.data.messageId);
                setStatus('completed');
                break;
              case 'message.cancelled':
                setStatus('cancelled');
                break;
              case 'usage.updated':
                break;
              case 'error':
                setErrorTitle(event.data.title);
                setErrorDetail(event.data.detail);
                setStatus('error');
                break;
            }
          }

          // A clean abort ends consumeSseStream's generator with no error
          // and no terminal event (see lib/sse.ts) — this is the normal,
          // successful outcome of the user clicking "stop", not a failure.
          if (controller.signal.aborted) {
            setStatus('cancelled');
          }
        } catch (err) {
          if (controller.signal.aborted) {
            setStatus('cancelled');
            return;
          }
          if (err instanceof ApiError) {
            const { title, detail } = germanMessageForStatus(err);
            setErrorTitle(title);
            setErrorDetail(detail);
            setStatus('error');
            return;
          }
          // The real (English, developer-facing) error — e.g. a
          // SseStreamEndedError or a "not text/event-stream" guard failure
          // — is logged for debugging only, never shown to the member
          // (Global Constraint: German UI copy for every user-facing
          // string).
          console.error('useStreamingMessage: unexpected error', err);
          setErrorTitle('Ein unerwarteter Fehler ist aufgetreten.');
          setErrorDetail('Bitte versuche es erneut.');
          setStatus('error');
        }
      })();
    },
    [conversationId],
  );

  const cancel = useCallback(() => {
    abortControllerRef.current?.abort();
  }, []);

  return { status, content, citations, messageId, errorTitle, errorDetail, send, cancel };
}
