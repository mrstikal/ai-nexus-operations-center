import type { CaseHistoryItem, RunDetail } from '@nexus/contracts';
import { DataTable, Feedback, StatusBadge } from '@nexus/ui';
import { ExecutionReceipts } from './execution-receipts';
import { formatUtcTimestamp } from './format';

export interface HistoryProps {
  readonly history: readonly CaseHistoryItem[];
  readonly run: RunDetail | null;
  readonly proposalId: string | null;
  readonly revisionId: string | null;
}

export function History({ history, run, proposalId, revisionId }: HistoryProps) {
  return (
    <div className="nexus-stack" data-testid="case-history">
      <ExecutionReceipts proposalId={proposalId} revisionId={revisionId} />
      <section className="nexus-panel" aria-labelledby="case-history-heading">
        <div className="nexus-panel__header">
          <h2 id="case-history-heading">Case history</h2>
          <StatusBadge tone="info">{history.length}</StatusBadge>
        </div>
        {history.length === 0 ? (
          <Feedback variant="empty" title="No history recorded" testId="history-empty">
            No case audit entries are visible yet.
          </Feedback>
        ) : (
          <ol className="nexus-timeline">
            {history.map((item) => (
              <li key={item.id} className="nexus-timeline__item">
                <div>
                  <StatusBadge tone="info">{item.status}</StatusBadge>
                  <span className="nexus-timeline__time">{formatUtcTimestamp(item.occurredAt)}</span>
                </div>
                <p>{item.summary}</p>
                <p className="nexus-hint">
                  {item.actor.kind} {item.actor.id}
                  {item.actor.roles.length > 0 ? ` · ${item.actor.roles.join(', ')}` : ''} · case
                  version {item.caseVersion}
                </p>
              </li>
            ))}
          </ol>
        )}
      </section>

      <section className="nexus-panel" aria-labelledby="run-steps-heading">
        <div className="nexus-panel__header">
          <h2 id="run-steps-heading">Workflow steps</h2>
          {run ? <StatusBadge tone="info">{run.status}</StatusBadge> : null}
        </div>
        <DataTable
          caption="Persisted workflow journal steps"
          columns={[
            { key: 'step', header: 'Step', render: (row) => <code>{row.stepKey}</code> },
            { key: 'kind', header: 'Kind', render: (row) => row.stepKind },
            {
              key: 'status',
              header: 'Status',
              render: (row) => (
                <StatusBadge tone={row.status === 'succeeded' ? 'success' : row.status === 'permanent_failure' ? 'danger' : 'info'}>
                  {row.status}
                </StatusBadge>
              ),
            },
            {
              key: 'attempts',
              header: 'Attempts',
              align: 'right',
              render: (row) => `${row.attemptCount}/${row.maxAttempts}`,
            },
            { key: 'error', header: 'Error class', render: (row) => row.errorClass ?? '—' },
            {
              key: 'finished',
              header: 'Finished',
              render: (row) => formatUtcTimestamp(row.finishedAt),
            },
          ]}
          rows={run?.steps ?? []}
          rowKey={(row) => row.stepKey}
          testId="run-step-table"
          emptyMessage="No workflow run or steps are visible for this case."
        />
      </section>
    </div>
  );
}
