'use client';

import { useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  CaseIntakeResponseSchema,
  caseIntakeAdmissionParts,
  type CaseIntakeResponse,
} from '@nexus/contracts';
import { Feedback, StatusBadge } from '@nexus/ui';
import { readProblem } from '../../lib/browser';
import { idempotencyKey, loadCsrfToken } from '../../lib/commands';
import {
  ExecutionAdmissionControls,
  type ExecutionLaunchInput,
} from '../execution/controls';

export interface DocumentCaseLauncherProps {
  readonly documentId: string;
  readonly filename: string;
  readonly canOperate: boolean;
  /** Reused existing extraction, when the document already has one. */
  readonly reusedRevisionNumber?: number | null;
  /** Earlier independent standalone inference spend, in micro-USD. */
  readonly priorSpendMicrousd?: string | null;
}

/**
 * F84 document-to-case creation for A and B from an uploaded or existing
 * document. The document stays the case source; the selected scenario and the
 * admitted execution identity travel through the ordinary intake command.
 */
export function DocumentCaseLauncher({
  documentId,
  filename,
  canOperate,
  reusedRevisionNumber = null,
  priorSpendMicrousd = null,
}: DocumentCaseLauncherProps) {
  const router = useRouter();
  const [scenario, setScenario] = useState<'supply' | 'reconciliation'>('supply');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const keyRef = useRef<string | null>(null);

  const intakeTitle =
    scenario === 'supply'
      ? `Supply exception from ${filename}`
      : `Reconciliation from ${filename}`;
  const intakeSummary = `Case created from document ${filename} through the document center.`;
  const admissionParts = useMemo(
    () =>
      caseIntakeAdmissionParts({
        title: intakeTitle,
        summary: intakeSummary,
        source: { type: 'document', documentId },
        scenario,
      }),
    [intakeTitle, intakeSummary, documentId, scenario],
  );

  async function create(admissionId: string): Promise<void> {
    if (pending) {
      return;
    }
    setPending(true);
    setError(null);
    setNotice(null);
    keyRef.current ??= idempotencyKey();
    try {
      const token = await loadCsrfToken();
      if (token.token === null) {
        setError(token.message ?? 'The security token could not be loaded.');
        return;
      }
      const response = await fetch('/api/v1/cases', {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': token.token,
          'idempotency-key': keyRef.current,
        },
        body: JSON.stringify({
          title: intakeTitle,
          summary: intakeSummary,
          source: { type: 'document', documentId },
          scenario,
          admissionId,
        }),
      });
      if (!response.ok) {
        keyRef.current = null;
        const problem = await readProblem(response);
        setError(problem.message ?? 'The document could not be attached to a case.');
        return;
      }
      const parsed = CaseIntakeResponseSchema.safeParse(await response.json());
      if (!parsed.success) {
        keyRef.current = null;
        setError('The case intake response was not valid.');
        return;
      }
      keyRef.current = null;
      const created: CaseIntakeResponse = parsed.data;
      setNotice(
        `Case ${created.case.id} created from this document. The selected workflow owns the next steps.`,
      );
      router.push(`/cases/${created.case.id}`);
    } catch {
      setError('The case intake request could not reach the server.');
    } finally {
      setPending(false);
    }
  }

  return (
    <section
      className="nexus-panel nexus-panel--nested"
      aria-labelledby="document-case-heading"
      data-testid="document-case-launcher"
    >
      <div className="nexus-panel__header">
        <h3 id="document-case-heading">Create a case from this document</h3>
        <StatusBadge tone="info">A or B</StatusBadge>
      </div>
      <p className="nexus-hint">
        The document remains the case source and is linked exactly once. Choose the workflow that
        owns extraction and review; no model output, approval or fixture result is seeded here.
      </p>
      {reusedRevisionNumber !== null ? (
        <Feedback variant="notice" title="Earlier document work is reused">
          The case will reuse extraction revision {reusedRevisionNumber}. Earlier standalone
          document inference is already recorded
          {priorSpendMicrousd === null
            ? ' in the document account.'
            : ` at ${priorSpendMicrousd} µUSD settled (reserved and uncertain amounts remain visible in the standalone panel).`}
        </Feedback>
      ) : null}
      {!canOperate ? (
        <StatusBadge tone="neutral">Document-to-case creation requires the operator role</StatusBadge>
      ) : null}
      <label className="nexus-field" htmlFor="document-case-scenario">
        <span className="nexus-field__label">Workflow</span>
        <select
          className="nexus-field__input"
          data-testid="document-case-scenario"
          disabled={!canOperate || pending}
          id="document-case-scenario"
          onChange={(event) =>
            setScenario(event.target.value === 'reconciliation' ? 'reconciliation' : 'supply')
          }
          value={scenario}
        >
          <option value="supply">A · Supply exception</option>
          <option value="reconciliation">B · Invoice reconciliation</option>
        </select>
      </label>
      <ExecutionAdmissionControls
        disabled={!canOperate || pending}
        inputParts={admissionParts}
        launchTestId="document-case-launch"
        onLaunch={(input: ExecutionLaunchInput) => create(input.admissionId)}
        operationKind={scenario}
        pending={pending}
        requiredCapabilities={
          scenario === 'supply'
            ? [
                'Document extraction and source spans',
                'Exact supplier and purchase-order matching',
                'Deterministic supply calculation',
                'Independent review before approval',
              ]
            : [
                'Document extraction and source spans',
                'Exact invoice and purchase-order matching',
                'Deterministic reconciliation arithmetic',
                'Independent review before finance approval',
              ]
        }
        resetKey={scenario}
      />
      {notice !== null ? (
        <Feedback variant="notice" title="Case created" testId="document-case-notice">
          {notice}
        </Feedback>
      ) : null}
      {error !== null ? (
        <Feedback variant="error" title="Case was not created" testId="document-case-error">
          {error}
        </Feedback>
      ) : null}
    </section>
  );
}
