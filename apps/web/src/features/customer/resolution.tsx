import type { CustomerInvestigation, CustomerResolutionOption } from '@nexus/contracts';
import { DataTable, Feedback, StatusBadge, type StatusTone } from '@nexus/ui';
import { tourAnchorProps } from '../tour/tour-anchor-attributes';
import { formatMinor, formatUtcTimestamp } from '../cases/format';

function statusTone(status: CustomerInvestigation['status']): StatusTone {
  switch (status) {
    case 'ready':
      return 'success';
    case 'needs_input':
      return 'review';
    case 'dependency_required':
      return 'info';
    default:
      return 'danger';
  }
}

function optionTone(option: CustomerResolutionOption): StatusTone {
  if (option.eligible) {
    return 'success';
  }
  return option.kind === 'escalation' ? 'danger' : 'neutral';
}

export interface ResolutionProps {
  readonly investigation: CustomerInvestigation | null;
}

/**
 * Deterministic eligibility and impact view. A resolution option is not an
 * approval and never executes from this panel.
 */
export function Resolution({ investigation }: ResolutionProps) {
  if (investigation === null) {
    return (
      <div {...tourAnchorProps('case.resolution')}>
        <Feedback variant="empty" title="No investigation result yet" testId="customer-resolution-empty">
          The deterministic customer investigation has not produced a result. The workflow will
          request exact identity or more facts instead of guessing.
        </Feedback>
      </div>
    );
  }
  const impacts = investigation.impacts;
  return (
    <div className="nexus-stack" data-testid="customer-resolution" {...tourAnchorProps('case.resolution')}>
      <section className="nexus-panel" aria-labelledby="resolution-heading">
        <div className="nexus-panel__header">
          <h2 id="resolution-heading">Deterministic resolution</h2>
          <StatusBadge tone={statusTone(investigation.status)}>
            {investigation.status.replaceAll('_', ' ')}
          </StatusBadge>
        </div>
        <dl className="nexus-detail-list">
          <div>
            <dt>Intent</dt>
            <dd>{investigation.intent.replaceAll('_', ' ')}</dd>
          </div>
          <div>
            <dt>Identity match</dt>
            <dd>{investigation.identityMatch}</dd>
          </div>
          <div>
            <dt>Context captured</dt>
            <dd>{formatUtcTimestamp(investigation.contextCapturedAt)}</dd>
          </div>
          <div>
            <dt>Reason</dt>
            <dd>{investigation.reason ?? '—'}</dd>
          </div>
          <div>
            <dt>Linked evidence</dt>
            <dd data-testid="customer-linked-evidence">
              {investigation.linkedEvidenceIds.length === 0
                ? 'No linked A/B evidence reference.'
                : investigation.linkedEvidenceIds.join(', ')}
            </dd>
          </div>
        </dl>
        {investigation.missingFields.length > 0 ? (
          <Feedback variant="notice" title="More exact input is required">
            <ul>
              {investigation.missingFields.map((field) => (
                <li key={field}>{field}</li>
              ))}
            </ul>
          </Feedback>
        ) : null}
      </section>

      <section className="nexus-panel" aria-labelledby="resolution-options-heading">
        <div className="nexus-panel__header">
          <h2 id="resolution-options-heading">Allowed resolutions</h2>
          <span className="nexus-hint">Computed from authoritative facts</span>
        </div>
        <DataTable
          caption="Eligible and rejected customer resolutions"
          columns={[
            {
              key: 'kind',
              header: 'Resolution',
              render: (row) => row.kind.replaceAll('_', ' '),
            },
            {
              key: 'eligible',
              header: 'Eligible',
              render: (row) => (
                <StatusBadge tone={optionTone(row)}>{row.eligible ? 'yes' : 'no'}</StatusBadge>
              ),
            },
            {
              key: 'action',
              header: 'Action kind',
              render: (row) =>
                row.allowedActionKind === null ? 'none (status or escalation)' : row.allowedActionKind,
            },
            {
              key: 'quantity',
              header: 'Quantity',
              align: 'right',
              render: (row) => row.quantity ?? '—',
            },
            {
              key: 'amount',
              header: 'Amount',
              align: 'right',
              render: (row) => (row.amountMinor === null ? '—' : formatMinor(row.amountMinor)),
            },
            {
              key: 'status',
              header: 'Detail',
              render: (row) => (
                <span>
                  {row.detail}
                  {row.reason === null ? '' : ` (${row.reason})`}
                </span>
              ),
            },
          ]}
          rows={investigation.resolutions}
          rowKey={(row) => row.kind}
          testId="customer-resolution-table"
          emptyMessage="No resolution option was produced."
        />
      </section>

      <div className="nexus-card-grid">
        <section className="nexus-panel" aria-labelledby="customer-impacts-heading">
          <div className="nexus-panel__header">
            <h2 id="customer-impacts-heading">Exact impacts</h2>
            <StatusBadge tone="info">Not model-estimated</StatusBadge>
          </div>
          <dl className="nexus-detail-list" data-testid="customer-impacts">
            <div>
              <dt>Late calendar days</dt>
              <dd>{impacts.lateCalendarDays}</dd>
            </div>
            <div>
              <dt>Delay penalty</dt>
              <dd>{formatMinor(impacts.delayPenaltyMinor)}</dd>
            </div>
            <div>
              <dt>Return quantity</dt>
              <dd>{impacts.returnQuantity ?? '—'}</dd>
            </div>
            <div>
              <dt>Replacement quantity</dt>
              <dd>{impacts.replacementQuantity ?? '—'}</dd>
            </div>
            <div>
              <dt>Available stock</dt>
              <dd>{impacts.availableStock ?? '—'}</dd>
            </div>
            <div>
              <dt>Billing discrepancy</dt>
              <dd>{formatMinor(impacts.billingDiscrepancyMinor)}</dd>
            </div>
            <div>
              <dt>Delivery address confirmed</dt>
              <dd>{impacts.deliveryAddressConfirmed ? 'yes' : 'no'}</dd>
            </div>
          </dl>
        </section>

        <section className="nexus-panel" aria-labelledby="customer-dependency-heading">
          <div className="nexus-panel__header">
            <h2 id="customer-dependency-heading">Linked A/B dependency</h2>
            {investigation.dependency === null ? (
              <StatusBadge tone="neutral">None</StatusBadge>
            ) : (
              <StatusBadge tone="review">{investigation.dependency.caseType}</StatusBadge>
            )}
          </div>
          {investigation.dependency === null ? (
            <p>This request does not require a linked A or B investigation.</p>
          ) : (
            <div data-testid="customer-dependency-proposal">
              <dl className="nexus-detail-list">
                <div>
                  <dt>Child type</dt>
                  <dd>{investigation.dependency.caseType}</dd>
                </div>
                <div>
                  <dt>Reason</dt>
                  <dd>{investigation.dependency.reason}</dd>
                </div>
                <div>
                  <dt>Proposed title</dt>
                  <dd>{investigation.dependency.proposedIntake.title}</dd>
                </div>
                <div>
                  <dt>Proposed scenario</dt>
                  <dd>{investigation.dependency.proposedIntake.scenario}</dd>
                </div>
              </dl>
              <p className="nexus-hint">{investigation.dependency.proposedIntake.summary}</p>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
