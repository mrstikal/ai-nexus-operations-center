'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import {
  AssistantConversationDetailSchema,
  AssistantRunSchema,
  CaseHumanInputResponseSchema,
  UuidSchema,
  type ActionProposalDetail,
  type AssistantMode,
  type AssistantRun,
  type AssistantRunStatus,
  type Cost,
  type ReconciliationReport,
  type RunDetail,
  type SupplyCalculationResult,
} from '@nexus/contracts';
import { StatusBadge, UiDescriptorView } from '@nexus/ui';
import { readProblem } from '../../lib/browser';
import { idempotencyKey, loadCsrfToken } from '../../lib/commands';
import {
  ExecutionAdmissionControls,
  type ExecutionLaunchInput,
} from '../execution/controls';
import { buildAssistantDescriptors } from './catalog';
import { AssistantConversation, type AssistantChatMessage } from './conversation';
import { useAssistantStream } from './stream';

export interface AssistantPanelProps {
  readonly caseId: string;
  readonly caseTitle: string;
  readonly run: RunDetail | null;
  readonly proposal: ActionProposalDetail | null;
  readonly calculation: SupplyCalculationResult | null;
  readonly reconciliation: ReconciliationReport | null;
  readonly canOperate: boolean;
  readonly onClarificationSubmitted: (message: string) => void;
  /** Reports only the local panel lifecycle; the tour never opens the assistant. */
  readonly onOpenChange?: (open: boolean) => void;
}

interface ConversationBinding {
  readonly conversationId: string;
  readonly runId: string | null;
}

function bindingKey(caseId: string): string {
  return `nexus.assistant.binding.${caseId}`;
}

function readBinding(caseId: string): ConversationBinding | null {
  try {
    const raw = window.sessionStorage.getItem(bindingKey(caseId));
    if (raw === null) {
      return null;
    }
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const value = parsed as Record<string, unknown>;
    const conversationId = value['conversationId'];
    const runId = value['runId'];
    if (
      typeof conversationId !== 'string' ||
      !UuidSchema.safeParse(conversationId).success
    ) {
      return null;
    }
    if (runId !== null && (typeof runId !== 'string' || !UuidSchema.safeParse(runId).success)) {
      return null;
    }
    return { conversationId, runId: runId as string | null };
  } catch {
    return null;
  }
}

function writeBinding(caseId: string, binding: ConversationBinding | null): void {
  try {
    if (binding === null) {
      window.sessionStorage.removeItem(bindingKey(caseId));
    } else {
      window.sessionStorage.setItem(bindingKey(caseId), JSON.stringify(binding));
    }
  } catch {
    // Session storage can be unavailable in hardened browsers; the panel still works in-page.
  }
}

export function AssistantPanel({
  caseId,
  caseTitle,
  run,
  proposal,
  calculation,
  reconciliation,
  canOperate,
  onClarificationSubmitted,
  onOpenChange,
}: AssistantPanelProps) {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [loadingConversation, setLoadingConversation] = useState(false);
  const [messages, setMessages] = useState<AssistantChatMessage[]>([]);
  const [binding, setBinding] = useState<ConversationBinding | null>(null);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [runQuestion, setRunQuestion] = useState<string | null>(null);
  const [runMode, setRunMode] = useState<AssistantMode | null>(null);
  const [runConfigRevision, setRunConfigRevision] = useState<string | null>(null);
  const [runCost, setRunCost] = useState<Cost | null>(null);
  const [lastRunStatus, setLastRunStatus] = useState<AssistantRunStatus | null>(null);
  const [conversationError, setConversationError] = useState<string | null>(null);
  const [askError, setAskError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [clarificationPending, setClarificationPending] = useState(false);
  const [clarificationError, setClarificationError] = useState<string | null>(null);
  const [clarificationNotice, setClarificationNotice] = useState<string | null>(null);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const stream = useAssistantStream(activeRunId);
  const question = useAssistantQuestion();

  useEffect(() => {
    onOpenChange?.(open);
    return () => onOpenChange?.(false);
  }, [onOpenChange, open]);

  const focusQuestion = useCallback(() => {
    window.setTimeout(() => {
      document.getElementById('assistant-question')?.focus();
    }, 0);
  }, []);

  const close = useCallback(() => {
    setOpen(false);
    window.setTimeout(() => toggleRef.current?.focus(), 0);
  }, []);

  const loadConversation = useCallback(
    async (stored: ConversationBinding) => {
      setLoadingConversation(true);
      setConversationError(null);
      try {
        const response = await fetch(
          `/api/v1/assistant/conversations/${stored.conversationId}`,
          { cache: 'no-store', credentials: 'same-origin' },
        );
        if (!response.ok) {
          const problem = await readProblem(response);
          setConversationError(
            problem.message ?? 'The persisted assistant conversation could not be loaded.',
          );
          return;
        }
        const parsed = AssistantConversationDetailSchema.safeParse(await response.json());
        if (!parsed.success) {
          setConversationError('The persisted assistant conversation was not valid.');
          return;
        }
        let lastStatus: AssistantRunStatus | null = null;
        let lastMode: AssistantMode | null = null;
        let lastCost: Cost | null = null;
        if (stored.runId !== null) {
          const runResponse = await fetch(`/api/v1/assistant/runs/${stored.runId}`, {
            cache: 'no-store',
            credentials: 'same-origin',
          });
          if (runResponse.ok) {
            const runParsed = AssistantRunSchema.safeParse(await runResponse.json());
            if (runParsed.success) {
              lastStatus = runParsed.data.status;
              lastMode = runParsed.data.mode;
              lastCost = runParsed.data.cost;
              setRunQuestion(runParsed.data.question);
              setRunConfigRevision(runParsed.data.configRevision);
            }
          }
        }
        const inProgress =
          lastStatus === 'queued' || lastStatus === 'running';
        // While the latest run is active its answer is rendered by the stream
        // block, so the persisted duplicate is filtered out. A terminal run's
        // messages stand alone and need no second rendering.
        const visible = inProgress && stored.runId !== null
          ? parsed.data.messages.filter((message) => message.runId !== stored.runId)
          : parsed.data.messages;
        setMessages(
          visible.map((message) => ({
            id: message.id,
            role: message.role,
            content: message.content,
            citations: message.citations,
          })),
        );
        setLastRunStatus(lastStatus);
        setRunMode(lastMode);
        setRunCost(lastCost);
        if (inProgress && stored.runId !== null) {
          setActiveRunId(stored.runId);
        }
      } catch {
        setConversationError('The persisted assistant conversation could not reach the server.');
      } finally {
        setLoadingConversation(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (!open || loaded) {
      return;
    }
    setLoaded(true);
    const stored = readBinding(caseId);
    setBinding(stored);
    if (stored !== null) {
      void loadConversation(stored);
    }
    focusQuestion();
  }, [caseId, focusQuestion, loadConversation, loaded, open]);

  async function ask(admissionId: string): Promise<void> {
    const trimmed = question.value.trim();
    if (trimmed === '' || pending) {
      return;
    }
    setPending(true);
    setAskError(null);
    try {
      const token = await loadCsrfToken();
      if (token.token === null) {
        setAskError(token.message ?? 'The security token could not be loaded.');
        return;
      }
      // Commit the previous in-page answer before starting another run so the
      // earlier exchange stays visible in the conversation.
      if (stream.state.final !== null && runQuestion !== null) {
        setMessages((current) => [
          ...current,
          {
            id: `local-user-${String(activeRunId ?? 'previous')}`,
            role: 'user',
            content: runQuestion,
            citations: [],
          },
          {
            id: `local-assistant-${String(activeRunId ?? 'previous')}`,
            role: 'assistant',
            content: stream.state.final?.answer ?? '',
            citations: stream.state.final?.citations ?? [],
          },
        ]);
      }
      const response = await fetch('/api/v1/assistant/runs', {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': token.token,
          'idempotency-key': idempotencyKey(),
        },
        body: JSON.stringify({
          caseId,
          question: trimmed,
          admissionId,
          ...(binding === null ? {} : { conversationId: binding.conversationId }),
        }),
      });
      if (!response.ok) {
        const problem = await readProblem(response);
        setAskError(problem.message ?? 'The assistant run could not be created.');
        return;
      }
      const parsed = AssistantRunSchema.safeParse(await response.json());
      if (!parsed.success) {
        setAskError('The assistant run response was not valid.');
        return;
      }
      const created: AssistantRun = parsed.data;
      const nextBinding: ConversationBinding = {
        conversationId: created.conversationId,
        runId: created.id,
      };
      writeBinding(caseId, nextBinding);
      setBinding(nextBinding);
      setRunQuestion(trimmed);
      setRunMode(created.mode);
      setRunConfigRevision(created.configRevision);
      setRunCost(created.cost);
      setLastRunStatus(created.status);
      setActiveRunId(created.id);
      question.setValue('');
    } catch {
      setAskError('The assistant request could not reach the server.');
    } finally {
      setPending(false);
    }
  }

  async function submitClarification(submission: {
    values: Readonly<Record<string, string>>;
    reason: string;
  }): Promise<void> {
    if (clarificationPending) {
      return;
    }
    setClarificationPending(true);
    setClarificationError(null);
    setClarificationNotice(null);
    try {
      const token = await loadCsrfToken();
      if (token.token === null) {
        setClarificationError(token.message ?? 'The security token could not be loaded.');
        return;
      }
      const fields = Object.entries(submission.values).map(([field, value]) => ({
        field,
        value,
      }));
      const response = await fetch(`/api/v1/cases/${caseId}/input`, {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': token.token,
          'idempotency-key': idempotencyKey(),
        },
        body: JSON.stringify({ fields, reason: submission.reason }),
      });
      if (!response.ok) {
        const problem = await readProblem(response);
        setClarificationError(
          problem.message ?? 'The clarification was rejected by the server.',
        );
        return;
      }
      const parsed = CaseHumanInputResponseSchema.safeParse(await response.json());
      if (!parsed.success) {
        setClarificationError('The clarification response was not valid.');
        return;
      }
      const message = `Human input recorded for ${parsed.data.fields.join(', ')}. The waiting run resumed with the server-validated revision; no assistant text becomes authority.`;
      setClarificationNotice(message);
      onClarificationSubmitted(message);
    } catch {
      setClarificationError('The clarification could not reach the server.');
    } finally {
      setClarificationPending(false);
    }
  }

  function onPanelKeyDown(event: KeyboardEvent<HTMLElement>): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    }
  }

  if (!open) {
    return (
      <div className="nexus-assistant__control">
        <button
          aria-expanded={false}
          aria-controls="case-assistant-panel"
          className="nexus-button nexus-button--quiet"
          data-testid="assistant-toggle"
          onClick={() => {
            setOpen(true);
          }}
          ref={toggleRef}
          type="button"
        >
          Assistant
        </button>
      </div>
    );
  }

  const citations =
    stream.state.final?.citations ??
    [...messages].reverse().find((message) => message.role === 'assistant')?.citations ??
    [];
  const descriptors = buildAssistantDescriptors({
    caseId,
    run,
    proposal,
    calculation,
    reconciliation,
    citations,
  });

  return (
    <div className="nexus-assistant__control">
      <button
        aria-controls="case-assistant-panel"
        aria-expanded
        className="nexus-button nexus-button--quiet"
        data-testid="assistant-toggle"
        onClick={close}
        ref={toggleRef}
        type="button"
      >
        Assistant
      </button>
      <aside
        aria-labelledby="assistant-heading"
        className="nexus-assistant"
        data-testid="assistant-panel"
        id="case-assistant-panel"
        onKeyDown={onPanelKeyDown}
        role="complementary"
      >
        <div className="nexus-panel__header">
          <div>
            <p className="nexus-eyebrow">Contextual read-only helper</p>
            <h2 id="assistant-heading">Case assistant</h2>
            <p className="nexus-hint" data-testid="assistant-case-title">
              {caseTitle}
            </p>
          </div>
          <div className="nexus-inline-status">
            {lastRunStatus !== null ? (
              <StatusBadge tone={lastRunStatus === 'completed' ? 'success' : 'info'}>
                {lastRunStatus}
              </StatusBadge>
            ) : null}
            <button
              aria-label="Close assistant"
              className="nexus-button nexus-button--quiet"
              data-testid="assistant-close"
              onClick={close}
              type="button"
            >
              Close
            </button>
          </div>
        </div>
        <p className="nexus-hint">
          Assistant replies are interpretation over persisted sources, not approval or business
          authority. Primary case controls remain on the workbench.
        </p>
        {activeRunId === null && lastRunStatus !== null ? (
          <p className="nexus-hint" data-testid="assistant-last-run">
            {lastRunStatus} ·{' '}
            <span data-testid="assistant-mode">
              {runMode === 'replay' ? 'Replay' : runMode === 'live' ? 'Live' : 'Mode unknown'}
            </span>{' '}
            {runConfigRevision === null ? null : (
              <>
                · <span data-testid="assistant-config-revision">{runConfigRevision}</span>{' '}
              </>
            )}
            ·{' '}
            <span data-testid="assistant-cost">
              {runMode === 'replay'
                ? 'zero actual spend'
                : runCost === null
                  ? 'cost not reported'
                  : `${runCost.amountMicrousd} µUSD · ${runCost.basis}`}
            </span>
          </p>
        ) : null}
        {!canOperate ? (
          <StatusBadge tone="neutral">Assistant requires the operator role</StatusBadge>
        ) : (
          <>
            {loadingConversation ? (
              <p className="nexus-hint" data-testid="assistant-conversation-loading">
                Loading the persisted conversation…
              </p>
            ) : null}
            {conversationError !== null ? (
              <p className="nexus-error-text" data-testid="assistant-conversation-error" role="alert">
                {conversationError}
              </p>
            ) : null}
            {clarificationNotice !== null ? (
              <p className="nexus-hint" data-testid="assistant-clarification-notice" role="status">
                {clarificationNotice}
              </p>
            ) : null}
            <AssistantConversation
              caseId={caseId}
              messages={messages}
              stream={stream.state}
              question={question.value}
              pending={pending}
              error={askError}
              mode={runMode}
              cost={runCost}
              onQuestionChange={question.setValue}
              onCancel={stream.cancel}
            />
            <ExecutionAdmissionControls
              disabled={!canOperate || question.value.trim() === ''}
              inputParts={[
                'assistant',
                caseId,
                binding?.conversationId ?? '',
                question.value.trim(),
              ]}
              launchTestId="assistant-ask"
              onLaunch={(input: ExecutionLaunchInput) => {
                void ask(input.admissionId);
              }}
              operationKind="assistant"
              pending={
                pending ||
                stream.state.status === 'queued' ||
                stream.state.status === 'running'
              }
              requiredCapabilities={[
                'Case access check for the requested scope',
                'Read-only cases.search, evidence.get and memory.get_approved tools',
                'Structured assistant reply with validated evidence citations',
              ]}
            />
            <div className="nexus-stack" data-testid="assistant-descriptors">
              {descriptors.map((descriptor) => (
                <UiDescriptorView
                  key={`${descriptor.kind}-${
                    'actionRevisionId' in descriptor
                      ? descriptor.actionRevisionId
                      : descriptor.title
                  }`}
                  descriptor={descriptor}
                  context={{ caseId }}
                  onSubmitClarification={(submission) => {
                    void submitClarification(submission);
                  }}
                  clarificationPending={clarificationPending}
                  clarificationError={clarificationError}
                />
              ))}
            </div>
          </>
        )}
      </aside>
    </div>
  );
}

/**
 * Small local hook keeps the question state beside the panel while allowing
 * the presentational conversation to stay stateless.
 */
function useAssistantQuestion(): {
  readonly value: string;
  readonly setValue: (value: string) => void;
} {
  const [value, setValue] = useState('');
  return { value, setValue };
}
