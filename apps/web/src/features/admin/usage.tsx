'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import type { AdminUsageView } from '@nexus/contracts';
import { Feedback, StatusBadge } from '@nexus/ui';
import { AdminRequestError, fetchAdminUsage } from './api';

export function formatMicrousd(value: string): string {
  if (!/^\d{1,16}$/.test(value)) {
    return value;
  }
  const amount = BigInt(value);
  const whole = amount / 1_000_000n;
  const fraction = (amount % 1_000_000n).toString().padStart(6, '0');
  return `$${whole}.${fraction}`;
}

export function AdminUsageReport() {
  const [view, setView] = useState<AdminUsageView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setView(await fetchAdminUsage());
    } catch (caught) {
      setError(
        caught instanceof AdminRequestError
          ? caught.message
          : 'The usage report could not be loaded.',
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="nexus-stack" data-testid="admin-usage">
      <div className="nexus-page-heading">
        <div>
          <p className="nexus-eyebrow">Administration</p>
          <h1>Usage and cost</h1>
          <p className="nexus-lede">
            Read-only totals from the immutable model-call ledger. Replay spend is zero; a
            reservation is not spend; provider-reported and tariff-estimated live amounts are shown
            separately.
          </p>
        </div>
        <StatusBadge tone="info">Ledger · read-only</StatusBadge>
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

      {error !== null ? (
        <Feedback variant="error" title="Usage report unavailable" testId="admin-usage-error">
          {error}
        </Feedback>
      ) : null}
      {loading ? (
        <Feedback variant="loading" title="Loading usage" testId="admin-usage-loading">
          Aggregating the sandbox model-call ledger.
        </Feedback>
      ) : view === null ? (
        <Feedback variant="error" title="No usage report" testId="admin-usage-empty">
          No ledger aggregate is available.
        </Feedback>
      ) : (
        <>
          <section className="nexus-panel" aria-labelledby="usage-totals-heading">
            <div className="nexus-panel__header">
              <h2 id="usage-totals-heading">Totals</h2>
              <span className="nexus-hint">As of {view.asOf}</span>
            </div>
            <div className="nexus-table-wrap">
              <table className="nexus-table" data-testid="usage-totals">
                <caption>Ledger totals for the active sandbox</caption>
                <tbody>
                  <tr>
                    <th scope="row">Calls (total / replay / live)</th>
                    <td data-testid="usage-calls">
                      {view.totals.calls} / {view.totals.replayCalls} / {view.totals.liveCalls}
                    </td>
                  </tr>
                  <tr>
                    <th scope="row">States (reserved / settled / failed / uncertain)</th>
                    <td>
                      {view.totals.reservedCalls} / {view.totals.settledCalls} /{' '}
                      {view.totals.failedCalls} / {view.totals.uncertainCalls}
                    </td>
                  </tr>
                  <tr>
                    <th scope="row">Replay actual cost</th>
                    <td data-testid="usage-replay-cost">
                      {formatMicrousd(view.totals.replayActualMicrousd)} (zero by definition)
                    </td>
                  </tr>
                  <tr>
                    <th scope="row">Provider-reported live cost</th>
                    <td data-testid="usage-reported-cost">
                      {formatMicrousd(view.totals.reportedMicrousd)}
                    </td>
                  </tr>
                  <tr>
                    <th scope="row">Tariff-estimated live cost</th>
                    <td data-testid="usage-estimated-cost">
                      {formatMicrousd(view.totals.estimatedMicrousd)}
                    </td>
                  </tr>
                  <tr>
                    <th scope="row">Open reservations (not spend)</th>
                    <td data-testid="usage-reserved">
                      {formatMicrousd(view.totals.reservedMicrousd)}
                    </td>
                  </tr>
                  <tr>
                    <th scope="row">Uncertain reservations</th>
                    <td data-testid="usage-uncertain">
                      {formatMicrousd(view.totals.uncertainMicrousd)}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>

          <div className="nexus-knowledge-layout">
            <section className="nexus-panel" aria-labelledby="usage-role-heading">
              <div className="nexus-panel__header">
                <h2 id="usage-role-heading">By role and route</h2>
                <span className="nexus-hint">Includes retries and fallbacks</span>
              </div>
              {view.byRole.length === 0 ? (
                <p className="nexus-hint">No model call has been recorded.</p>
              ) : (
                <div className="nexus-table-wrap">
                  <table className="nexus-table">
                    <thead>
                      <tr>
                        <th scope="col">Role</th>
                        <th scope="col">Mode</th>
                        <th scope="col">Route</th>
                        <th scope="col" data-align="right">
                          Calls
                        </th>
                        <th scope="col" data-align="right">
                          Settled
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {view.byRole.map((row) => (
                        <tr key={`${row.role}-${row.mode}-${row.provider}-${row.model}`}>
                          <th scope="row">{row.role}</th>
                          <td>{row.mode}</td>
                          <td>
                            {row.provider}/{row.model}
                          </td>
                          <td data-align="right">{row.calls}</td>
                          <td data-align="right">{formatMicrousd(row.settledMicrousd)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            <section className="nexus-panel" aria-labelledby="usage-provider-heading">
              <div className="nexus-panel__header">
                <h2 id="usage-provider-heading">Live by provider</h2>
                <span className="nexus-hint">Reported versus estimated</span>
              </div>
              {view.byProvider.length === 0 ? (
                <p className="nexus-hint">No live call has been recorded; replay is unaffected.</p>
              ) : (
                <div className="nexus-table-wrap">
                  <table className="nexus-table">
                    <thead>
                      <tr>
                        <th scope="col">Provider / model</th>
                        <th scope="col">Requested routing</th>
                        <th scope="col">Reported identity</th>
                        <th scope="col" data-align="right">
                          Calls
                        </th>
                        <th scope="col" data-align="right">
                          Reported
                        </th>
                        <th scope="col" data-align="right">
                          Estimated
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {view.byProvider.map((row) => (
                        <tr key={`${row.provider}-${row.model}`}>
                          <th scope="row">
                            {row.provider}/{row.model}
                          </th>
                          <td>
                            {row.requestedTransports?.join(', ') ?? row.provider}
                            {row.upstreamConstraints?.length
                              ? ` · upstream ${row.upstreamConstraints.join(', ')}`
                              : ''}
                          </td>
                          <td data-testid="usage-provider-reported">
                            {row.reportedProviders?.length || row.reportedModels?.length
                              ? `${row.reportedProviders?.join(', ') ?? 'unknown'} / ${row.reportedModels?.join(', ') ?? 'unknown'}`
                              : 'Not reported'}
                            {row.providerRequestIds?.length
                              ? ` · request ${row.providerRequestIds.join(', ')}`
                              : ''}
                          </td>
                          <td data-align="right">{row.calls}</td>
                          <td data-align="right">{formatMicrousd(row.reportedMicrousd)}</td>
                          <td data-align="right">{formatMicrousd(row.estimatedMicrousd)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>

          <section className="nexus-panel" aria-labelledby="usage-uncertain-heading">
            <div className="nexus-panel__header">
              <h2 id="usage-uncertain-heading">Uncertain reservations</h2>
              <StatusBadge tone={view.uncertain.length > 0 ? 'review' : 'success'}>
                {view.uncertain.length > 0 ? 'Requires reconciliation' : 'None'}
              </StatusBadge>
            </div>
            {view.uncertain.length === 0 ? (
              <p className="nexus-hint">
                No call retained an unaccounted reservation. Open reservations are counted
                separately and are not spend.
              </p>
            ) : (
              <div className="nexus-table-wrap">
                <table className="nexus-table">
                  <thead>
                    <tr>
                      <th scope="col">Call</th>
                      <th scope="col">Role</th>
                      <th scope="col">Route</th>
                      <th scope="col" data-align="right">
                        Retained
                      </th>
                      <th scope="col">Started</th>
                    </tr>
                  </thead>
                  <tbody>
                    {view.uncertain.map((row) => (
                      <tr key={row.callId}>
                        <td className="nexus-code-block">{row.callId}</td>
                        <td>{row.role}</td>
                        <td>
                          {row.provider}/{row.model}
                        </td>
                        <td data-align="right">{formatMicrousd(row.reservedMicrousd)}</td>
                        <td>{row.startedAt}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
