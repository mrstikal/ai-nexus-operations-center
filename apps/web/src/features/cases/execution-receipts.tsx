'use client';

import { useEffect, useState } from 'react';
import {
  ActionProposalProgressSchema,
  type ActionProposalProgress,
} from '@nexus/contracts';
import { Feedback, StatusBadge } from '@nexus/ui';
import { tourAnchorProps } from '../tour/tour-anchor-attributes';
import { useTourProvider } from '../tour/tour-provider';
import { formatUtcTimestamp } from './format';

export interface ExecutionReceiptsProps {
  readonly proposalId: string | null;
  readonly revisionId: string | null;
}

const RECEIPT_ONLY_NOTE =
  'Only the persisted receipt identity and resulting entity are shown; full receipt bodies and action payloads stay on the server.';

export function ExecutionReceipts({ proposalId, revisionId }: ExecutionReceiptsProps) {
  const { snapshot } = useTourProvider();
  const [progress, setProgress] = useState<ActionProposalProgress | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const shared =
    proposalId !== null &&
    revisionId !== null &&
    snapshot?.proposal !== null &&
    snapshot?.proposal !== undefined &&
    snapshot.proposal.detail.proposal.id === proposalId &&
    snapshot.proposal.detail.revision.id === revisionId
      ? snapshot.proposal
      : null;

  useEffect(() => {
    if (proposalId === null || revisionId === null || shared !== null) {
      setLoading(false);
      setError(null);
      setProgress(null);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setProgress(null);
    void (async () => {
      try {
        const response = await fetch(`/api/v1/proposals/${proposalId}/progress`, {
          cache: 'no-store',
          credentials: 'same-origin',
          signal: controller.signal,
        });
        if (!response.ok) {
          setError(
            response.status === 403
              ? 'The server denied access to this proposal progress.'
              : response.status === 404
                ? 'No current revision of this proposal is visible in the active sandbox.'
                : 'The proposal progress could not be read.',
          );
          return;
        }
        const parsed = ActionProposalProgressSchema.safeParse(await response.json());
        if (!parsed.success) {
          setError('The proposal progress response was not valid.');
          return;
        }
        setProgress(parsed.data);
      } catch (caught) {
        if (!(caught instanceof DOMException && caught.name === 'AbortError')) {
          setError('The proposal progress could not reach the server.');
        }
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    })();
    return () => controller.abort();
  }, [proposalId, revisionId, shared]);

  const value = shared ?? progress;

  return (
    <section
      className="nexus-panel"
      aria-labelledby="execution-receipts-heading"
      data-testid="execution-receipts"
      {...tourAnchorProps('case.history.receipt')}
    >
      <div className="nexus-panel__header">
        <h2 id="execution-receipts-heading">Execution receipts</h2>
        {value === null ? null : (
          <StatusBadge tone="info">
            <span data-testid="execution-receipts-count">{value.items.length} item(s)</span>
          </StatusBadge>
        )}
      </div>
      <p className="nexus-hint">{RECEIPT_ONLY_NOTE}</p>
      {proposalId === null || revisionId === null ? (
        <Feedback variant="empty" title="No proposal is bound to this case" testId="receipts-empty">
          No current proposal exists, so no execution item or receipt can be shown.
        </Feedback>
      ) : loading ? (
        <Feedback variant="loading" title="Loading execution receipts" testId="receipts-loading" />
      ) : error !== null ? (
        <Feedback variant="error" title="Execution receipts unavailable" testId="receipts-error">
          {error}
        </Feedback>
      ) : value === null ? null : value.items.length === 0 ? (
        <Feedback variant="empty" title="The revision has no items" testId="receipts-empty">
          This revision contains no action item, so no receipt is expected.
        </Feedback>
      ) : (
        <>
          <p className="nexus-hint" data-testid="receipts-as-of">
            Observed {formatUtcTimestamp(value.asOf)} · revision{' '}
            <code>{value.detail.revision.id}</code>
          </p>
          <ol className="nexus-timeline">
            {value.items.map((item) => (
              <li key={item.itemId} className="nexus-timeline__item">
                <div className="nexus-inline-status">
                  <StatusBadge
                    tone={
                      item.status === 'succeeded'
                        ? 'success'
                        : item.status === 'permanent_failure' || item.status === 'cancelled'
                          ? 'danger'
                          : 'info'
                    }
                  >
                    {item.status ?? 'not started'}
                  </StatusBadge>
                  <code data-testid="execution-receipt-kind">{item.kind}</code>
                </div>
                {item.receipt === null ? (
                  <p className="nexus-hint" data-testid="execution-receipt-absent">
                    No receipt recorded yet for this item.
                  </p>
                ) : (
                  <div data-testid="execution-receipt">
                    <p>
                      Receipt <code data-testid="execution-receipt-id">{item.receipt.id}</code>
                    </p>
                    <p className="nexus-hint" data-testid="execution-receipt-result">
                      {item.receipt.result.system} {item.receipt.result.type}{' '}
                      {item.receipt.result.id} · version {item.receipt.result.version} · recorded{' '}
                      {formatUtcTimestamp(item.receipt.recordedAt)}
                    </p>
                  </div>
                )}
              </li>
            ))}
          </ol>
        </>
      )}
    </section>
  );
}
