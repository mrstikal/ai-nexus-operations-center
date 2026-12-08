import type {
  ActionProposalDetail,
  CaseDetail,
  DocumentVersion,
  Evidence,
  RunDetail,
  SupplyCalculationResult,
} from '@nexus/contracts';
import { DataTable, StatusBadge } from '@nexus/ui';
import { formatMinor, formatUtcTimestamp } from './format';
import { caseTone } from './case-table';

export interface OverviewProps {
  readonly caseDetail: CaseDetail;
  readonly proposal: ActionProposalDetail | null;
  readonly calculation: SupplyCalculationResult | null;
  readonly recommendation: Evidence | null;
  readonly recommendedOptionId: string | null;
  readonly run: RunDetail | null;
  readonly documents: readonly DocumentVersion[];
  readonly evidenceCount: number;
  readonly evidenceLinkedCount: number;
}

function money(value: string | null): string {
  return formatMinor(value);
}

export function Overview({
  caseDetail,
  proposal,
  calculation,
  recommendation,
  recommendedOptionId,
  run,
  documents,
  evidenceCount,
  evidenceLinkedCount,
}: OverviewProps) {
  const revision = proposal?.revision ?? null;
  const impact = calculation?.impact ?? null;
  const recommendationFacts =
    recommendation === null
      ? null
      : (recommendation.capturedFacts as {
          findingsText?: unknown;
          draft?: { subject?: unknown; body?: unknown };
          recommendedOptionId?: unknown;
        });
  return (
    <div className="nexus-stack" data-testid="case-overview">
      <section className="nexus-panel" aria-labelledby="case-summary-heading">
        <div className="nexus-panel__header">
          <h2 id="case-summary-heading">Case summary</h2>
          <StatusBadge tone={caseTone(caseDetail.status)}>{caseDetail.status}</StatusBadge>
        </div>
        <p>{caseDetail.summary ?? 'No operator summary was recorded.'}</p>
        <dl className="nexus-detail-list">
          <div>
            <dt>Case ID</dt>
            <dd>
              <code>{caseDetail.id}</code>
            </dd>
          </div>
          <div>
            <dt>Version</dt>
            <dd>{caseDetail.version}</dd>
          </div>
          <div>
            <dt>Updated</dt>
            <dd>{formatUtcTimestamp(caseDetail.updatedAt)}</dd>
          </div>
          <div>
            <dt>Terminal reason</dt>
            <dd>{caseDetail.terminalReason ?? '—'}</dd>
          </div>
          <div>
            <dt>Entity references</dt>
            <dd>
              {caseDetail.entityRefs.length === 0
                ? 'No linked enterprise entities recorded.'
                : caseDetail.entityRefs
                    .map((ref) => `${ref.system}:${ref.type}:${ref.id}@${ref.version}`)
                    .join(', ')}
            </dd>
          </div>
        </dl>
      </section>

      {caseDetail.sourceContent ? (
        <section className="nexus-panel" aria-labelledby="case-source-heading">
          <div className="nexus-panel__header">
            <h2 id="case-source-heading">Recorded source content</h2>
            <StatusBadge tone="info">Intake evidence</StatusBadge>
          </div>
          <pre className="nexus-source-text" data-testid="case-source-content">
            {caseDetail.sourceContent}
          </pre>
          <p className="nexus-hint">
            This is the exact non-document content recorded at intake. It is evidence of what was
            received, not an approved request or an enterprise fact.
          </p>
        </section>
      ) : null}

      <div className="nexus-card-grid">
        <section className="nexus-panel" aria-labelledby="proposal-heading">
          <div className="nexus-panel__header">
            <h2 id="proposal-heading">Plan and approval</h2>
            {proposal ? (
              <StatusBadge tone={proposal.proposal.status === 'approved' ? 'success' : 'review'}>
                {proposal.proposal.status}
              </StatusBadge>
            ) : (
              <StatusBadge tone="neutral">No proposal</StatusBadge>
            )}
          </div>
          {proposal && revision ? (
            <dl className="nexus-detail-list">
              <div>
                <dt>Revision</dt>
                <dd>{revision.revisionNumber}</dd>
              </div>
              <div>
                <dt>Plan hash</dt>
                <dd>
                  <code data-testid="plan-hash">{revision.planHash.slice(0, 16)}…</code>
                </dd>
              </div>
              <div>
                <dt>Policy revision</dt>
                <dd>{revision.policyRevision}</dd>
              </div>
              <div>
                <dt>Items</dt>
                <dd>{revision.items.length}</dd>
              </div>
              <div>
                <dt>Required roles</dt>
                <dd>{revision.requiredRoles.join(', ') || 'none'}</dd>
              </div>
              <div>
                <dt>Aggregate impact</dt>
                <dd>{revision.aggregateImpact ? money(revision.aggregateImpact.amountMinor) : 'not financial'}</dd>
              </div>
              <div>
                <dt>Expires</dt>
                <dd>{formatUtcTimestamp(revision.expiresAt)}</dd>
              </div>
            </dl>
          ) : (
            <p>No whole-plan proposal exists. An infeasible or ambiguous case stops before a business write.</p>
          )}
        </section>

        <section className="nexus-panel" aria-labelledby="run-heading">
          <div className="nexus-panel__header">
            <h2 id="run-heading">Run</h2>
            {run ? <StatusBadge tone={run.status === 'completed' ? 'success' : 'info'}>{run.status}</StatusBadge> : null}
          </div>
          {run ? (
            <dl className="nexus-detail-list">
              <div>
                <dt>Definition</dt>
                <dd>
                  {run.definitionName}@{run.definitionVersion}
                </dd>
              </div>
              <div>
                <dt>Execution identity</dt>
                <dd data-testid="run-execution-identity">
                  {run.execution
                    ? `${run.execution.mode} · ${run.execution.configRevision} · cap ${run.execution.maxMicrousd} µUSD · ${run.execution.provenance}`
                    : 'Legacy row without a persisted execution context'}
                </dd>
              </div>
              <div>
                <dt>Actual model usage</dt>
                <dd data-testid="run-model-usage">
                  {run.usage
                    ? `${run.usage.calls} call(s): ${run.usage.liveCalls} live, ${run.usage.replayCalls} replay; settled ${run.usage.settledMicrousd} µUSD; reserved ${run.usage.reservedMicrousd} µUSD; uncertain ${run.usage.uncertainMicrousd} µUSD (${run.usage.uncertainCalls} call(s))`
                    : 'No model call is recorded for this run.'}
                </dd>
              </div>
              <div>
                <dt>Provider attribution</dt>
                <dd data-testid="run-provider-attribution">
                  {run.usage &&
                  (run.usage.requestedModels?.length ||
                    run.usage.reportedProviders?.length ||
                    run.usage.providerRequestIds?.length)
                    ? `requested ${run.usage.requestedModels?.join(', ') ?? 'unknown'} via ${run.usage.requestedTransports?.join(', ') ?? 'unknown'}${run.usage.upstreamConstraints?.length ? ` (upstream ${run.usage.upstreamConstraints.join(', ')})` : ''}; reported ${run.usage.reportedProviders?.join(', ') ?? 'unknown'} / ${run.usage.reportedModels?.join(', ') ?? 'unknown'}; request ${run.usage.providerRequestIds?.join(', ') ?? 'unknown'}`
                    : 'No provider reported a serving identity.'}
                </dd>
              </div>
              <div>
                <dt>Case status</dt>
                <dd>{run.caseStatus}</dd>
              </div>
              <div>
                <dt>Wait</dt>
                <dd>{run.waitReason?.kind ?? 'none'}</dd>
              </div>
              <div>
                <dt>Active time</dt>
                <dd>
                  {Math.round(run.activeMsUsed / 1000)}s / {Math.round(run.activeMsLimit / 1000)}s
                </dd>
              </div>
              <div>
                <dt>Deadline</dt>
                <dd>{formatUtcTimestamp(run.deadlineAt)}</dd>
              </div>
            </dl>
          ) : (
            <p>No workflow run is visible for this case.</p>
          )}
          <p className="nexus-hint" data-testid="evidence-count">
            {evidenceCount === evidenceLinkedCount
              ? `${evidenceCount} evidence record${evidenceCount === 1 ? '' : 's'} linked through the proposal.`
              : `${evidenceCount} of ${evidenceLinkedCount} linked evidence records shown; the in-browser preview is bounded.`}
          </p>
        </section>
      </div>

      <section className="nexus-panel" aria-labelledby="facts-heading">
        <div className="nexus-panel__header">
          <h2 id="facts-heading">Facts, interpretation and uncertainty</h2>
          <StatusBadge tone="info">Deterministic checks first</StatusBadge>
        </div>
        <div className="nexus-fact-list">
          <article className="nexus-fact nexus-fact--verified">
            <p className="nexus-fact__label">verified_fact · calculation</p>
            <p>
              Original PO outstanding {money(impact?.originalPurchaseOrderOutstandingMinor ?? null)}; exposed
              sales value {money(impact?.exposedSalesValueMinor ?? null)}; contractual penalty{' '}
              {money(impact?.contractualPenaltyMinor ?? null)}.
            </p>
            <p>
              Additional procurement commitment{' '}
              {money(impact?.additionalCommitmentMinor ?? null)}; cumulative prior commitment{' '}
              {money(impact?.priorAdditionalCommittedMinor ?? null)}; finance approval{' '}
              {impact?.financeApprovalRequired ? 'required' : 'not required'} at threshold{' '}
              {money(impact?.financeThresholdMinor ?? null)}.
            </p>
            {calculation ? (
              <p>
                As of {formatUtcTimestamp(calculation.asOf)}; infeasible: {String(calculation.infeasible)};
                waiting feasible: {String(calculation.waitingOption.feasible)}; no procurement:{' '}
                {String(calculation.noProcurementRequired)}.
              </p>
            ) : (
              <p>No calculation evidence is visible yet.</p>
            )}
          </article>
          <article className="nexus-fact nexus-fact--interpretation">
            <p className="nexus-fact__label">interpretation · recommendation</p>
            <p>
              {typeof recommendationFacts?.findingsText === 'string' && recommendationFacts.findingsText.length > 0
                ? recommendationFacts.findingsText
                : 'No recommendation interpretation was recorded.'}
            </p>
            {recommendationFacts?.draft ? (
              <p>
                Draft “{String(recommendationFacts.draft.subject ?? '')}”:{' '}
                {String(recommendationFacts.draft.body ?? '')}
              </p>
            ) : null}
            {recommendedOptionId ? (
              <p data-testid="recommended-option">
                Recommended option <code>{recommendedOptionId}</code>; the deterministic ranking,
                prices and rejected offers stay visible in Alternatives.
              </p>
            ) : (
              <p className="nexus-hint">
                No option was recommended for this case; an infeasible or ambiguous result stops
                before a business write.
              </p>
            )}
          </article>
          <article className="nexus-fact nexus-fact--interpretation">
            <p className="nexus-fact__label">assumption · communication draft</p>
            <p>
              The proposed wording is a draft only. It cannot supply a missing price, quantity,
              identity, approval or policy rule; those remain verified facts or unresolved fields.
            </p>
          </article>
          <article className="nexus-fact nexus-fact--unresolved">
            <p className="nexus-fact__label">unresolved · missing data</p>
            {calculation && calculation.missingFields.length > 0 ? (
              <ul>
                {calculation.missingFields.map((field) => (
                  <li key={field}>{field}</li>
                ))}
              </ul>
            ) : (
              <p>No missing fields were reported by the deterministic calculation.</p>
            )}
          </article>
        </div>
      </section>

      <section className="nexus-panel" aria-labelledby="shortage-heading">
        <div className="nexus-panel__header">
          <h2 id="shortage-heading">Shortages by deadline</h2>
        </div>
        <DataTable
          caption="Shortages computed from on-hand stock and confirmed inbound"
          columns={[
            { key: 'product', header: 'Product', render: (row) => <code>{row.productId}</code> },
            { key: 'quantity', header: 'Shortage', align: 'right', render: (row) => row.quantity },
            { key: 'deadline', header: 'Deadline', render: (row) => formatUtcTimestamp(row.deadline) },
            {
              key: 'orders',
              header: 'Affected orders',
              render: (row) => row.orderIds.join(', ') || '—',
            },
          ]}
          rows={calculation?.shortages ?? []}
          rowKey={(row) => `${row.productId}:${row.deadline}`}
          testId="shortage-table"
          emptyMessage="No shortage remains for this plan."
        />
      </section>

      <section className="nexus-panel" aria-labelledby="documents-heading">
        <div className="nexus-panel__header">
          <h2 id="documents-heading">Source documents</h2>
        </div>
        <DataTable
          caption="Documents attached to this case"
          columns={[
            { key: 'file', header: 'File', render: (row) => row.originalFilename },
            { key: 'media', header: 'Media type', render: (row) => row.mediaType },
            { key: 'status', header: 'Status', render: (row) => row.status },
            { key: 'pages', header: 'Pages', render: (row) => row.pageCount ?? 'unknown' },
            { key: 'source', header: 'Source event', render: (row) => row.sourceEventId ?? '—' },
          ]}
          rows={documents}
          rowKey={(row) => row.id}
          testId="case-documents"
          emptyMessage="No document is attached to this case."
        />
      </section>
    </div>
  );
}
