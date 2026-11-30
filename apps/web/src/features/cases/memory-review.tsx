'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  MemoryEntryListResponseSchema,
  MemoryEntrySchema,
  MemoryFeedbackResponseSchema,
  type MemoryEntry,
} from '@nexus/contracts';
import { Feedback, StatusBadge } from '@nexus/ui';
import { readProblem } from '../../lib/browser';
import { idempotencyKey, loadCsrfToken } from '../../lib/commands';

export interface MemoryReviewProps {
  readonly caseId: string;
  readonly caseStatus: string;
  readonly canReview: boolean;
}

const TERMINAL = new Set(['resolved', 'escalated', 'cancelled']);

function stateTone(
  state: MemoryEntry['state'],
): 'success' | 'review' | 'danger' | 'neutral' | 'info' {
  if (state === 'approved') {
    return 'success';
  }
  if (state === 'candidate') {
    return 'review';
  }
  if (state === 'revoked') {
    return 'danger';
  }
  return 'neutral';
}

export function MemoryReview({ caseId, caseStatus, canReview }: MemoryReviewProps) {
  const [entry, setEntry] = useState<MemoryEntry | null>(null);
  const [summary, setSummary] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [reviewDays, setReviewDays] = useState('180');

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch(`/api/v1/cases/${caseId}/memory`, {
        cache: 'no-store',
        credentials: 'same-origin',
      });
      if (!response.ok) {
        const problem = await readProblem(response);
        setError(problem.message ?? 'Operational memory is unavailable.');
        return;
      }
      const parsed = MemoryEntryListResponseSchema.safeParse(await response.json());
      if (!parsed.success) {
        setError('The operational memory response was invalid.');
        return;
      }
      const loaded = parsed.data.items[0] ?? null;
      setEntry(loaded);
      setSummary(loaded?.currentRevision?.summary ?? '');
    } finally {
      setLoading(false);
    }
  }, [caseId]);

  useEffect(() => {
    void load();
  }, [load]);

  const command = useCallback(
    async (input: {
      readonly method: 'POST' | 'PATCH';
      readonly url: string;
      readonly body?: unknown;
      readonly ifMatch?: number;
      readonly idempotency?: boolean;
    }): Promise<unknown | null> => {
      setBusy(true);
      setError(null);
      setNotice(null);
      try {
        const token = await loadCsrfToken();
        if (token.token === null) {
          setError(token.message ?? 'The security token could not be loaded.');
          return null;
        }
        const headers: Record<string, string> = {
          'x-csrf-token': token.token,
        };
        if (input.body !== undefined) {
          headers['content-type'] = 'application/json';
        }
        if (input.ifMatch !== undefined) {
          headers['if-match'] = String(input.ifMatch);
        }
        if (input.idempotency) {
          headers['idempotency-key'] = idempotencyKey();
        }
        const response = await fetch(input.url, {
          method: input.method,
          cache: 'no-store',
          credentials: 'same-origin',
          headers,
          ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
        });
        if (!response.ok) {
          const problem = await readProblem(response);
          setError(problem.message ?? 'The operational memory command failed.');
          return null;
        }
        return await response.json();
      } finally {
        setBusy(false);
      }
    },
    [],
  );

  const createCandidate = useCallback(async () => {
    const result = await command({
      method: 'POST',
      url: `/api/v1/cases/${caseId}/memory-candidate`,
      idempotency: true,
    });
    if (result === null) {
      return;
    }
    setNotice('A candidate summary was built from the closed case facts.');
    await load();
  }, [caseId, command, load]);

  const saveRevision = useCallback(async () => {
    if (entry === null) {
      return;
    }
    const result = await command({
      method: 'PATCH',
      url: `/api/v1/memory/${entry.id}`,
      ifMatch: entry.version,
      body: {
        summary,
        applicability: entry.currentRevision?.applicability ?? {
          productIds: [],
          supplierIds: [],
        },
      },
    });
    const parsed = MemoryEntrySchema.safeParse(result);
    if (parsed.success) {
      setEntry(parsed.data);
      setNotice('The edited summary is a candidate until a distinct reviewer approves it.');
    }
  }, [command, entry, summary]);

  const approve = useCallback(async () => {
    if (entry === null) {
      return;
    }
    const days = Number(reviewDays);
    const result = await command({
      method: 'POST',
      url: `/api/v1/memory/${entry.id}/approve`,
      ifMatch: entry.version,
      body: {
        ...(Number.isInteger(days) && days >= 1 && days <= 180
          ? { reviewDueDays: days }
          : {}),
      },
    });
    const parsed = MemoryEntrySchema.safeParse(result);
    if (parsed.success) {
      setEntry(parsed.data);
      setNotice('The approved summary is now retrievable as labelled historical experience.');
    }
  }, [command, entry, reviewDays]);

  const revoke = useCallback(async () => {
    if (entry === null) {
      return;
    }
    const result = await command({
      method: 'POST',
      url: `/api/v1/memory/${entry.id}/revoke`,
      ifMatch: entry.version,
      body: { reason: reason.length > 0 ? reason : 'Revoked during memory review' },
    });
    const parsed = MemoryEntrySchema.safeParse(result);
    if (parsed.success) {
      setEntry(parsed.data);
      setNotice('The memory projection was withdrawn; its history remains auditable.');
    }
  }, [command, entry, reason]);

  const reopen = useCallback(async () => {
    if (entry === null) {
      return;
    }
    const result = await command({
      method: 'POST',
      url: `/api/v1/memory/${entry.id}/reopen`,
      ifMatch: entry.version,
      body: { reason: reason.length > 0 ? reason : 'Reopened for review' },
    });
    const parsed = MemoryEntrySchema.safeParse(result);
    if (parsed.success) {
      setEntry(parsed.data);
      setNotice('The entry needs a new review before it can be retrieved again.');
    }
  }, [command, entry, reason]);

  const feedback = useCallback(
    async (rating: 'helpful' | 'not_helpful') => {
      if (entry === null) {
        return;
      }
      const result = await command({
        method: 'POST',
        url: `/api/v1/memory/${entry.id}/feedback`,
        body: { rating },
      });
      if (MemoryFeedbackResponseSchema.safeParse(result).success) {
        setNotice('Feedback was recorded as operational data; it did not change policy or configuration.');
      }
    },
    [command, entry],
  );

  if (loading) {
    return (
      <Feedback variant="empty" title="Loading operational memory">
        Reading the reviewed-history state for this case.
      </Feedback>
    );
  }

  if (!TERMINAL.has(caseStatus)) {
    return (
      <Feedback variant="notice" title="Operational memory needs a closed case">
        Memory candidates are built only from a resolved, escalated or cancelled case.
      </Feedback>
    );
  }

  return (
    <section className="nexus-stack" data-testid="memory-review">
      <div className="nexus-inline-status">
        <StatusBadge tone={entry ? stateTone(entry.state) : 'neutral'}>
          {entry?.state ?? 'no candidate'}
        </StatusBadge>
        <span>
          Reviewed summaries are historical experience, never current stock, permission or policy.
        </span>
      </div>
      {notice ? (
        <Feedback variant="notice" title="Memory recorded" testId="memory-notice">
          {notice}
        </Feedback>
      ) : null}
      {error ? (
        <Feedback variant="error" title="Memory review failed" testId="memory-error">
          {error}
        </Feedback>
      ) : null}

      {entry === null ? (
        <Feedback variant="empty" title="No memory candidate">
          A reviewer can build a deterministic candidate from the closed case facts and persisted
          evidence. No model call or policy write occurs.
          {canReview ? (
            <div className="nexus-stack">
              <button
                type="button"
                className="nexus-button"
                disabled={busy}
                onClick={() => void createCandidate()}
              >
                Build memory candidate
              </button>
            </div>
          ) : null}
        </Feedback>
      ) : (
        <>
          <Feedback variant="notice" title="Provenance">
            Case {entry.caseId} at version {entry.provenance.caseVersion};{' '}
            {entry.provenance.evidenceIds.length} persisted evidence record(s). Revision{' '}
            {entry.currentRevision?.revisionNumber ?? 0}, authored by{' '}
            {entry.currentRevision?.authoredByKind ?? 'unknown'}{' '}
            {entry.currentRevision?.authoredById ?? ''}. Review due{' '}
            {entry.reviewDueAt ?? 'not scheduled'}.
          </Feedback>
          {entry.revokedReason ? (
            <Feedback variant="notice" title="Revoked">
              {entry.revokedReason}
            </Feedback>
          ) : null}
          <label className="nexus-field">
            <span>Reviewed summary</span>
            <textarea
              value={summary}
              rows={10}
              maxLength={4000}
              disabled={!canReview || entry.state === 'revoked' || busy}
              onChange={(event) => setSummary(event.target.value)}
            />
          </label>
          <p className="nexus-hint">
            Applicable products: {entry.currentRevision?.applicability.productIds.join(', ') || 'not specified'};
            suppliers: {entry.currentRevision?.applicability.supplierIds.join(', ') || 'not specified'}.
            Any edit returns the entry to candidate state.
          </p>
          {canReview ? (
            <div className="nexus-inline-status">
              <button
                type="button"
                className="nexus-button"
                disabled={busy || entry.state === 'revoked'}
                onClick={() => void saveRevision()}
              >
                Save revision
              </button>
              {entry.state === 'candidate' ? (
                <>
                  <label className="nexus-field nexus-field-inline">
                    <span>Review days</span>
                    <input
                      type="number"
                      min={1}
                      max={180}
                      value={reviewDays}
                      onChange={(event) => setReviewDays(event.target.value)}
                    />
                  </label>
                  <button
                    type="button"
                    className="nexus-button nexus-button-primary"
                    disabled={busy}
                    onClick={() => void approve()}
                  >
                    Approve experience
                  </button>
                </>
              ) : null}
              {entry.state === 'approved' || entry.state === 'expired' ? (
                <>
                  <input
                    aria-label="Revocation or reopen reason"
                    placeholder="Reason"
                    value={reason}
                    maxLength={500}
                    onChange={(event) => setReason(event.target.value)}
                  />
                  <button
                    type="button"
                    className="nexus-button"
                    disabled={busy}
                    onClick={() => void revoke()}
                  >
                    Revoke projection
                  </button>
                  <button
                    type="button"
                    className="nexus-button"
                    disabled={busy}
                    onClick={() => void reopen()}
                  >
                    Reopen for review
                  </button>
                  <button
                    type="button"
                    className="nexus-button"
                    disabled={busy}
                    onClick={() => void feedback('helpful')}
                  >
                    Helpful
                  </button>
                  <button
                    type="button"
                    className="nexus-button"
                    disabled={busy}
                    onClick={() => void feedback('not_helpful')}
                  >
                    Not helpful
                  </button>
                </>
              ) : null}
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}
