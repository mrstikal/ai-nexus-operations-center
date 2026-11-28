'use client';

import { useRef, useState } from 'react';
import {
  ApprovalDecisionResultSchema,
  type ActionProposalDetail,
  type ApprovalDecisionResult,
} from '@nexus/contracts';
import { ConfirmField, Feedback, StatusBadge, TextAreaField } from '@nexus/ui';
import { idempotencyKey, loadCsrfToken, parseCommandResponse, sendCommand } from '../../lib/commands';

export interface DecisionFormProps {
  readonly detail: ActionProposalDetail;
  readonly roles: readonly string[];
  readonly onDecided: (result: ApprovalDecisionResult) => void;
  readonly onConflict: (message: string) => void;
}

export function DecisionForm({ detail, roles, onDecided, onConflict }: DecisionFormProps) {
  const [decision, setDecision] = useState<'approve' | 'reject'>('approve');
  const [reason, setReason] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const keyRef = useRef<{ key: string; fingerprint: string } | null>(null);

  const revision = detail.revision;
  const pendingState = detail.proposal.status === 'pending_approval';
  const eligibleRoles = revision.requiredRoles.filter((role) => roles.includes(role));
  const canDecide = pendingState && eligibleRoles.length > 0;

  async function submit(): Promise<void> {
    if (pending) {
      return;
    }
    if (!confirmed) {
      setError('Confirm that you reviewed this exact revision and plan hash.');
      return;
    }
    if (decision === 'reject' && reason.trim() === '') {
      setError('A rejection requires a bounded reason.');
      return;
    }
    const trimmedReason = reason.trim();
    const fingerprint = `${decision}:${revision.id}:${revision.planHash}:${trimmedReason}`;
    if (keyRef.current === null || keyRef.current.fingerprint !== fingerprint) {
      keyRef.current = { key: idempotencyKey(), fingerprint };
    }
    setPending(true);
    setError(null);
    try {
      const token = await loadCsrfToken();
      if (token.token === null) {
        setError(token.message ?? 'The security token could not be loaded.');
        return;
      }
      const response = await sendCommand(
        `/api/v1/proposals/${detail.proposal.id}/${decision}`,
        {
          method: 'POST',
          key: keyRef.current.key,
          body: {
            actionRevisionId: revision.id,
            planHash: revision.planHash,
            reason: trimmedReason === '' ? null : trimmedReason,
          },
        },
        token.token,
      );
      const outcome = await parseCommandResponse(response, (value) => {
        const parsed = ApprovalDecisionResultSchema.safeParse(value);
        return parsed.success ? parsed.data : null;
      });
      if (!outcome.ok) {
        if (outcome.conflict) {
          keyRef.current = null;
          onConflict(
            outcome.problem.message ??
              'The revision changed, expired or was already decided. The current server state was reloaded; review it again.',
          );
          return;
        }
        setError(outcome.problem.message ?? 'The decision was rejected.');
        return;
      }
      keyRef.current = null;
      onDecided(outcome.data);
    } catch {
      setError('The decision could not reach the server.');
    } finally {
      setPending(false);
    }
  }

  if (!canDecide) {
    return (
      <Feedback
        variant="read-only"
        title="No decision slot for this revision"
        testId="decision-unavailable"
      >
        {pendingState
          ? 'Your current roles do not cover an unfilled required slot on this revision, or you already decided.'
          : `This proposal is ${detail.proposal.status}; no decision can be recorded.`}
      </Feedback>
    );
  }

  return (
    <section
      className="nexus-decision-form"
      aria-labelledby="decision-heading"
      data-testid="decision-form"
    >
      <div className="nexus-panel__header">
        <h3 id="decision-heading">Record a human decision</h3>
        <StatusBadge tone="review">Exact revision</StatusBadge>
      </div>
      <p className="nexus-hint">
        The server selects your role slot from your live database roles. Approving does not execute the
        plan; execution runs separately after every required role is filled.
      </p>
      <div className="nexus-toolbar" role="group" aria-label="Decision type">
        <button
          aria-pressed={decision === 'approve'}
          className={
            decision === 'approve'
              ? 'nexus-button nexus-button--primary'
              : 'nexus-button nexus-button--quiet'
          }
          onClick={() => setDecision('approve')}
          type="button"
        >
          Approve
        </button>
        <button
          aria-pressed={decision === 'reject'}
          className={
            decision === 'reject'
              ? 'nexus-button nexus-button--danger'
              : 'nexus-button nexus-button--quiet'
          }
          onClick={() => setDecision('reject')}
          type="button"
        >
          Reject
        </button>
      </div>
      <TextAreaField
        id="decision-reason"
        label={decision === 'reject' ? 'Rejection reason' : 'Decision note'}
        value={reason}
        onChange={setReason}
        hint={
          decision === 'reject'
            ? 'Required. The reason is audited with your decision.'
            : 'Optional. Do not paste secrets or personal data.'
        }
        maxLength={2000}
        required={decision === 'reject'}
        testId="decision-reason"
      />
      <ConfirmField
        id="decision-confirm"
        label={`I reviewed revision ${revision.revisionNumber} (${revision.id}) with plan hash ${revision.planHash.slice(0, 16)}… and the ${decision === 'reject' ? 'rejection' : 'approval'} consequence.`}
        checked={confirmed}
        onChange={setConfirmed}
        disabled={pending}
        testId="decision-confirm"
      />
      <div className="nexus-form-actions">
        <button
          className={
            decision === 'reject'
              ? 'nexus-button nexus-button--danger'
              : 'nexus-button nexus-button--primary'
          }
          data-testid="decision-submit"
          disabled={pending}
          onClick={() => {
            void submit();
          }}
          type="button"
        >
          {pending ? 'Recording…' : decision === 'reject' ? 'Record rejection' : 'Record approval'}
        </button>
      </div>
      {error ? (
        <p className="nexus-error-text" data-testid="decision-error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
