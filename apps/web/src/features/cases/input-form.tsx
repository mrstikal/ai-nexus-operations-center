'use client';

import { useState } from 'react';
import {
  SUPPLY_HUMAN_INPUT_FIELDS,
  SupplyHumanInputResponseSchema,
  type SupplyHumanInputFieldName,
} from '@nexus/contracts';
import { Feedback, TextAreaField, TextField } from '@nexus/ui';
import { loadCsrfToken, parseCommandResponse, sendCommand } from '../../lib/commands';

const FIELD_LABELS: Record<SupplyHumanInputFieldName, string> = {
  supplier_name: 'Supplier name',
  purchase_order_number: 'Purchase order number',
  delivery_date: 'Delivery date',
  revised_quantity: 'Revised quantity',
  delay_tolerated_until: 'Delay tolerated until',
};

export interface InputFormProps {
  readonly caseId: string;
  readonly prompt: string;
  readonly onSubmitted: (message: string) => void;
}

export function InputForm({ caseId, prompt, onSubmitted }: InputFormProps) {
  const [values, setValues] = useState<Record<SupplyHumanInputFieldName, string>>({
    supplier_name: '',
    purchase_order_number: '',
    delivery_date: '',
    revised_quantity: '',
    delay_tolerated_until: '',
  });
  const [reason, setReason] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(): Promise<void> {
    if (pending) {
      return;
    }
    const fields = SUPPLY_HUMAN_INPUT_FIELDS.flatMap((field) =>
      values[field].trim() === '' ? [] : [{ field, value: values[field].trim() }],
    );
    if (fields.length === 0) {
      setError('Provide at least one registered field value.');
      return;
    }
    if (reason.trim() === '') {
      setError('A reason is required for human input.');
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
        `/api/v1/cases/${caseId}/input`,
        {
          method: 'POST',
          body: { fields, reason: reason.trim() },
        },
        token.token,
      );
      const outcome = await parseCommandResponse(response, (value) => {
        const parsed = SupplyHumanInputResponseSchema.safeParse(value);
        return parsed.success ? parsed.data : null;
      });
      if (!outcome.ok) {
        setError(outcome.problem.message ?? 'The human input was rejected.');
        return;
      }
      onSubmitted(
        `Human input recorded for ${outcome.data.fields.join(', ')}. The waiting run was resumed with this override; no field is copied into enterprise data without the normal checks.`,
      );
    } catch {
      setError('The human input could not reach the server.');
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="nexus-panel nexus-panel--nested" aria-labelledby="input-heading" data-testid="input-form">
      <div className="nexus-panel__header">
        <h3 id="input-heading">Missing information</h3>
        <span className="nexus-hint">Registered fields only</span>
      </div>
      <Feedback variant="notice" title="The workflow is waiting for human input">
        {prompt}
      </Feedback>
      <p className="nexus-hint">
        Values you supply become human_input evidence and override later extracted-field reads. They do
        not rewrite enterprise records or the source document. Leave a field empty when it is unknown;
        the run may remain infeasible rather than inventing a value.
      </p>
      <div className="nexus-form-grid">
        {SUPPLY_HUMAN_INPUT_FIELDS.map((field) => (
          <TextField
            key={field}
            id={`input-${field}`}
            label={FIELD_LABELS[field]}
            value={values[field]}
            onChange={(value) =>
              setValues((current) => ({
                ...current,
                [field]: value,
              }))
            }
            hint={field === 'revised_quantity' ? 'Whole units, if known.' : undefined}
            maxLength={5000}
            testId={`input-${field}`}
          />
        ))}
      </div>
      <TextAreaField
        id="input-reason"
        label="Reason"
        value={reason}
        onChange={setReason}
        hint="Required. Explain where the value came from; this is audited with the evidence."
        maxLength={1000}
        required
        testId="input-reason"
      />
      <div className="nexus-form-actions">
        <button
          className="nexus-button nexus-button--primary"
          data-testid="input-submit"
          disabled={pending}
          onClick={() => {
            void submit();
          }}
          type="button"
        >
          {pending ? 'Recording…' : 'Record input and resume'}
        </button>
      </div>
      {error ? (
        <p className="nexus-error-text" data-testid="input-error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
