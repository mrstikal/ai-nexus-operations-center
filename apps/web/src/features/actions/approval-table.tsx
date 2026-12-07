'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import {
  ActionProposalDetailSchema,
  ApprovalQueueResponseSchema,
  EvidenceSchema,
  type ActionProposalDetail,
  type ApprovalQueueItem,
  type Evidence,
} from '@nexus/contracts';
import { DataTable, Feedback, StatusBadge } from '@nexus/ui';
import { readProblem } from '../../lib/browser';
import { tourAnchorProps } from '../tour/tour-anchor-attributes';
import { useTourProvider } from '../tour/tour-provider';
import { formatMinor, formatUtcTimestamp } from '../cases/format';
import { ProposalReview } from './proposal-review';

const PAGE_SIZE = 25;
const MAX_EVIDENCE = 40;

function proposalTone(status: string): 'success' | 'review' | 'danger' | 'neutral' | 'info' {
  switch (status) {
    case 'approved':
      return 'success';
    case 'pending_approval':
      return 'review';
    case 'rejected':
    case 'expired':
      return 'danger';
    case 'superseded':
      return 'neutral';
    default:
      return 'info';
  }
}

async function fetchEvidence(ids: readonly string[]): Promise<Evidence[]> {
  const unique = [...new Set(ids)].slice(0, MAX_EVIDENCE);
  const results = await Promise.allSettled(
    unique.map(async (id) => {
      const response = await fetch(`/api/v1/evidence/${id}`, {
        cache: 'no-store',
        credentials: 'same-origin',
      });
      if (!response.ok) {
        return null;
      }
      const parsed = EvidenceSchema.safeParse(await response.json());
      return parsed.success ? parsed.data : null;
    }),
  );
  return results.flatMap((result) =>
    result.status === 'fulfilled' && result.value !== null ? [result.value] : [],
  );
}

export interface ApprovalCenterProps {
  readonly roles: readonly string[];
  readonly initialProposalId?: string | null;
}

export function ApprovalCenter({ roles, initialProposalId = null }: ApprovalCenterProps) {
  const [items, setItems] = useState<readonly ApprovalQueueItem[]>([]);
  const [cursorStack, setCursorStack] = useState<Array<string | null>>([null]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(initialProposalId);
  const [detail, setDetail] = useState<ActionProposalDetail | null>(null);
  const [evidence, setEvidence] = useState<readonly Evidence[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const pathname = usePathname();
  const tourProvider = useTourProvider();
  const lastTargetSelectionRef = useRef(0);
  const tourActive =
    tourProvider.tour !== null || tourProvider.restored !== null;

  useEffect(() => {
    tourProvider.reportScreenView({ screen: pathname, proposalId: selectedId });
    return () => tourProvider.reportScreenView(null);
  }, [pathname, selectedId, tourActive, tourProvider.reportScreenView]);

  useEffect(() => {
    const selection = tourProvider.targetSelection;
    if (selection === null || selection.pathname !== pathname) {
      return;
    }
    if (selection.nonce === lastTargetSelectionRef.current) {
      return;
    }
    lastTargetSelectionRef.current = selection.nonce;
    if (selection.proposalId !== null) {
      setSelectedId(selection.proposalId);
      setNotice(null);
      setConflict(null);
    }
  }, [pathname, tourProvider.targetSelection]);

  const loadQueue = useCallback(
    async (signal: AbortSignal) => {
      setLoading(true);
      setError(null);
      const query = new URLSearchParams({ limit: String(PAGE_SIZE) });
      if (cursor !== null) {
        query.set('cursor', cursor);
      }
      try {
        const response = await fetch(`/api/v1/approvals?${query.toString()}`, {
          cache: 'no-store',
          credentials: 'same-origin',
          signal,
        });
        if (!response.ok) {
          const problem = await readProblem(response);
          setError(problem.message ?? 'The approval queue could not be loaded.');
          setItems([]);
          return;
        }
        const parsed = ApprovalQueueResponseSchema.safeParse(await response.json());
        if (!parsed.success) {
          setError('The approval queue response was not valid.');
          setItems([]);
          return;
        }
        setItems(parsed.data.items);
        setNextCursor(parsed.data.nextCursor);
        setSelectedId(
          (current) => current ?? parsed.data.items[0]?.proposal.id ?? null,
        );
      } catch (caught) {
        if (!signal.aborted) {
          setError(
            caught instanceof Error && caught.name === 'AbortError'
              ? 'The approval queue request was cancelled.'
              : 'The approval queue could not reach the server.',
          );
        }
      } finally {
        if (!signal.aborted) {
          setLoading(false);
        }
      }
    },
    [cursor],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadQueue(controller.signal);
    return () => controller.abort();
  }, [loadQueue, reloadToken]);

  const loadDetail = useCallback(async (proposalId: string, signal: AbortSignal) => {
    setDetailLoading(true);
    setDetailError(null);
    try {
      const response = await fetch(`/api/v1/proposals/${proposalId}`, {
        cache: 'no-store',
        credentials: 'same-origin',
        signal,
      });
      if (signal.aborted) {
        return;
      }
      if (!response.ok) {
        const problem = await readProblem(response);
        if (signal.aborted) {
          return;
        }
        setDetailError(problem.message ?? 'The proposal could not be loaded.');
        setDetail(null);
        setEvidence([]);
        return;
      }
      const parsed = ActionProposalDetailSchema.safeParse(await response.json());
      if (signal.aborted) {
        return;
      }
      if (!parsed.success) {
        setDetailError('The proposal response was not valid.');
        setDetail(null);
        setEvidence([]);
        return;
      }
      setDetail(parsed.data);
      const ids = parsed.data.revision.items.flatMap((item) => item.evidenceIds);
      const loadedEvidence = await fetchEvidence(ids);
      if (signal.aborted) {
        return;
      }
      setEvidence(loadedEvidence);
    } catch (caught) {
      if (!signal.aborted) {
        setDetailError(
          caught instanceof Error && caught.name === 'AbortError'
            ? 'The proposal request was cancelled.'
            : 'The proposal could not reach the server.',
        );
      }
    } finally {
      if (!signal.aborted) {
        setDetailLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (initialProposalId === null) {
      return;
    }
    setSelectedId(initialProposalId);
    setNotice(null);
    setConflict(null);
  }, [initialProposalId]);

  useEffect(() => {
    if (selectedId === null) {
      setDetail(null);
      setEvidence([]);
      setDetailError(null);
      return;
    }
    setDetail(null);
    setEvidence([]);
    setDetailError(null);
    const controller = new AbortController();
    void loadDetail(selectedId, controller.signal);
    return () => controller.abort();
  }, [selectedId, loadDetail]);

  const reload = useCallback(
    (message: string | null) => {
      setNotice(message);
      setConflict(null);
      setReloadToken((value) => value + 1);
      if (selectedId !== null) {
        const controller = new AbortController();
        void loadDetail(selectedId, controller.signal);
      }
    },
    [loadDetail, selectedId],
  );

  return (
    <section className="nexus-approval-center" data-testid="approval-center">
      <div className="nexus-page-heading">
        <div>
          <p className="nexus-eyebrow">Human decisions</p>
          <h1>Approval center</h1>
          <p className="nexus-lede">
            Decisions bind the exact immutable revision and whole-plan hash. The server selects your
            role slot and recomputes every consequence; this page never grants execution.
          </p>
        </div>
        <StatusBadge tone="info">Replay</StatusBadge>
      </div>

      {notice ? (
        <Feedback variant="notice" title="Approval state updated" testId="approval-notice">
          {notice}
        </Feedback>
      ) : null}
      {conflict ? (
        <Feedback variant="error" title="The proposal changed" testId="approval-conflict">
          {conflict}
        </Feedback>
      ) : null}

      <div className="nexus-approval-layout">
        <section className="nexus-panel" aria-labelledby="approval-queue-heading" {...tourAnchorProps('approvals.queue')}>
          <div className="nexus-panel__header">
            <h2 id="approval-queue-heading">Your queue</h2>
            <StatusBadge tone="info">{items.length}</StatusBadge>
          </div>
          {error ? (
            <Feedback
              variant="error"
              title="Approval queue unavailable"
              testId="approval-queue-error"
              action={
                <button
                  className="nexus-button nexus-button--primary"
                  onClick={() => setReloadToken((value) => value + 1)}
                  type="button"
                >
                  Retry
                </button>
              }
            >
              {error}
            </Feedback>
          ) : loading && items.length === 0 ? (
            <Feedback variant="loading" title="Loading approvals" testId="approval-queue-loading" />
          ) : (
            <>
              <DataTable
                caption="Pending revisions where you still hold an unfilled role"
                columns={[
                  {
                    key: 'case',
                    header: 'Case',
                    render: (row) => (
                      <div className="nexus-approval-cell">
                        <Link href={`/cases/${row.proposal.caseId}`}>{row.proposal.caseId}</Link>
                        <button
                          className="nexus-button nexus-button--quiet"
                          data-testid="approval-select"
                          onClick={() => setSelectedId(row.proposal.id)}
                          type="button"
                        >
                          Review
                        </button>
                      </div>
                    ),
                  },
                  {
                    key: 'revision',
                    header: 'Revision',
                    align: 'right',
                    render: (row) => row.revision.revisionNumber,
                  },
                  {
                    key: 'impact',
                    header: 'Impact',
                    align: 'right',
                    render: (row) =>
                      row.revision.aggregateImpact
                        ? formatMinor(row.revision.aggregateImpact.amountMinor)
                        : 'not financial',
                  },
                  {
                    key: 'missing',
                    header: 'Missing roles',
                    render: (row) => row.missingRoles.join(', '),
                  },
                  {
                    key: 'expires',
                    header: 'Expires',
                    render: (row) => formatUtcTimestamp(row.revision.expiresAt),
                  },
                ]}
                rows={items}
                rowKey={(row) => row.proposal.id}
                testId="approval-table"
                emptyMessage="No pending revision needs your decision."
              />
              <div className="nexus-pagination" aria-label="Approval pagination">
                <button
                  className="nexus-button nexus-button--quiet"
                  disabled={cursorStack.length <= 1 || loading}
                  onClick={() => {
                    const stack = [...cursorStack];
                    stack.pop();
                    const previous = stack[stack.length - 1] ?? null;
                    setCursorStack(stack.length === 0 ? [null] : stack);
                    setCursor(previous);
                  }}
                  type="button"
                >
                  Previous
                </button>
                <span className="nexus-pagination__page">Page {cursorStack.length}</span>
                <button
                  className="nexus-button nexus-button--quiet"
                  disabled={nextCursor === null || loading}
                  onClick={() => {
                    setCursorStack((stack) => [...stack, nextCursor]);
                    setCursor(nextCursor);
                  }}
                  type="button"
                >
                  Next
                </button>
              </div>
            </>
          )}
        </section>

        <section className="nexus-panel" aria-labelledby="approval-detail-heading">
          <div className="nexus-panel__header">
            <h2 id="approval-detail-heading">Revision review</h2>
            {detail ? (
              <StatusBadge tone={proposalTone(detail.proposal.status)}>
                {detail.proposal.status}
              </StatusBadge>
            ) : null}
          </div>
          {detailLoading ? (
            <Feedback variant="loading" title="Loading revision" testId="approval-detail-loading" />
          ) : detailError ? (
            <Feedback variant="error" title="Revision unavailable" testId="approval-detail-error">
              {detailError}
            </Feedback>
          ) : detail === null ? (
            <Feedback variant="empty" title="Select a revision" testId="approval-detail-empty">
              Choose a pending revision from your queue to review its whole plan and evidence.
            </Feedback>
          ) : (
            <ProposalReview
              detail={detail}
              evidence={evidence}
              roles={roles}
              onDecided={(result) => {
                setDetail(result.proposal);
                const status = result.proposal.proposal.status;
                const missing = result.missingRoles;
                reload(
                  status === 'rejected'
                    ? 'Rejection recorded. The unexecuted plan and its active decisions were superseded.'
                    : status === 'approved'
                      ? 'Decision recorded. The required roles are complete; the waiting run was resumed for server-side execution.'
                      : `Decision recorded. Still missing: ${missing.join(', ')}.`,
                );
              }}
              onConflict={(message) => {
                reload(null);
                setConflict(message);
              }}
            />
          )}
        </section>
      </div>
    </section>
  );
}
