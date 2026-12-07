'use client';

import { useState } from 'react';
import {
  DocumentExtractionRevisionSchema,
  type DocumentExtractionRevision,
} from '@nexus/contracts';
import { Feedback, TextAreaField, TextField } from '@nexus/ui';
import { loadCsrfToken, parseCommandResponse, sendCommand } from '../../lib/commands';
import { tourAnchorProps } from '../tour/tour-anchor-attributes';

export interface CorrectionFormProps {
  readonly documentId: string;
  readonly revision: DocumentExtractionRevision;
  readonly canOperate: boolean;
  readonly onCorrected: (revision: DocumentExtractionRevision, message: string) => void;
}

export function CorrectionForm({
  documentId,
  revision,
  canOperate,
  onCorrected,
}: CorrectionFormProps) {
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(revision.fields.map((field) => [field.field, field.value ?? ''])),
  );
  const [reason, setReason] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);

  async function submit(): Promise<void> {
    if (pending) {
      return;
    }
    const fields = revision.fields.flatMap((field) => {
      const next = (values[field.field] ?? '').trim();
      const prior = field.value ?? '';
      if (next === prior) {
        return [];
      }
      return [
        {
          field: field.field,
          value: next === '' ? null : next,
          reason: `Corrected from the document center for revision ${revision.revisionNumber}.`,
        },
      ];
    });
    if (fields.length === 0) {
      setError('Change at least one extracted value before saving a correction.');
      return;
    }
    if (reason.trim() === '') {
      setError('A correction reason is required and is stored on the new revision.');
      return;
    }
    setPending(true);
    setError(null);
    setConflict(null);
    try {
      const token = await loadCsrfToken();
      if (token.token === null) {
        setError(token.message ?? 'The security token could not be loaded.');
        return;
      }
      const response = await sendCommand(
        `/api/v1/documents/${documentId}/extraction`,
        {
          method: 'PATCH',
          body: { reason: reason.trim(), fields },
          ifMatch: String(revision.revisionNumber),
        },
        token.token,
      );
      const outcome = await parseCommandResponse(response, (value) => {
        const parsed = DocumentExtractionRevisionSchema.safeParse(value);
        return parsed.success ? parsed.data : null;
      });
      if (!outcome.ok) {
        if (outcome.status === 409) {
          setConflict(
            outcome.problem.code === 'STALE_STATE'
              ? 'A newer extraction revision exists. Reload the document before correcting; your change was not saved.'
              : 'The correction was refused because an action derived from this extraction is executing or unresolved. Reconcile or cancel that execution first; open proposals citing the old evidence are invalidated by a successful correction.',
          );
          return;
        }
        setError(outcome.problem.message ?? 'The correction was rejected.');
        return;
      }
      setReason('');
      onCorrected(
        outcome.data,
        `Extraction revision ${outcome.data.revisionNumber} saved. Open proposals that cited the superseded revision were invalidated; any waiting reconciliation can be resumed to reanalyse the corrected source.`,
      );
    } catch {
      setError('The correction could not reach the server.');
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="nexus-panel nexus-panel--nested" aria-labelledby="correction-heading" data-testid="correction-form" {...tourAnchorProps('document.correction')}>
      <div className="nexus-panel__header">
        <h3 id="correction-heading">Correct the extraction</h3>
        <span className="nexus-hint">If-Match revision {revision.revisionNumber}</span>
      </div>
      <p className="nexus-hint">
        Corrections append an immutable human revision; the model revision and its exact source spans
        stay auditable. A change can invalidate proposals that cited the old evidence.
      </p>
      <div className="nexus-form-grid">
        {revision.fields.map((field) => (
          <TextField
            key={field.field}
            id={`correction-${field.field}`}
            label={field.field}
            value={values[field.field] ?? ''}
            onChange={(value) =>
              setValues((current) => ({ ...current, [field.field]: value }))
            }
            hint={field.source === null ? 'No source span; an explicit human correction.' : undefined}
            maxLength={5000}
            testId={`correction-${field.field}`}
          />
        ))}
      </div>
      <TextAreaField
        id="correction-reason"
        label="Reason"
        value={reason}
        onChange={setReason}
        hint="Required. Explain how the corrected value was verified."
        maxLength={1000}
        required
        testId="correction-reason"
      />
      <div className="nexus-form-actions">
        <button
          className="nexus-button nexus-button--primary"
          data-testid="correction-submit"
          disabled={!canOperate || pending}
          onClick={() => {
            void submit();
          }}
          type="button"
        >
          {pending ? 'Saving…' : 'Save correction'}
        </button>
      </div>
      {conflict !== null ? (
        <Feedback variant="notice" title="Correction conflict" testId="correction-conflict">
          {conflict}
        </Feedback>
      ) : null}
      {error !== null ? (
        <Feedback variant="error" title="Correction not accepted" testId="correction-error">
          {error}
        </Feedback>
      ) : null}
    </section>
  );
}
