'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import type { AdminFailure, AdminFailuresView } from '@nexus/contracts';
import { Feedback, StatusBadge } from '@nexus/ui';
import { AdminRequestError, fetchAdminFailures, retryFailure } from './api';

function actionLabel(failure: AdminFailure): string {
  if (failure.kind === 'unknown_execution') {
    return 'Receipt reconciliation required';
  }
  return failure.retryable ? 'Retry original event' : 'Inspect source';
}

export function AdminFailureInspection() {
  const [view, setView] = useState<AdminFailuresView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [retrying, setRetrying] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setView(await fetchAdminFailures());
    } catch (caught) {
      setError(
        caught instanceof AdminRequestError
          ? caught.message
          : 'The failure report could not be loaded.',
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function retry(failure: AdminFailure): Promise<void> {
    setRetrying(failure.id);
    setError(null);
    setNotice(null);
    try {
      const result = await retryFailure(failure.id);
      setNotice(result.message);
      await load();
    } catch (caught) {
      setError(
        caught instanceof AdminRequestError
          ? caught.message
          : 'The retry request was rejected.',
      );
    } finally {
      setRetrying(null);
    }
  }

  return (
    <div className="nexus-stack" data-testid="admin-failures">
      <div className="nexus-page-heading">
        <div>
          <p className="nexus-eyebrow">Administration</p>
          <h1>Failures and recovery</h1>
          <p className="nexus-lede">
            Dead letters may be retried through their original durable delivery; unknown commands
            are only reconciled from a simulator receipt. Neither path can force a business success
            or bypass approval, authorization or revalidation.
          </p>
        </div>
        <StatusBadge tone="info">Admin only</StatusBadge>
      </div>
      <nav className="nexus-inline-status" aria-label="Administration sections">
        <Link className="nexus-button nexus-button--quiet" href="/admin/models">
          Models
        </Link>
        <Link className="nexus-button nexus-button--quiet" href="/admin/usage">
          Usage and cost
        </Link>
        <Link className="nexus-button nexus-button--quiet" href="/admin/workflows">
          Workflow limits
        </Link>
        <Link className="nexus-button nexus-button--quiet" href="/admin/failures">
          Failures
        </Link>
        <Link className="nexus-button nexus-button--quiet" href="/admin/evaluations">
          Evaluations
        </Link>
      </nav>

      {notice !== null ? (
        <Feedback variant="notice" title="Failure action recorded" testId="admin-failures-notice">
          {notice}
        </Feedback>
      ) : null}
      {error !== null ? (
        <Feedback variant="error" title="Failure action rejected" testId="admin-failures-error">
          {error}
        </Feedback>
      ) : null}

      {loading ? (
        <Feedback variant="loading" title="Loading failures" testId="admin-failures-loading">
          Reading dead letters and unknown executions for the active sandbox.
        </Feedback>
      ) : view === null ? (
        <Feedback variant="error" title="No failure report" testId="admin-failures-empty">
          No failure report is available.
        </Feedback>
      ) : view.failures.length === 0 ? (
        <Feedback variant="empty" title="No failures" testId="admin-failures-none">
          There are no dead letters or unknown executions in this sandbox.
        </Feedback>
      ) : (
        <section className="nexus-panel" aria-labelledby="failures-heading">
          <div className="nexus-panel__header">
            <h2 id="failures-heading">Recorded failures</h2>
            <span className="nexus-hint">As of {view.asOf}</span>
          </div>
          <div className="nexus-table-wrap">
            <table className="nexus-table">
              <caption>Dead letters and unknown executions</caption>
              <thead>
                <tr>
                  <th scope="col">Kind</th>
                  <th scope="col">Source</th>
                  <th scope="col">Reason / state</th>
                  <th scope="col">Recorded</th>
                  <th scope="col">Safe next action</th>
                </tr>
              </thead>
              <tbody>
                {view.failures.map((failure) => (
                  <tr key={`${failure.kind}-${failure.id}`} data-testid={`failure-row-${failure.id}`}>
                    <th scope="row">
                      <StatusBadge tone={failure.kind === 'dead_letter' ? 'review' : 'danger'}>
                        {failure.kind === 'dead_letter' ? 'Dead letter' : 'Unknown execution'}
                      </StatusBadge>
                    </th>
                    <td>
                      {failure.kind === 'dead_letter'
                        ? `${failure.consumerName} · ${failure.eventType ?? 'unknown event'}`
                        : `${failure.commandKind} · case ${failure.caseId}`}
                    </td>
                    <td>
                      {failure.kind === 'dead_letter'
                        ? `${failure.reasonCode}: ${failure.reasonDetail}`
                        : `${failure.lastError ?? 'final state unknown'} after ${failure.attemptCount} attempts`}
                    </td>
                    <td>
                      {failure.kind === 'dead_letter' ? failure.createdAt : failure.updatedAt}
                    </td>
                    <td>
                      <div className="nexus-inline-status">
                        <span className="nexus-hint">{actionLabel(failure)}</span>
                        {failure.kind === 'dead_letter' && failure.retryable ? (
                          <button
                            className="nexus-button nexus-button--quiet"
                            type="button"
                            disabled={retrying !== null}
                            onClick={() => {
                              void retry(failure);
                            }}
                            data-testid={`failure-retry-${failure.id}`}
                          >
                            {retrying === failure.id ? 'Retrying…' : 'Retry'}
                          </button>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
