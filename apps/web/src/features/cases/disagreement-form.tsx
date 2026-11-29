'use client';

import { useEffect, useState } from 'react';
import {
  SUPPLY_HUMAN_INPUT_FIELDS,
  VerificationDisagreementResponseSchema,
  type SupplyHumanInputFieldName,
  type VerificationResolution,
} from '@nexus/contracts';
import { TextAreaField, TextField } from '@nexus/ui';
import { idempotencyKey, loadCsrfToken, parseCommandResponse, sendCommand } from '../../lib/commands';

const RESOLUTION_LABELS: Record<VerificationResolution, string> = {
  acknowledge: 'Acknowledge an interpretive dispute',
  correct_input: 'Correct the input and reanalyse',
  reanalyse: 'Request a fresh analysis',
};

const FIELD_LABELS: Record<SupplyHumanInputFieldName, string> = {
  supplier_name: 'Supplier name',
  purchase_order_number: 'Purchase order number',
  delivery_date: 'Delivery date',
  revised_quantity: 'Revised quantity',
  delay_tolerated_until: 'Delay tolerated until',
};

export interface DisagreementFormProps {
  readonly caseId: string;
  readonly allowed: readonly VerificationResolution[];
  readonly onSubmitted: (message: string) => void;
}

export function DisagreementForm({ caseId, allowed, onSubmitted }: DisagreementFormProps) {
  const [resolution, setResolution] = useState<VerificationResolution>(allowed[0] ?? 'reanalyse');
  const [reason, setReason] = useState('');
  const [values, setValues] = useState<Record<SupplyHumanInputFieldName, string>>({
    supplier_name: '',
    purchase_order_number: '',
    delivery_date: '',
    revised_quantity: '',
    delay_tolerated_until: '',
  });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The server can change the allowed set after a reload (for example a
  // disputed review becoming a safety review). Never submit a stale option.
  const effectiveResolution = allowed.includes(resolution)
    ? resolution
    : (allowed[0] ?? 'reanalyse');

  useEffect(() => {
    if (!allowed.includes(resolution)) {
      setResolution(allowed[0] ?? 'reanalyse');
    }
  }, [allowed, resolution]);

  async function submit(): Promise<void> {
    if (pending) {
      return;
    }
    if (reason.trim() === '') {
      setError('A reason is required for a disagreement.');
      return;
    }
    const fields =
      effectiveResolution === 'correct_input'
        ? SUPPLY_HUMAN_INPUT_FIELDS.flatMap((field) =>
            values[field].trim() === '' ? [] : [{ field, value: values[field].trim() }],
          )
        : [];
    if (effectiveResolution === 'correct_input' && fields.length === 0) {
      setError('Provide at least one corrected registered field.');
      return;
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
        `/api/v1/cases/${caseId}/verification/disagreement`,
        {
          method: 'POST',
          key: idempotencyKey(),
          body: { reason: reason.trim(), resolution: effectiveResolution, fields },
        },
        token.token,
      );
      const outcome = await parseCommandResponse(response, (value) => {
        const parsed = VerificationDisagreementResponseSchema.safeParse(value);
        return parsed.success ? parsed.data : null;
      });
      if (!outcome.ok) {
        setError(outcome.problem.message ?? 'The disagreement was rejected.');
        return;
      }
      onSubmitted(
        effectiveResolution === 'acknowledge'
          ? 'Interpretive acknowledgement recorded. The review stays on record and the run was resumed; no plan is approved.'
          : 'Correction recorded. The analysis is invalidated and will be rerun; no plan is approved.',      );
    } catch {
      setError('The disagreement could not reach the server.');
    } finally {
      setPending(false);
    }
  }

  return (
    <section
      className="nexus-panel nexus-panel--nested"
      aria-labelledby="verification-resolution-heading"
      data-testid="verification-form"
    >
      <div className="nexus-panel__header">
        <h3 id="verification-resolution-heading">Resolve the review</h3>
        <span className="nexus-hint">Only server-allowed operations</span>
      </div>
      <fieldset className="nexus-stack" data-testid="verification-resolutions">
        <legend className="nexus-hint">Choose a permitted resolution</legend>
        {allowed.map((option) => (
          <label key={option}>
            <input
              type="radio"
              name="verification-resolution"
              value={option}
              checked={effectiveResolution === option}
              onChange={() => setResolution(option)}
              data-testid={`resolution-${option}`}
            />
            <span>{RESOLUTION_LABELS[option]}</span>
          </label>
        ))}
      </fieldset>
      <p className="nexus-hint">
        {effectiveResolution === 'acknowledge'
          ? 'An acknowledgement is available only for a non-safety interpretive dispute. Identity, arithmetic, authorization, policy, permission, budget and stale evidence findings cannot be acknowledged, and no resolution approves the plan.'
          : effectiveResolution === 'correct_input'
            ? 'Corrected registered fields become human_input evidence; the analysis, deterministic checks and independent review are rerun before any proposal.'
            : 'The existing analysis is invalidated and rerun from the latest facts; the previous review cannot be reused.'}
      </p>
      {effectiveResolution === 'correct_input' ? (
        <div className="nexus-form-grid">
          {SUPPLY_HUMAN_INPUT_FIELDS.map((field) => (
            <TextField
              key={field}
              id={`verification-${field}`}
              label={FIELD_LABELS[field]}
              value={values[field]}
              onChange={(value) =>
                setValues((current) => ({ ...current, [field]: value }))
              }
              maxLength={5000}
              testId={`verification-${field}`}
            />
          ))}
        </div>
      ) : null}
      <TextAreaField
        id="verification-reason"
        label="Reason"
        value={reason}
        onChange={setReason}
        hint="Required. This reason is audited with the disagreement."
        maxLength={1000}
        required
        testId="verification-reason"
      />
      <div className="nexus-form-actions">
        <button
          className="nexus-button nexus-button--primary"
          data-testid="verification-submit"
          disabled={pending}
          onClick={() => {
            void submit();
          }}
          type="button"
        >
          {pending ? 'Recording…' : 'Record resolution'}
        </button>
      </div>
      {error ? (
        <p className="nexus-error-text" data-testid="verification-error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
