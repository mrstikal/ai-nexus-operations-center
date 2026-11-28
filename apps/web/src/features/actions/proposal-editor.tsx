'use client';

import { useMemo, useState } from 'react';
import {
  ActionProposalDetailSchema,
  ActionRevisionRequestResponseSchema,
  NoActionResponseSchema,
  type ActionProposalDetail,
  type ActionProposalEditInput,
  type ActionProposalEditItem,
} from '@nexus/contracts';
import {
  ConfirmField,
  Feedback,
  NumberField,
  StatusBadge,
  TextAreaField,
  TextField,
} from '@nexus/ui';
import { idempotencyKey, loadCsrfToken, parseCommandResponse, sendCommand } from '../../lib/commands';

const MONEY_PATTERN = /^-?(?:0|[1-9]\d{0,11})$/;

function cloneItems(detail: ActionProposalDetail): ActionProposalEditItem[] {
  return detail.revision.items.map((item) => ({
    itemId: item.itemId,
    target: item.target,
    evidenceIds: [...item.evidenceIds],
    payload: structuredClone(item.payload),
  }));
}

function utcInputValue(value: string): string {
  return value.length >= 16 ? value.slice(0, 16) : value;
}

function utcFromInput(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) {
    return null;
  }
  const date = new Date(`${value}:00Z`);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function normalizeArrival(value: string): string | null {
  const local = utcFromInput(value);
  if (local !== null) {
    return local;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function validateItems(items: readonly ActionProposalEditItem[]): string | null {
  for (const item of items) {
    const payload = item.payload;
    if (payload.kind === 'enterprise.create_purchase_order') {
      for (const line of payload.lines) {
        if (!Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > 1_000_000) {
          return 'Purchase-order quantities must be whole numbers from 1 to 1,000,000.';
        }
        if (!MONEY_PATTERN.test(line.unitPriceMinor) || line.unitPriceMinor.startsWith('-')) {
          return 'Unit prices must be non-negative integer minor-unit strings.';
        }
        if (normalizeArrival(line.arrivalAt) === null) {
          return 'Every arrival must be a valid UTC date-time.';
        }
      }
      if (!MONEY_PATTERN.test(payload.expediteChargeMinor) || payload.expediteChargeMinor.startsWith('-')) {
        return 'The expedite charge must be a non-negative integer minor-unit string.';
      }
    }
    if (payload.kind === 'enterprise.send_message' && payload.subject.trim() === '') {
      return 'A message subject cannot be empty.';
    }
    if (
      payload.kind === 'enterprise.send_message' &&
      payload.parts.some((part) => part.kind === 'text' && part.text.trim() === '')
    ) {
      return 'Message text parts cannot be empty.';
    }
    if (payload.kind === 'case.add_internal_note' && payload.text.trim() === '') {
      return 'The internal note cannot be empty.';
    }
  }
  return null;
}

function submissionItems(items: readonly ActionProposalEditItem[]): ActionProposalEditItem[] {
  return items.map((item) => {
    const copy = structuredClone(item);
    if (copy.payload.kind === 'enterprise.create_purchase_order') {
      copy.payload.lines = copy.payload.lines.map((line) => ({
        ...line,
        arrivalAt: normalizeArrival(line.arrivalAt) ?? line.arrivalAt,
      }));
    }
    return copy;
  });
}

export interface ProposalEditorProps {
  readonly detail: ActionProposalDetail;
  readonly onChanged: (detail: ActionProposalDetail, message: string) => void;
  readonly onConflict: (message: string) => void;
}

export function ProposalEditor({ detail, onChanged, onConflict }: ProposalEditorProps) {
  const [items, setItems] = useState<ActionProposalEditItem[]>(() => cloneItems(detail));
  const [rationale, setRationale] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [clarifyReason, setClarifyReason] = useState('');
  const [reanalyseReason, setReanalyseReason] = useState('');
  const [requestPending, setRequestPending] = useState<'clarification' | 'reanalysis' | null>(null);

  const dirty = useMemo(() => rationale.trim() !== '', [rationale]);

  function updateItem(index: number, update: (item: ActionProposalEditItem) => void): void {
    setItems((current) => {
      const next = current.map((item) => structuredClone(item));
      const item = next[index];
      if (item) {
        update(item);
      }
      return next;
    });
  }

  function updatePoLine(
    itemIndex: number,
    lineIndex: number,
    field: 'quantity' | 'unitPriceMinor' | 'arrivalAt',
    value: string,
  ): void {
    updateItem(itemIndex, (item) => {
      if (item.payload.kind !== 'enterprise.create_purchase_order') {
        return;
      }
      const line = item.payload.lines[lineIndex];
      if (!line) {
        return;
      }
      if (field === 'quantity') {
        line.quantity = Number(value);
      } else if (field === 'unitPriceMinor') {
        line.unitPriceMinor = value;
      } else {
        line.arrivalAt = value;
      }
    });
  }

  async function save(): Promise<void> {
    if (pending) {
      return;
    }
    if (rationale.trim() === '') {
      setError('An edit rationale is required.');
      return;
    }
    const validation = validateItems(items);
    if (validation !== null) {
      setError(validation);
      return;
    }
    const input: ActionProposalEditInput = {
      rationale: rationale.trim(),
      items: submissionItems(items),
    };
    setPending(true);
    setError(null);
    try {
      const token = await loadCsrfToken();
      if (token.token === null) {
        setError(token.message ?? 'The security token could not be loaded.');
        return;
      }
      const response = await sendCommand(
        `/api/v1/proposals/${detail.proposal.id}`,
        {
          method: 'PATCH',
          ifMatch: String(detail.revision.revisionNumber),
          body: input,
        },
        token.token,
      );
      const outcome = await parseCommandResponse(response, (value) => {
        const parsed = ActionProposalDetailSchema.safeParse(value);
        return parsed.success ? parsed.data : null;
      });
      if (!outcome.ok) {
        if (outcome.conflict) {
          onConflict(
            outcome.problem.message ??
              'The revision changed. The latest server state was reloaded; compare it before editing again.',
          );
          return;
        }
        setError(outcome.problem.message ?? 'The edit was rejected.');
        return;
      }
      onChanged(
        outcome.data,
        `Revision ${outcome.data.revision.revisionNumber} was saved with plan hash ${outcome.data.revision.planHash.slice(0, 16)}…. The previous revision and any partial approvals no longer apply.`,
      );
    } catch {
      setError('The edit could not reach the server.');
    } finally {
      setPending(false);
    }
  }

  async function requestRevision(kind: 'clarification' | 'reanalysis'): Promise<void> {
    if (requestPending !== null) {
      return;
    }
    const reason = kind === 'clarification' ? clarifyReason.trim() : reanalyseReason.trim();
    if (reason === '') {
      setError(`A ${kind} requires a bounded reason.`);
      return;
    }
    setRequestPending(kind);
    setError(null);
    try {
      const token = await loadCsrfToken();
      if (token.token === null) {
        setError(token.message ?? 'The security token could not be loaded.');
        return;
      }
      const response = await sendCommand(
        `/api/v1/proposals/${detail.proposal.id}/${kind === 'clarification' ? 'clarification' : 'reanalyse'}`,
        {
          method: 'POST',
          key: idempotencyKey(),
          body: {
            actionRevisionId: detail.revision.id,
            planHash: detail.revision.planHash,
            reason,
          },
        },
        token.token,
      );
      const outcome = await parseCommandResponse(response, (value) => {
        const parsed = ActionRevisionRequestResponseSchema.safeParse(value);
        return parsed.success ? parsed.data : null;
      });
      if (!outcome.ok) {
        if (outcome.conflict) {
          onConflict(
            outcome.problem.message ??
              'The proposal changed before the request was recorded. The current server state was reloaded.',
          );
          return;
        }
        setError(outcome.problem.message ?? 'The request was rejected.');
        return;
      }
      onChanged(
        outcome.data.proposal,
        kind === 'clarification'
          ? 'Clarification recorded. Partial approvals were invalidated; the revision itself did not change.'
          : 'Reanalysis requested. The unexecuted plan and its partial approvals were superseded.',
      );
    } catch {
      setError('The request could not reach the server.');
    } finally {
      setRequestPending(null);
    }
  }

  return (
    <div className="nexus-stack" data-testid="proposal-editor">
      <Feedback variant="notice" title="Editing creates a new immutable revision">
        The previous revision and any partial approvals are superseded. The server recomputes the plan
        hash, required roles and money; plan hash{' '}
        <code>{detail.revision.planHash.slice(0, 16)}…</code> currently applies to revision{' '}
        {detail.revision.revisionNumber}. Once any execution has started, the server freezes edits and
        rejects them; use the recorded recovery/reanalysis path instead of retrying an old revision.
      </Feedback>

      {items.map((item, index) => (
        <section
          key={item.itemId}
          className="nexus-panel nexus-panel--nested"
          aria-labelledby={`edit-item-${index}-heading`}
          data-testid="edit-item"
        >
          <div className="nexus-panel__header">
            <h3 id={`edit-item-${index}-heading`}>
              Item {index + 1} · {item.payload.kind}
            </h3>
            <StatusBadge tone="info">
              evidence {item.evidenceIds.length}
            </StatusBadge>
          </div>
          <p className="nexus-hint">
            Target {item.target.system}:{item.target.type}:{item.target.id} at version{' '}
            {item.target.version}. Identity, target versions and evidence links are server-bound and
            read-only here.
          </p>

          {item.payload.kind === 'enterprise.create_purchase_order' ? (
            <>
              {item.payload.lines.map((line, lineIndex) => (
                <div key={`${item.itemId}-${lineIndex}`} className="nexus-form-grid">
                  <NumberField
                    id={`edit-${index}-${lineIndex}-quantity`}
                    label={`Line ${lineIndex + 1} quantity`}
                    value={String(line.quantity)}
                    onChange={(value) => updatePoLine(index, lineIndex, 'quantity', value)}
                    hint={`Product ${line.productId} · agreement ${line.agreementId}`}
                    min={1}
                    max={1_000_000}
                    required
                    testId="edit-po-quantity"
                  />
                  <TextField
                    id={`edit-${index}-${lineIndex}-price`}
                    label="Unit price (minor units)"
                    value={line.unitPriceMinor}
                    onChange={(value) => updatePoLine(index, lineIndex, 'unitPriceMinor', value)}
                    hint="Integer minor units; the server recomputes the aggregate."
                    required
                    testId="edit-po-price"
                  />
                  <TextField
                    id={`edit-${index}-${lineIndex}-arrival`}
                    label="Arrival (UTC)"
                    value={utcInputValue(line.arrivalAt)}
                    onChange={(value) => updatePoLine(index, lineIndex, 'arrivalAt', value)}
                    hint="Format YYYY-MM-DDTHH:mm in UTC."
                    required
                    testId="edit-po-arrival"
                  />
                </div>
              ))}
              <TextField
                id={`edit-${index}-expedite`}
                label="Expedite charge (minor units)"
                value={item.payload.expediteChargeMinor}
                onChange={(value) => {
                  updateItem(index, (target) => {
                    if (target.payload.kind === 'enterprise.create_purchase_order') {
                      target.payload.expediteChargeMinor = value;
                    }
                  });
                }}
                required
                testId="edit-po-expedite"
              />
            </>
          ) : item.payload.kind === 'enterprise.send_message' ? (
            <>
              <TextField
                id={`edit-${index}-subject`}
                label="Message subject"
                value={item.payload.subject}
                onChange={(value) => {
                  updateItem(index, (target) => {
                    if (target.payload.kind === 'enterprise.send_message') {
                      target.payload.subject = value;
                    }
                  });
                }}
                maxLength={200}
                required
                testId="edit-message-subject"
              />
              {item.payload.parts.map((part, partIndex) =>
                part.kind === 'text' ? (
                  <TextAreaField
                    key={`${item.itemId}-part-${partIndex}`}
                    id={`edit-${index}-part-${partIndex}`}
                    label={`Text part ${partIndex + 1}`}
                    value={part.text}
                    onChange={(value) => {
                      updateItem(index, (target) => {
                        if (target.payload.kind !== 'enterprise.send_message') {
                          return;
                        }
                        const textPart = target.payload.parts[partIndex];
                        if (textPart && textPart.kind === 'text') {
                          textPart.text = value;
                        }
                      });
                    }}
                    maxLength={2000}
                    required
                    testId="edit-message-text"
                  />
                ) : (
                  <p key={`${item.itemId}-part-${partIndex}`} className="nexus-hint">
                    Generated {part.kind} part is server-bound and read-only.
                  </p>
                ),
              )}
            </>
          ) : item.payload.kind === 'case.add_internal_note' ? (
            <TextAreaField
              id={`edit-${index}-note`}
              label="Internal note"
              value={item.payload.text}
              onChange={(value) => {
                updateItem(index, (target) => {
                  if (target.payload.kind === 'case.add_internal_note') {
                    target.payload.text = value;
                  }
                });
              }}
              maxLength={2000}
              required
              testId="edit-note-text"
            />
          ) : (
            <p className="nexus-hint">
              This action kind has no typed editable field in F22; only its rationale or a
              clarification/reanalysis request can change.
            </p>
          )}
        </section>
      ))}

      <TextAreaField
        id="edit-rationale"
        label="Edit rationale"
        value={rationale}
        onChange={setRationale}
        hint="Required. Describes why this whole-plan revision is being submitted for fresh approval."
        maxLength={4000}
        required
        testId="edit-rationale"
      />
      <div className="nexus-form-actions">
        <button
          className="nexus-button nexus-button--primary"
          data-testid="edit-submit"
          disabled={pending}
          onClick={() => {
            void save();
          }}
          type="button"
        >
          {pending ? 'Saving…' : 'Save new revision'}
        </button>
      </div>
      {dirty ? null : (
        <p className="nexus-hint">
          A rationale is required; the server creates a new revision even when only prose changes.
        </p>
      )}
      {error ? (
        <p className="nexus-error-text" data-testid="edit-error" role="alert">
          {error}
        </p>
      ) : null}

      <div className="nexus-card-grid">
        <section className="nexus-panel nexus-panel--nested" aria-labelledby="clarify-heading">
          <div className="nexus-panel__header">
            <h3 id="clarify-heading">Ask for clarification</h3>
          </div>
          <p className="nexus-hint">
            Records a bounded question against this exact revision without editing its items or hash.
            Partial approvals are invalidated.
          </p>
          <TextAreaField
            id="clarify-reason"
            label="Clarification reason"
            value={clarifyReason}
            onChange={setClarifyReason}
            maxLength={2000}
            required
            testId="clarify-reason"
          />
          <div className="nexus-form-actions">
            <button
              className="nexus-button nexus-button--quiet"
              data-testid="clarify-submit"
              disabled={requestPending !== null}
              onClick={() => {
                void requestRevision('clarification');
              }}
              type="button"
            >
              {requestPending === 'clarification' ? 'Recording…' : 'Record clarification'}
            </button>
          </div>
        </section>
        <section className="nexus-panel nexus-panel--nested" aria-labelledby="reanalyse-heading">
          <div className="nexus-panel__header">
            <h3 id="reanalyse-heading">Request reanalysis</h3>
          </div>
          <p className="nexus-hint">
            Supersedes the whole unexecuted plan and its partial approvals. Old revisions, hashes and
            decisions remain in history.
          </p>
          <TextAreaField
            id="reanalyse-reason"
            label="Reanalysis reason"
            value={reanalyseReason}
            onChange={setReanalyseReason}
            maxLength={2000}
            required
            testId="reanalyse-reason"
          />
          <div className="nexus-form-actions">
            <button
              className="nexus-button nexus-button--quiet"
              data-testid="reanalyse-submit"
              disabled={requestPending !== null}
              onClick={() => {
                void requestRevision('reanalysis');
              }}
              type="button"
            >
              {requestPending === 'reanalysis' ? 'Recording…' : 'Record reanalysis'}
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}

export interface NoActionControlProps {
  readonly caseId: string;
  readonly caseStatus: string;
  readonly onChanged: (message: string) => void;
}

export function NoActionControl({ caseId, caseStatus, onChanged }: NoActionControlProps) {
  const [reason, setReason] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function resolve(): Promise<void> {
    if (pending) {
      return;
    }
    if (reason.trim() === '') {
      setError('A no-action reason is required.');
      return;
    }
    if (!confirmed) {
      setError('Confirm that no started, unknown or succeeded effect will be hidden.');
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
        `/api/v1/cases/${caseId}/resolve-no-action`,
        {
          method: 'POST',
          key: idempotencyKey(),
          body: { reason: reason.trim() },
        },
        token.token,
      );
      const outcome = await parseCommandResponse(response, (value) => {
        const parsed = NoActionResponseSchema.safeParse(value);
        return parsed.success ? parsed.data : null;
      });
      if (!outcome.ok) {
        setError(outcome.problem.message ?? 'The no-action resolution was rejected.');
        return;
      }
      onChanged(
        `Case resolved without action at version ${outcome.data.caseVersion}. The reason was audited and no started or unknown effect was hidden.`,
      );
    } catch {
      setError('The no-action resolution could not reach the server.');
    } finally {
      setPending(false);
    }
  }

  if (['resolved', 'escalated', 'cancelled'].includes(caseStatus)) {
    return (
      <p className="nexus-hint" data-testid="no-action-terminal">
        The case is terminal ({caseStatus}); no-action resolution is closed.
      </p>
    );
  }

  return (
    <section className="nexus-panel nexus-panel--nested" aria-labelledby="no-action-heading" data-testid="no-action-control">
      <div className="nexus-panel__header">
        <h3 id="no-action-heading">Resolve without action</h3>
      </div>
      <p className="nexus-hint">
        Supersedes every unstarted plan, cancels active jobs and resolves through the case reducer. A
        started, succeeded or unknown execution blocks this control; nothing is rolled back or hidden.
      </p>
      <TextAreaField
        id="no-action-reason"
        label="No-action reason"
        value={reason}
        onChange={setReason}
        maxLength={2000}
        required
        testId="no-action-reason"
      />
      <ConfirmField
        id="no-action-confirm"
        label="I verified that no started, unknown or succeeded effect will be hidden by resolving without action."
        checked={confirmed}
        onChange={setConfirmed}
        disabled={pending}
        testId="no-action-confirm"
      />
      <div className="nexus-form-actions">
        <button
          className="nexus-button nexus-button--quiet"
          data-testid="no-action-submit"
          disabled={pending}
          onClick={() => {
            void resolve();
          }}
          type="button"
        >
          {pending ? 'Resolving…' : 'Resolve without action'}
        </button>
      </div>
      {error ? (
        <p className="nexus-error-text" data-testid="no-action-error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
