'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import {
  CASE_STATUSES,
  CaseListResponseSchema,
  type CaseListResponse,
  type CaseStatus,
} from '@nexus/contracts';
import { DataTable, Feedback, StatusBadge, type StatusTone } from '@nexus/ui';
import { readProblem } from '../../lib/browser';
import { formatUtcTimestamp } from './format';

const PAGE_SIZE = 25;

export function caseTone(status: CaseStatus): StatusTone {
  switch (status) {
    case 'resolved':
      return 'success';
    case 'escalated':
    case 'cancelled':
      return 'danger';
    case 'needs_approval':
    case 'needs_input':
    case 'executing':
      return 'review';
    default:
      return 'info';
  }
}

export function CaseTable() {
  const [status, setStatus] = useState<CaseStatus | ''>('');
  const [items, setItems] = useState<CaseListResponse['items']>([]);
  const [cursorStack, setCursorStack] = useState<Array<string | null>>([null]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  const load = useCallback(
    async (signal: AbortSignal) => {
      setLoading(true);
      setError(null);
      const query = new URLSearchParams({ limit: String(PAGE_SIZE) });
      if (status !== '') {
        query.set('status', status);
      }
      if (cursor !== null) {
        query.set('cursor', cursor);
      }
      try {
        const response = await fetch(`/api/v1/cases?${query.toString()}`, {
          cache: 'no-store',
          credentials: 'same-origin',
          signal,
        });
        if (!response.ok) {
          const problem = await readProblem(response);
          setError(problem.message ?? 'The case list could not be loaded.');
          setItems([]);
          return;
        }
        const parsed = CaseListResponseSchema.safeParse(await response.json());
        if (!parsed.success) {
          setError('The case list response was not valid.');
          setItems([]);
          return;
        }
        setItems(parsed.data.items);
        setNextCursor(parsed.data.nextCursor);
      } catch (caught) {
        if (!signal.aborted) {
          setError(
            caught instanceof Error && caught.name === 'AbortError'
              ? 'The case list request was cancelled.'
              : 'The case list could not reach the server.',
          );
        }
      } finally {
        if (!signal.aborted) {
          setLoading(false);
        }
      }
    },
    [cursor, status],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, reloadToken]);

  return (
    <section aria-labelledby="case-list-heading" data-testid="case-list">
      <div className="nexus-page-heading">
        <div>
          <p className="nexus-eyebrow">Scenario A</p>
          <h1 id="case-list-heading">Supply cases</h1>
          <p className="nexus-lede">
            Inspect the persisted investigation, its evidence and the real execution trace. This
            view is read-only for the approval path.
          </p>
        </div>
        <StatusBadge tone="info">Replay</StatusBadge>
      </div>

      <div className="nexus-toolbar" role="group" aria-label="Case filters">
        <label className="nexus-field nexus-field--inline">
          <span className="nexus-field__label">Status</span>
          <select
            className="nexus-field__input"
            data-testid="case-status-filter"
            value={status}
            onChange={(event) => {
              const next = event.target.value as CaseStatus | '';
              setStatus(next);
              setCursorStack([null]);
              setCursor(null);
            }}
          >
            <option value="">All statuses</option>
            {CASE_STATUSES.map((entry) => (
              <option key={entry} value={entry}>
                {entry}
              </option>
            ))}
          </select>
        </label>
        <button
          className="nexus-button nexus-button--quiet"
          disabled={loading}
          onClick={() => setReloadToken((value) => value + 1)}
          type="button"
        >
          Refresh
        </button>
        <span className="nexus-toolbar__count" aria-live="polite">
          {loading ? 'Loading…' : `${items.length} case${items.length === 1 ? '' : 's'}`}
        </span>
      </div>

      {error ? (
        <Feedback
          variant="error"
          title="Case list unavailable"
          testId="case-list-error"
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
        <Feedback variant="loading" title="Loading cases" testId="case-list-loading" />
      ) : (
        <>
          <DataTable
            caption="Cases in the active sandbox"
            columns={[
              {
                key: 'title',
                header: 'Case',
                render: (row) => (
                  <Link href={`/cases/${row.id}`} data-testid="case-row-link">
                    {row.title}
                  </Link>
                ),
              },
              {
                key: 'status',
                header: 'Status',
                render: (row) => (
                  <StatusBadge tone={caseTone(row.status)}>{row.status}</StatusBadge>
                ),
              },
              {
                key: 'version',
                header: 'Version',
                align: 'right',
                render: (row) => row.version,
              },
              {
                key: 'updated',
                header: 'Updated',
                render: (row) => formatUtcTimestamp(row.updatedAt),
              },
              {
                key: 'reason',
                header: 'Terminal reason',
                render: (row) => row.terminalReason ?? '—',
              },
            ]}
            rows={items}
            rowKey={(row) => row.id}
            testId="case-table"
            emptyMessage="No cases match this filter."
          />
          <div className="nexus-pagination" aria-label="Case pagination">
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
            <span className="nexus-pagination__page">
              Page {cursorStack.length}
            </span>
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
  );
}
