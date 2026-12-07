'use client';

import type { Evidence, VerificationReviewReason, VerificationView } from '@nexus/contracts';
import { Feedback, StatusBadge } from '@nexus/ui';
import { tourAnchorProps } from '../tour/tour-anchor-attributes';
import { DisagreementForm } from './disagreement-form';

const REASON_LABELS: Record<VerificationReviewReason, string> = {
  live_consequential: 'Live consequential recommendation',
  contradictory_evidence: 'Contradictory evidence',
  uncertain_interpretation: 'Uncertain interpretation affecting the action',
};

const STATUS_LABELS: Record<VerificationView['status'], string> = {
  not_required: 'No review required',
  supported: 'Supported',
  disputed: 'Disputed',
  insufficient: 'Insufficient evidence',
  unavailable: 'Reviewer unavailable',
  acknowledged: 'Interpretive dispute acknowledged',
};

function statusTone(status: VerificationView['status']) {
  if (status === 'supported' || status === 'acknowledged') {
    return 'success' as const;
  }
  if (status === 'disputed' || status === 'insufficient' || status === 'unavailable') {
    return 'danger' as const;
  }
  return 'neutral' as const;
}

function sourceLabel(evidence: Evidence): string {
  const reference = evidence.sourceRef;
  if (reference !== null) {
    return `${reference.system} ${reference.type} v${reference.version}`;
  }
  return evidence.kind;
}

export interface VerificationPanelProps {
  readonly caseId: string;
  readonly verification: VerificationView;
  readonly evidence: readonly Evidence[];
  readonly canOperate: boolean;
  /** True only while the case run waits for human input, which is when the workbench offers the input form. */
  readonly awaitingHumanInput: boolean;
  readonly onSubmitted: (message: string) => void;
}

export function VerificationPanel({
  caseId,
  verification,
  evidence,
  canOperate,
  awaitingHumanInput,
  onSubmitted,
}: VerificationPanelProps) {
  const evidenceById = new Map(evidence.map((entry) => [entry.id, entry]));
  const reviewed = verification.status !== 'not_required';
  return (
    <div className="nexus-stack" data-testid="verification-panel" {...tourAnchorProps('case.verification.summary')}>
      <section className="nexus-panel" aria-labelledby="verification-heading">
        <div className="nexus-panel__header">
          <h2 id="verification-heading">Independent verification</h2>
          <StatusBadge tone={statusTone(verification.status)}>
            {STATUS_LABELS[verification.status]}
          </StatusBadge>
        </div>
        <p className="nexus-lede">
          Deterministic checks run first and cannot be overruled. The independent model reviewer is a
          separate check that never approves or executes an action.
        </p>
        <dl className="nexus-detail-list">
          <div>
            <dt>Deterministic verification</dt>
            <dd data-testid="verification-deterministic">
              {verification.deterministicVerification === 'passed'
                ? 'Passed before the independent review (identity, arithmetic, policy, permissions and evidence freshness).'
                : 'Not evaluated in this view: the latest run is not a completed review state, or no review artifact exists. Check the run trace for the deterministic step outcome.'}
            </dd>
          </div>
          <div>
            <dt>Independent model review</dt>
            <dd data-testid="verification-model">
              {verification.verdict === null
                ? verification.status === 'not_required'
                  ? 'Not required'
                  : 'No verdict recorded'
                : verification.verdict}
            </dd>
          </div>
          {verification.reviewer !== null ? (
            <div>
              <dt>Reviewer route</dt>
              <dd>
                {verification.reviewer.provider} / {verification.reviewer.model} (
                {verification.reviewer.costBasis})
              </dd>
            </div>
          ) : null}
          {verification.blockedReason !== null ? (
            <div>
              <dt>Blocked reason</dt>
              <dd data-testid="verification-blocked-reason">{verification.blockedReason}</dd>
            </div>
          ) : null}
        </dl>
        {verification.reasons.length > 0 ? (
          <ul className="nexus-hint" data-testid="verification-reasons">
            {verification.reasons.map((reason) => (
              <li key={reason}>{REASON_LABELS[reason]}</li>
            ))}
          </ul>
        ) : null}
      </section>

      <section className="nexus-panel" aria-labelledby="verification-findings-heading">
        <div className="nexus-panel__header">
          <h3 id="verification-findings-heading">Findings and sources</h3>
          <span className="nexus-hint">No confidence percentage is inferred</span>
        </div>
        {verification.findings.length === 0 ? (
          <Feedback variant="empty" title="No reviewer findings">
            {reviewed
              ? 'The reviewer recorded no material finding.'
              : 'No reviewer was consulted for this result.'}
          </Feedback>
        ) : (
          <ul className="nexus-stack" data-testid="verification-findings">
            {verification.findings.map((finding, index) => (
              <li key={`${finding.code}-${index}`} className="nexus-panel nexus-panel--nested">
                <p className="nexus-eyebrow" data-testid="verification-finding-code">
                  {finding.code}
                </p>
                <p>{finding.message}</p>
                {finding.evidenceIds.length === 0 ? (
                  <p className="nexus-hint">No source evidence attached to this finding.</p>
                ) : (
                  <ul className="nexus-hint" data-testid="verification-finding-sources">
                    {finding.evidenceIds.map((evidenceId) => {
                      const entry = evidenceById.get(evidenceId);
                      return (
                        <li key={evidenceId}>
                          {entry ? sourceLabel(entry) : 'Evidence'}{' '}
                          <code>{evidenceId.slice(0, 8)}…</code>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        )}
        {verification.evidenceIds.length > 0 ? (
          <p className="nexus-hint" data-testid="verification-citations">
            Cited evidence: {verification.evidenceIds.map((id) => id.slice(0, 8)).join(', ')}
          </p>
        ) : null}
      </section>

      {verification.allowedResolutions.length > 0 ? (
        canOperate ? (
          <DisagreementForm
            key={verification.allowedResolutions.join(',')}
            caseId={caseId}
            allowed={verification.allowedResolutions}
            onSubmitted={onSubmitted}
          />
        ) : (
          <Feedback variant="notice" title="Viewer read-only" testId="verification-readonly">
            You can inspect the typed review outcome and its sources. Resolving a disagreement
            requires the operator role.
          </Feedback>
        )
      ) : (
        <Feedback variant="notice" title="No human resolution is available" testId="verification-closed">
          {awaitingHumanInput
            ? canOperate
              ? 'This review does not offer an acknowledgement or reanalysis from this screen. The run waits for human input, so an operator can still correct the source input through the normal case controls.'
              : 'This review does not offer an acknowledgement or reanalysis from this screen. The run waits for human input, but correcting the source input requires the operator role.'
            : 'No resolution is available from this screen while the run is not waiting for human input. Check the run trace for the current state.'}
        </Feedback>
      )}
    </div>
  );
}
