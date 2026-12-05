'use client';

import Link from 'next/link';
import {
  ReconciliationReportSchema,
  type DocumentVersion,
  type Evidence,
  type ReconciliationReport,
} from '@nexus/contracts';
import { Feedback, StatusBadge } from '@nexus/ui';

export interface DiscrepanciesProps {
  readonly evidence: readonly Evidence[];
  readonly documents: readonly DocumentVersion[];
  readonly proposalId: string | null;
}

export function reconciliationReportFrom(
  evidence: readonly Evidence[],
): { readonly report: ReconciliationReport; readonly evidenceId: string } | null {
  for (const entry of evidence) {
    if (entry.kind !== 'reconciliation_report') {
      continue;
    }
    const facts = entry.capturedFacts;
    if (facts === null || typeof facts !== 'object' || Array.isArray(facts)) {
      continue;
    }
    const parsed = ReconciliationReportSchema.safeParse(
      (facts as { report?: unknown }).report,
    );
    if (parsed.success) {
      return { report: parsed.data, evidenceId: entry.id };
    }
  }
  return null;
}

function signed(amount: string | null): string {
  if (amount === null) {
    return '—';
  }
  const value = BigInt(amount);
  return `${value < 0n ? '−' : ''}${value < 0n ? -value : value}`;
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined) {
    return '—';
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return JSON.stringify(value);
}

export function Discrepancies({ evidence, documents, proposalId }: DiscrepanciesProps) {
  const found = reconciliationReportFrom(evidence);
  if (found === null) {
    return (
      <Feedback variant="empty" title="No reconciliation report" testId="reconciliation-empty">
        The latest revision does not cite a persisted reconciliation report. A waiting extraction or
        enterprise match may still be in progress.
      </Feedback>
    );
  }
  const { report, evidenceId } = found;
  const blocking = report.discrepancies.filter((entry) => entry.severity === 'blocking');
  return (
    <div className="nexus-stack" data-testid="reconciliation-panel">
      <section className="nexus-panel" aria-labelledby="reconciliation-heading">
        <div className="nexus-panel__header">
          <h2 id="reconciliation-heading">Deterministic reconciliation report</h2>
          <StatusBadge tone={report.outcome === 'reconciled' ? 'success' : 'review'}>
            {report.outcome}
          </StatusBadge>
        </div>
        <p className="nexus-hint">
          Rule version {report.ruleVersion} · evidence {evidenceId.slice(0, 8)}… ·{' '}
          {report.discrepancies.length} discrepancy(ies), {blocking.length} blocking.
          Amounts are integer minor units from the server calculation, never a model opinion.
        </p>
        <dl className="nexus-detail-list">
          <div>
            <dt>Invoice</dt>
            <dd data-testid="reconciliation-invoice">
              {report.invoiceNumber.original ?? 'missing identity'}
            </dd>
          </div>
          <div>
            <dt>Observed net / tax / gross</dt>
            <dd data-testid="reconciliation-totals">
              {signed(report.totals.observedNetMinor)} / {signed(report.totals.observedTaxMinor)} /{' '}
              {signed(report.totals.observedGrossMinor)} minor units
            </dd>
          </div>
          <div>
            <dt>Expected net / tax</dt>
            <dd>
              {signed(report.totals.expectedNetMinor)} / {signed(report.totals.expectedTaxMinor)}
            </dd>
          </div>
          <div>
            <dt>Net difference</dt>
            <dd data-testid="reconciliation-difference">
              {signed(report.totals.netDifferenceMinor)}
            </dd>
          </div>
          <div>
            <dt>Report evidence</dt>
            <dd>
              <code>{evidenceId}</code>
            </dd>
          </div>
        </dl>
      </section>

      <section className="nexus-panel" aria-labelledby="discrepancy-heading">
        <div className="nexus-panel__header">
          <h3 id="discrepancy-heading">Discrepancy details</h3>
          <span className="nexus-hint">Expected / observed / difference / rule</span>
        </div>
        {report.discrepancies.length === 0 ? (
          <Feedback variant="notice" title="No discrepancies" testId="discrepancy-empty">
            PO price, received quantity, cumulative invoiced quantity and totals all passed the
            configured tolerances.
          </Feedback>
        ) : (
          <div className="nexus-table-wrap">
            <table className="nexus-table" data-testid="discrepancy-table">
              <thead>
                <tr>
                  <th scope="col">Rule</th>
                  <th scope="col">Severity</th>
                  <th scope="col">Source fields</th>
                  <th scope="col">Expected</th>
                  <th scope="col">Observed</th>
                  <th scope="col">Difference</th>
                  <th scope="col">Resolution</th>
                </tr>
              </thead>
              <tbody>
                {report.discrepancies.map((entry, index) => (
                  <tr key={`${entry.ruleId}-${index}`} data-testid={`discrepancy-${entry.ruleId}`}>
                    <th scope="row">
                      <code>{entry.ruleId}</code>
                    </th>
                    <td>{entry.severity}</td>
                    <td>{entry.sourceFields.join(', ')}</td>
                    <td>{formatValue(entry.expected)}</td>
                    <td>{formatValue(entry.observed)}</td>
                    <td>{formatValue(entry.difference)}</td>
                    <td>{entry.requiredResolution}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <div className="nexus-toolbar">
        <Link className="nexus-button nexus-button--primary" href="/approvals">
          Open the finance approval center
        </Link>
        {proposalId === null ? (
          <span className="nexus-hint">The report has no current proposal revision.</span>
        ) : (
          <span className="nexus-hint">
            The finance decision is bound to whole proposal {proposalId.slice(0, 8)}…; the report
            hash above is cited evidence, not an approval.
          </span>
        )}
        {documents.length === 0 ? null : (
          <span className="nexus-hint">
            Source:{' '}
            {documents.map((document, index) => (
              <span key={document.id}>
                {index > 0 ? ', ' : ''}
                <Link href={`/documents/${document.documentId}`}>{document.originalFilename}</Link>
              </span>
            ))}
          </span>
        )}
      </div>
    </div>
  );
}
