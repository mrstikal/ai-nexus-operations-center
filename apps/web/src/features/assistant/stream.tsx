'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AssistantEventDataSchema,
  AssistantRunSchema,
  type AssistantFinalEventData,
  type AssistantRunStatus,
  type AssistantToolEventData,
} from '@nexus/contracts';
import { loadCsrfToken } from '../../lib/commands';

export type AssistantConnection =
  | 'idle'
  | 'connecting'
  | 'live'
  | 'reconnecting'
  | 'closed'
  | 'error';

export interface AssistantStreamState {
  readonly connection: AssistantConnection;
  readonly status: AssistantRunStatus | null;
  readonly statusMessage: string | null;
  readonly tools: readonly AssistantToolEventData[];
  readonly provisionalText: string;
  readonly final: AssistantFinalEventData | null;
  readonly error: { readonly code: string; readonly message: string } | null;
  readonly cancelMessage: string | null;
  readonly cancelling: boolean;
}

const EMPTY: AssistantStreamState = {
  connection: 'idle',
  status: null,
  statusMessage: null,
  tools: [],
  provisionalText: '',
  final: null,
  error: null,
  cancelMessage: null,
  cancelling: false,
};

const MAX_PROVISIONAL = 8000;
const RECONNECT_DELAYS = [750, 1500, 3000, 5000];

/**
 * Subscribes to persisted assistant SSE. The proxy can close the long-lived
 * connection; the hook reconnects with Last-Event-ID/after so the client sees a
 * visible reconnect state instead of silently losing progress. A disconnect
 * never cancels the run: cancellation is the explicit request below.
 */
export function useAssistantStream(runId: string | null): {
  readonly state: AssistantStreamState;
  readonly cancel: () => void;
} {
  const [state, setState] = useState<AssistantStreamState>(EMPTY);
  const sourceRef = useRef<EventSource | null>(null);
  const timerRef = useRef<number | null>(null);
  const lastIdRef = useRef(0);
  const terminalRef = useRef(false);
  const attemptRef = useRef(0);
  const runIdRef = useRef<string | null>(null);

  const closeSource = useCallback(() => {
    sourceRef.current?.close();
    sourceRef.current = null;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => {
    closeSource();
    lastIdRef.current = 0;
    terminalRef.current = false;
    attemptRef.current = 0;
    runIdRef.current = runId;
    setState(EMPTY);
    if (runId === null) {
      return;
    }

    let stopped = false;

    const connect = (): void => {
      if (stopped) {
        return;
      }
      setState((current) => ({
        ...current,
        connection: attemptRef.current === 0 ? 'connecting' : 'reconnecting',
      }));
      const source = new EventSource(
        `/api/v1/assistant/runs/${runId}/events?after=${lastIdRef.current}`,
      );
      sourceRef.current = source;

      const handle = (event: MessageEvent<string>): void => {
        if (stopped) {
          return;
        }
        const sequence = Number(event.lastEventId);
        if (!Number.isInteger(sequence) || sequence < 0 || sequence < lastIdRef.current) {
          return;
        }
        let payload: unknown;
        try {
          payload = JSON.parse(event.data);
        } catch {
          setState((current) => ({ ...current, connection: 'error' }));
          return;
        }
        if (
          payload === null ||
          typeof payload !== 'object' ||
          (payload as { kind?: unknown }).kind !== event.type
        ) {
          return;
        }
        const parsed = AssistantEventDataSchema.safeParse(payload);
        if (!parsed.success) {
          return;
        }
        lastIdRef.current = sequence;
        const data = parsed.data;
        if (data.kind === 'status') {
          setState((current) => ({
            ...current,
            connection: 'live',
            status: data.status,
            statusMessage: data.message,
          }));
        } else if (data.kind === 'tool') {
          setState((current) => ({
            ...current,
            connection: 'live',
            tools: [...current.tools, data].slice(-6),
          }));
        } else if (data.kind === 'text_delta') {
          setState((current) => ({
            ...current,
            connection: 'live',
            provisionalText: `${current.provisionalText}${data.text}`.slice(
              -MAX_PROVISIONAL,
            ),
          }));
        } else if (data.kind === 'final') {
          terminalRef.current = true;
          setState((current) => ({
            ...current,
            connection: 'closed',
            status: 'completed',
            final: data,
            error: null,
          }));
          closeSource();
        } else if (data.kind === 'error') {
          terminalRef.current = true;
          setState((current) => ({
            ...current,
            connection: 'error',
            status: 'failed',
            error: { code: data.code, message: data.message },
          }));
          closeSource();
        }
      };

      for (const type of ['status', 'tool', 'text_delta', 'final', 'error'] as const) {
        source.addEventListener(type, handle as EventListener);
      }
      source.onopen = () => {
        attemptRef.current = 0;
        if (!stopped) {
          setState((current) => ({ ...current, connection: 'live' }));
        }
      };
      source.onerror = () => {
        source.close();
        sourceRef.current = null;
        if (stopped || terminalRef.current || runIdRef.current !== runId) {
          return;
        }
        const attempt = attemptRef.current;
        attemptRef.current = Math.min(attempt + 1, RECONNECT_DELAYS.length - 1);
        setState((current) => ({
          ...current,
          connection: 'reconnecting',
        }));
        timerRef.current = window.setTimeout(
          connect,
          RECONNECT_DELAYS[Math.min(attempt, RECONNECT_DELAYS.length - 1)],
        );
      };
    };

    connect();

    return () => {
      stopped = true;
      closeSource();
    };
  }, [closeSource, runId]);

  const cancel = useCallback((): void => {
    const target = runIdRef.current;
    if (target === null) {
      return;
    }
    setState((current) => ({ ...current, cancelling: true, cancelMessage: null }));
    void (async () => {
      try {
        const token = await loadCsrfToken();
        if (token.token === null) {
          setState((current) => ({
            ...current,
            cancelling: false,
            cancelMessage: token.message ?? 'The security token could not be loaded.',
          }));
          return;
        }
        const response = await fetch(
          `/api/v1/assistant/runs/${target}/cancel`,
          {
            method: 'POST',
            cache: 'no-store',
            credentials: 'same-origin',
            headers: { 'x-csrf-token': token.token },
          },
        );
        if (!response.ok) {
          setState((current) => ({
            ...current,
            cancelling: false,
            cancelMessage:
              response.status === 409
                ? 'The assistant run already reached a terminal state.'
                : 'Cancellation was rejected; the run may still be active.',
          }));
          return;
        }
        const parsed = AssistantRunSchema.safeParse(await response.json());
        terminalRef.current = true;
        setState((current) => ({
          ...current,
          cancelling: false,
          status: parsed.success ? parsed.data.status : 'cancelled',
          cancelMessage: 'Cancellation recorded. Persisted events remain visible.',
        }));
        closeSource();
      } catch {
        setState((current) => ({
          ...current,
          cancelling: false,
          cancelMessage: 'Cancellation could not reach the server.',
        }));
      }
    })();
  }, [closeSource]);

  return { state, cancel };
}
