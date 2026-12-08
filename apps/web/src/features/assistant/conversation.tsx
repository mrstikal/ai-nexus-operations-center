'use client';

import type {
  AssistantCitation,
  AssistantMode,
  AssistantSuggestedAction,
  Cost,
} from '@nexus/contracts';
import { Feedback, StatusBadge } from '@nexus/ui';
import { AssistantAnswer, CitationList } from './citations';
import type { AssistantStreamState } from './stream';

export interface AssistantChatMessage {
  readonly id: string;
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly citations: readonly AssistantCitation[];
}

export interface AssistantConversationProps {
  readonly caseId: string;
  readonly messages: readonly AssistantChatMessage[];
  readonly stream: AssistantStreamState;
  readonly question: string;
  readonly pending: boolean;
  readonly error: string | null;
  readonly mode: AssistantMode | null;
  readonly cost: Cost | null;
  readonly onQuestionChange: (value: string) => void;
  /** Omitted when an admitted execution control owns the launch action. */
  readonly onAsk?: () => void;
  readonly onCancel: () => void;
}

function costLabel(mode: AssistantMode | null, cost: Cost | null): string {
  if (mode === 'replay') {
    return 'Replay · zero actual spend';
  }
  if (cost === null) {
    return 'Cost not reported';
  }
  return `${cost.amountMicrousd} µUSD · ${cost.basis}`;
}

function SuggestedAction({
  action,
  caseId,
}: {
  readonly action: AssistantSuggestedAction | null;
  readonly caseId: string;
}) {
  if (action === null || action.kind === 'none') {
    return null;
  }
  if (action.kind === 'propose_action') {
    return (
      <div className="nexus-assistant__suggestion" data-testid="assistant-suggestion">
        <p>{action.summary}</p>
        <p className="nexus-hint">
          The assistant cannot draft, approve, reject or execute an action. Use the typed proposal
          and the approval center.
        </p>
        <a
          className="nexus-button nexus-button--quiet"
          data-testid="assistant-draft-link"
          href="/approvals"
        >
          Review drafts in the approval center
        </a>
      </div>
    );
  }
  if (action.kind === 'clarify') {
    return (
      <div className="nexus-assistant__suggestion" data-testid="assistant-suggestion">
        <p>{action.summary}</p>
        <p className="nexus-hint">
          Use the clarification form when the run waits for input; the server validates and records
          the new revision.
        </p>
      </div>
    );
  }
  return (
    <div className="nexus-assistant__suggestion" data-testid="assistant-suggestion">
      <p>{action.summary}</p>
      <a className="nexus-button nexus-button--quiet" href={`/cases/${caseId}`}>
        Review the case evidence
      </a>
    </div>
  );
}

export function AssistantConversation({
  caseId,
  messages,
  stream,
  question,
  pending,
  error,
  mode,
  cost,
  onQuestionChange,
  onAsk,
  onCancel,
}: AssistantConversationProps) {
  const running = stream.status === 'queued' || stream.status === 'running';
  const final = stream.final;
  const finalMode = final?.mode ?? mode;
  const finalCost = final?.cost ?? cost;

  return (
    <div className="nexus-assistant__conversation">
      {messages.length === 0 && !running && final === null ? (
        <p className="nexus-hint" data-testid="assistant-empty">
          Ask about this case. The assistant can search current cases, read persisted evidence and
          retrieve approved historical experience; it has no write, approval or send capability.
        </p>
      ) : null}

      {messages.length > 0 ? (
        <ol className="nexus-assistant__messages" data-testid="assistant-messages">
          {messages.map((message) => (
            <li
              key={message.id}
              className={`nexus-assistant__message nexus-assistant__message--${message.role}`}
              data-testid={`assistant-message-${message.role}`}
            >
              <p className="nexus-rail-label">
                {message.role === 'user' ? 'You' : 'Assistant'}
              </p>
              <AssistantAnswer text={message.content} testId="assistant-message-text" />
              <CitationList caseId={caseId} citations={message.citations} />
            </li>
          ))}
        </ol>
      ) : null}

      {stream.status !== null || final !== null || stream.provisionalText !== '' ? (
        <section
          className="nexus-assistant__run"
          aria-labelledby="assistant-run-heading"
          data-testid="assistant-run"
        >
          <div className="nexus-panel__header">
            <h3 id="assistant-run-heading">Current answer</h3>
            <div className="nexus-inline-status">
              {stream.status === null ? null : (
                <StatusBadge tone={stream.status === 'completed' ? 'success' : 'info'}>
                  {stream.status}
                </StatusBadge>
              )}
              <span className="nexus-hint" data-testid="assistant-connection">
                {stream.connection}
              </span>
              {finalMode !== null ? (
                <StatusBadge tone="info">
                  <span data-testid="assistant-mode">{finalMode === 'replay' ? 'Replay' : 'Live'}</span>
                </StatusBadge>
              ) : null}
            </div>
          </div>
          <p className="nexus-hint" data-testid="assistant-cost">
            {costLabel(finalMode, finalCost)}
          </p>
          {final?.attribution ? (
            <p className="nexus-hint" data-testid="assistant-attribution">
              Requested {final.attribution.requestedModel ?? 'unknown'} via{' '}
              {final.attribution.requestedTransport ?? 'unknown'}
              {final.attribution.upstreamConstraint === null
                ? ''
                : ` (upstream ${final.attribution.upstreamConstraint})`}
              ; reported {final.attribution.reportedProvider ?? 'unknown'} /{' '}
              {final.attribution.reportedModel ?? 'unknown'}; request{' '}
              {final.attribution.providerRequestId ?? 'not reported'}.
            </p>
          ) : null}
          {stream.statusMessage && running ? (
            <p className="nexus-hint" data-testid="assistant-status-message">
              {stream.statusMessage}
            </p>
          ) : null}
          {stream.connection === 'reconnecting' ? (
            <p className="nexus-hint" data-testid="assistant-reconnect" role="status">
              Stream interrupted. Reconnecting with the persisted event cursor; the run keeps
              executing.
            </p>
          ) : null}
          {stream.tools.length > 0 ? (
            <ul className="nexus-list" data-testid="assistant-tools">
              {stream.tools.map((tool, index) => (
                <li key={`${tool.toolName}-${String(index)}`}>
                  {tool.toolName} · {tool.ok ? 'ok' : 'unavailable'} · {tool.summary}
                </li>
              ))}
            </ul>
          ) : null}
          {stream.provisionalText !== '' && final === null ? (
            <div
              aria-live="off"
              className="nexus-assistant__provisional"
              data-testid="assistant-provisional"
            >
              <p className="nexus-rail-label">Provisional draft · not final</p>
              <p>{stream.provisionalText}</p>
              <p className="nexus-hint">
                Provisional text is not a validated answer and never triggers an action.
              </p>
            </div>
          ) : null}
          {final !== null ? (
            <div data-testid="assistant-final">
              {final.abstained ? (
                <StatusBadge tone="review">Abstained · insufficient evidence</StatusBadge>
              ) : null}
              <AssistantAnswer text={final.answer} testId="assistant-answer" />
              <CitationList caseId={caseId} citations={final.citations} />
              <SuggestedAction action={final.suggestedAction} caseId={caseId} />
              <p
                aria-live="polite"
                className="nexus-hint"
                data-testid="assistant-announcement"
                role="status"
              >
                The assistant answer is ready.
              </p>
            </div>
          ) : null}
          {stream.error !== null ? (
            <Feedback variant="error" title="Assistant failed" testId="assistant-error">
              {stream.error.code}: {stream.error.message}
            </Feedback>
          ) : null}
          {stream.cancelMessage !== null ? (
            <p className="nexus-hint" data-testid="assistant-cancel-message" role="status">
              {stream.cancelMessage}
            </p>
          ) : null}
          {running ? (
            <div className="nexus-form-actions">
              <button
                className="nexus-button nexus-button--danger"
                data-testid="assistant-cancel"
                disabled={stream.cancelling}
                onClick={onCancel}
                type="button"
              >
                {stream.cancelling ? 'Cancelling…' : 'Cancel assistant run'}
              </button>
            </div>
          ) : null}
        </section>
      ) : null}

      <div className="nexus-assistant__ask">
        <label className="nexus-field__label" htmlFor="assistant-question">
          Ask about this case
        </label>
        <textarea
          aria-describedby="assistant-question-hint"
          className="nexus-field__input nexus-field__input--textarea"
          data-testid="assistant-question"
          disabled={pending}
          id="assistant-question"
          maxLength={2000}
          onChange={(event) => onQuestionChange(event.target.value)}
          placeholder="For example: which invoices have a verified discrepancy above EUR 500?"
          rows={3}
          value={question}
        />
        <p className="nexus-hint" id="assistant-question-hint">
          Answers cite persisted evidence. The assistant cannot approve, execute, send or change a
          business record.
        </p>
        <div className="nexus-form-actions">
          {onAsk === undefined ? null : (
            <button
              className="nexus-button nexus-button--primary"
              data-testid="assistant-ask"
              disabled={pending || running || question.trim() === ''}
              onClick={onAsk}
              type="button"
            >
              {pending ? 'Starting…' : 'Ask assistant'}
            </button>
          )}
        </div>
        {error !== null ? (
          <p className="nexus-error-text" data-testid="assistant-ask-error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </div>
  );
}
