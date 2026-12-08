'use client';

import type { RunDetail, RunEvent } from '@nexus/contracts';
import { Feedback, StatusBadge } from '@nexus/ui';
import { formatUtcTimestamp } from './format';

const TERMINAL = new Set([
  'completed',
  'failed',
  'cancelled',
]);

export interface ModelCostSummary {
  readonly provider: string | null;
  readonly model: string | null;
  readonly amountMicrousd: string;
  readonly basis: string;
}

export interface RunTraceProps {
  readonly run: RunDetail | null;
  readonly events: readonly RunEvent[];
  readonly connection: 'connecting' | 'live' | 'polling' | 'closed' | 'error';
  readonly cancelling: boolean;
  readonly cancelMessage: string | null;
  readonly modelCost: ModelCostSummary | null;
  readonly canCancel: boolean;
  readonly onCancel: () => void;
}

function eventLine(event: RunEvent): string {
  switch (event.event) {
    case 'step':
      return `${event.data.step} · ${event.data.status} · attempt ${event.data.attempt}${
        event.data.errorClass ? ` · ${event.data.errorClass}` : ''
      }`;
    case 'status':
      return `${event.data.status}${event.data.errorClass ? ` · ${event.data.errorClass}` : ''}`;
    case 'final':
      return `final · ${event.data.caseStatus} · ${event.data.evidenceCount} evidence item(s)`;
    case 'error':
      return `${event.data.code}${event.data.message ? ` · ${event.data.message}` : ''}`;
    case 'text_delta':
      return `provisional text · ${event.data.text.slice(0, 180)}`;
  }
}

export function RunTrace({
  run,
  events,
  connection,
  cancelling,
  cancelMessage,
  modelCost,
  canCancel,
  onCancel,
}: RunTraceProps) {
  if (run === null) {
    return (
      <Feedback variant="empty" title="No workflow run" testId="run-trace-empty">
        No persisted workflow run is visible for this case.
      </Feedback>
    );
  }

  return (
    <div className="nexus-stack" data-testid="run-trace">
      <section className="nexus-panel" aria-labelledby="trace-heading">
        <div className="nexus-panel__header">
          <h2 id="trace-heading">Execution trace</h2>
          <div className="nexus-inline-status">
            <StatusBadge tone="info">{connection}</StatusBadge>
            <StatusBadge tone={run.execution?.mode === 'live' ? 'review' : 'info'}>
              {run.execution?.mode === 'live'
                ? `Live · ${run.execution.configRevision} · cap ${run.execution.maxMicrousd} µUSD`
                : 'Replay · zero actual inference spend'}
            </StatusBadge>
          </div>
        </div>
        <dl className="nexus-detail-list">
          <div>
            <dt>Run ID</dt>
            <dd>
              <code>{run.id}</code>
            </dd>
          </div>
          <div>
            <dt>Status</dt>
            <dd>{run.status}</dd>
          </div>
          <div>
            <dt>Wait reason</dt>
            <dd>{run.waitReason?.kind ?? 'none'}</dd>
          </div>
          <div>
            <dt>Updated</dt>
            <dd>{formatUtcTimestamp(run.updatedAt)}</dd>
          </div>
        </dl>
        <p className="nexus-hint" data-testid="trace-cost-basis">
          {modelCost
            ? `Model ${modelCost.provider ?? 'unknown'}/${modelCost.model ?? 'unknown'} · cost basis ${modelCost.basis} · ${modelCost.amountMicrousd} µUSD.`
            : 'No model cost is recorded for this run.'}{' '}
          Events are redacted step and status records; raw model reasoning is never streamed.
        </p>
        {!TERMINAL.has(run.status) ? (
          canCancel ? (
            <div className="nexus-trace-actions">
              <button
                className="nexus-button nexus-button--danger"
                data-testid="cancel-run"
                disabled={cancelling}
                onClick={() => {
                  if (
                    window.confirm(
                      'Cancel this run? Already committed effects are not rolled back or hidden.',
                    )
                  ) {
                    onCancel();
                  }
                }}
                type="button"
              >
                {cancelling ? 'Cancelling…' : 'Cancel run'}
              </button>
              <p className="nexus-hint">
                Cancellation stops unsent work and shows any partial or unknown effect honestly. It
                is never a rollback.
              </p>
            </div>
          ) : (
            <p className="nexus-hint" data-testid="cancel-readonly">
              Your role is read-only. Run cancellation requires the operator role and is not offered
              here.
            </p>
          )
        ) : null}
        {cancelMessage ? (
          <p
            className={TERMINAL.has(run.status) ? 'nexus-hint' : 'nexus-error-text'}
            data-testid="cancel-message"
            role={TERMINAL.has(run.status) ? 'status' : 'alert'}
          >
            {cancelMessage}
          </p>
        ) : null}
      </section>

      <section className="nexus-panel" aria-labelledby="events-heading">
        <div className="nexus-panel__header">
          <h2 id="events-heading">Persisted events</h2>
          <span className="nexus-hint">{events.length} shown · deduplicated by sequence</span>
        </div>
        {events.length === 0 ? (
          <Feedback variant="empty" title="No persisted events" testId="trace-empty">
            No redacted trace events are visible for this run.
          </Feedback>
        ) : (
          <ol className="nexus-trace" data-testid="trace-events">
            {events.map((event) => (
              <li key={event.id} data-testid="trace-event" className={`nexus-trace__item nexus-trace__item--${event.event}`}>
                <span className="nexus-trace__id">#{event.id}</span>
                <span className="nexus-trace__event">{event.event}</span>
                <span className="nexus-trace__data">{eventLine(event)}</span>
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}
