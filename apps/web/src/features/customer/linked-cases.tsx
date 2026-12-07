import Link from 'next/link';
import type { CaseDetail, RunDetail } from '@nexus/contracts';
import { Feedback, StatusBadge } from '@nexus/ui';
import { tourAnchorProps } from '../tour/tour-anchor-attributes';
import type { CustomerModel } from './model';

export interface LinkedCasesProps {
  readonly caseDetail: CaseDetail;
  readonly model: CustomerModel;
  readonly run: RunDetail | null;
}

function linkRole(entityType: string): string {
  if (entityType === 'dependency_root') {
    return 'Linked dependency root (this case is the child)';
  }
  if (entityType === 'dependency_child_supply') {
    return 'A supply investigation requested by the linked root';
  }
  if (entityType === 'dependency_child_reconciliation') {
    return 'B reconciliation investigation requested by the linked root';
  }
  return 'Nexus case link';
}

/**
 * Inspectable causal links across A/B/C. The browser only renders persisted
 * link markers, the typed dependency proposal and the current wait; it never
 * creates a case, result or success claim.
 */
export function LinkedCases({ caseDetail, model, run }: LinkedCasesProps) {
  const caseLinks = caseDetail.entityRefs.filter(
    (ref) => ref.system === 'nexus' && ref.type.startsWith('dependency_'),
  );
  const wait = run?.waitReason ?? null;
  const activeChild = wait !== null && wait.kind === 'dependency' ? wait : null;
  const dependency = model.investigation?.dependency ?? null;
  return (
    <div className="nexus-stack" data-testid="customer-links" {...tourAnchorProps('case.links')}>
      <section className="nexus-panel" aria-labelledby="linked-cases-heading">
        <div className="nexus-panel__header">
          <h2 id="linked-cases-heading">Cross-case links</h2>
          <StatusBadge tone={activeChild === null ? 'neutral' : 'review'}>
            {activeChild === null ? 'No active child wait' : 'Waiting on child'}
          </StatusBadge>
        </div>
        {caseLinks.length === 0 ? (
          <p className="nexus-hint">
            This case has no persisted dependency link. The root case never fabricates a child; the
            typed dependency proposal below is the only hint that one may be required.
          </p>
        ) : (
          <ul data-testid="customer-parent-links">
            {caseLinks.map((ref) => (
              <li key={`${ref.type}:${ref.id}`}>
                <Link href={`/cases/${ref.id}`} data-testid="customer-link-parent">
                  Open linked case {ref.id}
                </Link>{' '}
                — {linkRole(ref.type)}
              </li>
            ))}
          </ul>
        )}
        {activeChild !== null ? (
          <div data-testid="customer-active-child">
            <p>The workflow is waiting on one exact child terminal event/version.</p>
            <dl className="nexus-detail-list">
              <div>
                <dt>Child case</dt>
                <dd>
                  <Link href={`/cases/${activeChild.childCaseId}`} data-testid="customer-link-child">
                    Open child case {activeChild.childCaseId}
                  </Link>
                </dd>
              </div>
              <div>
                <dt>Trigger event</dt>
                <dd>
                  <code>{activeChild.childTriggerEventId}</code>
                </dd>
              </div>
            </dl>
          </div>
        ) : null}
      </section>

      <section className="nexus-panel" aria-labelledby="linked-dependency-heading">
        <div className="nexus-panel__header">
          <h2 id="linked-dependency-heading">Typed dependency proposal</h2>
          {dependency === null ? (
            <StatusBadge tone="neutral">None</StatusBadge>
          ) : (
            <StatusBadge tone="review">{dependency.caseType}</StatusBadge>
          )}
        </div>
        {dependency === null ? (
          <p>No A/B investigation is required by the current deterministic result.</p>
        ) : (
          <div data-testid="customer-link-proposal">
            <dl className="nexus-detail-list">
              <div>
                <dt>Child type</dt>
                <dd>{dependency.caseType}</dd>
              </div>
              <div>
                <dt>Reason</dt>
                <dd>{dependency.reason}</dd>
              </div>
              <div>
                <dt>Proposed scenario</dt>
                <dd>{dependency.proposedIntake.scenario}</dd>
              </div>
              <div>
                <dt>Proposed title</dt>
                <dd>{dependency.proposedIntake.title}</dd>
              </div>
            </dl>
            <p>{dependency.proposedIntake.summary}</p>
            <p className="nexus-hint">
              The linked child is an ordinary A or B case. An operator must attach the matching
              source document to it; only its exact terminal event wakes this parent.
            </p>
          </div>
        )}
      </section>

      <section className="nexus-panel" aria-labelledby="linked-evidence-heading">
        <div className="nexus-panel__header">
          <h2 id="linked-evidence-heading">Linked A/B evidence references</h2>
          <StatusBadge tone="info">Read-only</StatusBadge>
        </div>
        {model.linkedEvidenceIds.length === 0 ? (
          <p className="nexus-hint">
            No A/B evidence id is attached to the current investigation. A billing claim without a
            persisted reconciliation report becomes a dependency, never an invented credit amount.
          </p>
        ) : (
          <ul>
            {model.linkedEvidenceIds.map((id) => (
              <li key={id}>
                <code>{id}</code>
              </li>
            ))}
          </ul>
        )}
        {model.billing !== null ? (
          <dl className="nexus-detail-list">
            <div>
              <dt>B report</dt>
              <dd>
                <code>{model.billing.reportId}</code>
              </dd>
            </div>
            <div>
              <dt>Report hash</dt>
              <dd>
                <code>{model.billing.reportHash.slice(0, 16)}…</code>
              </dd>
            </div>
            <div>
              <dt>Invoice</dt>
              <dd>
                <code>{model.billing.invoiceId}</code> · v{model.billing.invoiceVersion}
              </dd>
            </div>
          </dl>
        ) : (
          <Feedback variant="read-only" title="No linked B report">
            The current investigation does not cite a reconciliation report as its financial
            source.
          </Feedback>
        )}
      </section>
    </div>
  );
}
