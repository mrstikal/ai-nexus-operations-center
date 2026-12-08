'use client';

import type {
  DocumentExtractionField,
  DocumentExtractionRevision,
  FieldSource,
} from '@nexus/contracts';
import { StatusBadge, type StatusTone } from '@nexus/ui';

function fieldTone(status: DocumentExtractionField['status']): StatusTone {
  switch (status) {
    case 'extracted':
      return 'success';
    case 'corrected':
      return 'info';
    case 'ambiguous':
      return 'review';
    default:
      return 'neutral';
  }
}

function previousValue(
  previous: DocumentExtractionRevision | null,
  field: DocumentExtractionField['field'],
): string {
  if (previous === null) {
    return '—';
  }
  const prior = previous.fields.find((entry) => entry.field === field);
  if (!prior || prior.value === null) {
    return prior ? `(${prior.status})` : '—';
  }
  return prior.value;
}

export interface ExtractedFieldsProps {
  readonly revision: DocumentExtractionRevision;
  readonly previous: DocumentExtractionRevision | null;
  readonly selected: FieldSource | null;
  readonly onSelect: (source: FieldSource | null) => void;
}

export function ExtractedFields({
  revision,
  previous,
  selected,
  onSelect,
}: ExtractedFieldsProps) {
  return (
    <section className="nexus-panel nexus-panel--nested" aria-labelledby="fields-heading" data-testid="extracted-fields">
      <div className="nexus-panel__header">
        <h3 id="fields-heading">Structured extraction</h3>
        <span className="nexus-hint" data-testid="extraction-revision">
          Revision {revision.revisionNumber} · {revision.authoredByKind} ·{' '}
          {revision.revisionStatus} · kind {revision.kind}
        </span>
      </div>
      {revision.reviewRequired ? (
        <p className="nexus-hint" data-testid="extraction-review">
          Review required: {revision.reviewReason ?? 'unspecified reason'}. Correct the field below,
          then resume the waiting reconciliation.
        </p>
      ) : (
        <p className="nexus-hint" data-testid="extraction-review">
          No review is required for this revision.
        </p>
      )}
      {revision.requestReason !== null ? (
        <p className="nexus-hint">Latest correction reason: {revision.requestReason}</p>
      ) : null}
      <div className="nexus-table-wrap">
        <table className="nexus-table" data-testid="extraction-field-table">
        <thead>
          <tr>
            <th scope="col">Field</th>
            <th scope="col">Value</th>
            <th scope="col">Status</th>
            <th scope="col">Source</th>
            <th scope="col">Previous value</th>
            <th scope="col">Action</th>
          </tr>
        </thead>
        <tbody>
          {revision.fields.map((field) => (
            <tr key={field.field} data-testid={`field-${field.field}`}>
              <th scope="row">{field.field}</th>
              <td>
                {field.value ?? (
                  <span className="nexus-hint">
                    not extracted
                    {field.alternatives && field.alternatives.length > 0
                      ? ` · candidates: ${field.alternatives.join(', ')}`
                      : ''}
                  </span>
                )}
              </td>
              <td>
                <StatusBadge tone={fieldTone(field.status)}>{field.status}</StatusBadge>
              </td>
              <td>
                {field.source === null
                  ? field.visionPage === null || field.visionPage === undefined
                    ? 'none'
                    : `vision page ${field.visionPage} (unverified)`
                  : `page ${field.source.page} · ${field.source.start}–${field.source.end}`}
              </td>
              <td>
                <code>{previousValue(previous, field.field)}</code>
              </td>
              <td>
                <button
                  className="nexus-button nexus-button--secondary"
                  data-testid={`field-source-${field.field}`}
                  disabled={field.source === null}
                  onClick={() => {
                    onSelect(
                      field.source !== null &&
                        selected?.start === field.source.start &&
                        selected?.end === field.source.end &&
                        selected?.page === field.source.page
                        ? null
                        : field.source,
                    );
                  }}
                  type="button"
                >
                  {field.source === null ? 'No span' : 'Show source'}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
    </section>
  );
}
