'use client';

import { useState } from 'react';
import type { UiDescriptor, UiField } from '@nexus/contracts';
import { NumberField, SelectField, TextAreaField, TextField } from '../controlled-form';

type ClarificationFormDescriptor = Extract<UiDescriptor, { kind: 'clarification_form' }>;

export interface DescriptorClarificationSubmission {
  readonly values: Readonly<Record<string, string>>;
  readonly reason: string;
}

export interface ClarificationCardProps {
  readonly descriptor: ClarificationFormDescriptor;
  readonly onSubmit: (submission: DescriptorClarificationSubmission) => void;
  readonly pending: boolean;
  readonly error: string | null;
}

function Field({
  field,
  value,
  onChange,
  testId,
}: {
  readonly field: UiField;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly testId: string;
}) {
  if (field.control === 'number') {
    return (
      <NumberField
        id={testId}
        label={field.label}
        value={value}
        onChange={onChange}
        min={field.minimum ?? undefined}
        max={field.maximum ?? undefined}
        required={field.required}
        testId={testId}
      />
    );
  }
  if (field.control === 'enum') {
    return (
      <SelectField
        id={testId}
        label={field.label}
        value={value}
        onChange={onChange}
        options={[{ value: '', label: 'Select…' }, ...field.options]}
        required={field.required}
        testId={testId}
      />
    );
  }
  return (
    <TextField
      id={testId}
      label={field.label}
      value={value}
      onChange={onChange}
      required={field.required}
      maxLength={field.maxLength}
      testId={testId}
    />
  );
}

/**
 * Renders a server-built clarification descriptor. The component never accepts
 * a URL, component name or free-form markup; values are submitted to the host,
 * which calls the existing case-input endpoint where the server validates the
 * registered fields again and records a new input revision.
 */
export function ClarificationCard({
  descriptor,
  onSubmit,
  pending,
  error,
}: ClarificationCardProps) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [reason, setReason] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  function submit(): void {
    if (pending) {
      return;
    }
    const cleaned: Record<string, string> = {};
    for (const field of descriptor.fields) {
      const value = (values[field.key] ?? '').trim();
      if (value !== '') {
        cleaned[field.key] = value;
      }
    }
    if (Object.keys(cleaned).length === 0) {
      setLocalError('Provide at least one registered field value.');
      return;
    }
    if (reason.trim() === '') {
      setLocalError('A reason is required for human input.');
      return;
    }
    setLocalError(null);
    onSubmit({ values: cleaned, reason: reason.trim() });
  }

  return (
    <section
      className="nexus-panel nexus-panel--nested"
      aria-labelledby="descriptor-clarification-heading"
      data-testid="descriptor-clarification"
    >
      <div className="nexus-panel__header">
        <h3 id="descriptor-clarification-heading">{descriptor.title}</h3>
        <span className="nexus-hint">Registered fields only</span>
      </div>
      <p className="nexus-hint">
        Values you supply become human-input evidence and are revalidated by the workflow; the
        assistant cannot submit them for you.
      </p>
      <div className="nexus-form-grid">
        {descriptor.fields.map((field) => (
          <Field
            key={field.key}
            field={field}
            value={values[field.key] ?? ''}
            onChange={(value) =>
              setValues((current) => ({ ...current, [field.key]: value }))
            }
            testId={`descriptor-field-${field.key}`}
          />
        ))}
      </div>
      <TextAreaField
        id="descriptor-reason"
        label="Reason"
        value={reason}
        onChange={setReason}
        hint="Required and audited. Explain where the values came from."
        maxLength={1000}
        required
        testId="descriptor-reason"
      />
      <div className="nexus-form-actions">
        <button
          className="nexus-button nexus-button--primary"
          data-testid="descriptor-submit"
          disabled={pending}
          onClick={submit}
          type="button"
        >
          {pending ? 'Recording…' : 'Record input and resume'}
        </button>
      </div>
      {localError ?? error ? (
        <p className="nexus-error-text" data-testid="descriptor-error" role="alert">
          {localError ?? error}
        </p>
      ) : null}
    </section>
  );
}
