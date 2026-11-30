'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { Feedback, NumberField, StatusBadge, TextField } from '@nexus/ui';
import type { AdminLimitsView, RuntimeLimitRevision } from '@nexus/contracts';
import {
  activateRuntimeLimitRevision,
  AdminRequestError,
  createRuntimeLimitRevision,
  fetchAdminLimits,
} from './api';

const DEFAULT_FORM = { revision: '', maxActiveMs: '300000', maxStepAttempts: '3' };

function isActive(revision: RuntimeLimitRevision): boolean {
  return revision.status === 'active';
}

export function AdminWorkflowLimits() {
  const [view, setView] = useState<AdminLimitsView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [form, setForm] = useState(DEFAULT_FORM);
  const [submitting, setSubmitting] = useState(false);
  const [activating, setActivating] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setView(await fetchAdminLimits());
    } catch (caught) {
      setError(
        caught instanceof AdminRequestError
          ? caught.message
          : 'The runtime limits could not be loaded.',
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function submit(): Promise<void> {
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      const maxActiveMs = Number(form.maxActiveMs);
      const maxStepAttempts = Number(form.maxStepAttempts);
      if (!Number.isInteger(maxActiveMs) || !Number.isInteger(maxStepAttempts)) {
        throw new AdminRequestError('Both limits must be whole numbers.');
      }
      const revision = await createRuntimeLimitRevision({
        revision: form.revision,
        config: { maxActiveMs, maxStepAttempts },
      });
      setNotice(
        `Revision ${revision.revision} stored as ${revision.status}. Activate it to apply it to ` +
          'newly scheduled runs; existing runs keep their pinned limits.',
      );
      setForm(DEFAULT_FORM);
      await load();
    } catch (caught) {
      setError(
        caught instanceof AdminRequestError ? caught.message : 'The revision was rejected.',
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function activate(revision: RuntimeLimitRevision): Promise<void> {
    setActivating(revision.id);
    setError(null);
    setNotice(null);
    try {
      const updated = await activateRuntimeLimitRevision(revision);
      setNotice(
        `Revision ${updated.revision} is active. Only runs scheduled after this activation use it.`,
      );
      await load();
    } catch (caught) {
      setError(
        caught instanceof AdminRequestError ? caught.message : 'Activation was rejected.',
      );
    } finally {
      setActivating(null);
    }
  }

  return (
    <div className="nexus-stack" data-testid="admin-workflows">
      <div className="nexus-page-heading">
        <div>
          <p className="nexus-eyebrow">Administration</p>
          <h1>Workflow limits</h1>
          <p className="nexus-lede">
            Runtime revisions may only lower the active-run time and step-attempt ceilings. Hard
            schema bounds cannot be raised, and approvals, review or security behavior cannot be
            disabled here. A new revision affects new runs only.
          </p>
        </div>
        <StatusBadge tone="info">Bounded revisions</StatusBadge>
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
        <Feedback variant="notice" title="Runtime limits updated" testId="admin-limits-notice">
          {notice}
        </Feedback>
      ) : null}
      {error !== null ? (
        <Feedback variant="error" title="Runtime limit change rejected" testId="admin-limits-error">
          {error}
        </Feedback>
      ) : null}

      {loading ? (
        <Feedback variant="loading" title="Loading runtime limits" testId="admin-limits-loading">
          Reading the active immutable revision.
        </Feedback>
      ) : view === null ? (
        <Feedback variant="error" title="No runtime limits" testId="admin-limits-empty">
          No runtime limit administration view is available.
        </Feedback>
      ) : (
        <>
          <section className="nexus-panel" aria-labelledby="limits-active-heading">
            <div className="nexus-panel__header">
              <h2 id="limits-active-heading">Active revision</h2>
              <StatusBadge tone={view.active ? 'success' : 'neutral'}>
                {view.active?.revision ?? 'compiled defaults'}
              </StatusBadge>
            </div>
            <dl className="nexus-detail-list" data-testid="admin-limits-active">
              <div>
                <dt>Active run time limit</dt>
                <dd>
                  {(view.active?.config.maxActiveMs ?? view.hardBounds.maxActiveMs).toString()} ms
                </dd>
              </div>
              <div>
                <dt>Step attempt cap</dt>
                <dd>{(view.active?.config.maxStepAttempts ?? view.hardBounds.maxStepAttempts).toString()}</dd>
              </div>
              <div>
                <dt>Hard schema bounds</dt>
                <dd>
                  {view.hardBounds.maxActiveMs} ms · {view.hardBounds.maxStepAttempts} attempts
                </dd>
              </div>
            </dl>
            <p className="nexus-hint">
              Run time is clamped at schedule time, and step retries are capped for the new run&apos;s
              journal rows. An already scheduled run is never rewritten.
            </p>
          </section>

          <section className="nexus-panel" aria-labelledby="limits-list-heading">
            <div className="nexus-panel__header">
              <h2 id="limits-list-heading">Revisions</h2>
              <span className="nexus-hint">Newest first · bounded to 20</span>
            </div>
            {view.revisions.length === 0 ? (
              <p className="nexus-hint" data-testid="admin-limits-none">
                No runtime revision exists. Compiled default limits apply.
              </p>
            ) : (
              <div className="nexus-table-wrap">
                <table className="nexus-table">
                  <thead>
                    <tr>
                      <th scope="col">Revision</th>
                      <th scope="col">Status</th>
                      <th scope="col" data-align="right">
                        Max active ms
                      </th>
                      <th scope="col" data-align="right">
                        Max step attempts
                      </th>
                      <th scope="col">Created</th>
                      <th scope="col">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {view.revisions.map((revision) => (
                      <tr key={revision.id} data-testid={`admin-limit-row-${revision.revision}`}>
                        <th scope="row">{revision.revision}</th>
                        <td>
                          <StatusBadge tone={isActive(revision) ? 'success' : 'neutral'}>
                            {revision.status}
                          </StatusBadge>
                        </td>
                        <td data-align="right">{revision.config.maxActiveMs}</td>
                        <td data-align="right">{revision.config.maxStepAttempts}</td>
                        <td>{revision.createdAt}</td>
                        <td>
                          {revision.status === 'candidate' ? (
                            <button
                              className="nexus-button nexus-button--quiet"
                              type="button"
                              disabled={activating !== null}
                              onClick={() => {
                                void activate(revision);
                              }}
                              data-testid={`admin-limit-activate-${revision.revision}`}
                            >
                              {activating === revision.id ? 'Activating…' : 'Activate'}
                            </button>
                          ) : (
                            <span className="nexus-hint">immutable</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="nexus-panel" aria-labelledby="limits-form-heading">
            <div className="nexus-panel__header">
              <h2 id="limits-form-heading">Create a lower revision</h2>
              <span className="nexus-hint">Server-side hard-bound validation</span>
            </div>
            <form
              className="nexus-form-grid"
              onSubmit={(event) => {
                event.preventDefault();
                void submit();
              }}
            >
              <TextField
                id="limit-revision"
                label="Revision name"
                value={form.revision}
                onChange={(value) => setForm({ ...form, revision: value })}
                required
                maxLength={100}
                testId="admin-limit-revision"
              />
              <NumberField
                id="max-active-ms"
                label="Maximum active time (ms)"
                value={form.maxActiveMs}
                onChange={(value) => setForm({ ...form, maxActiveMs: value })}
                min={1000}
                max={view.hardBounds.maxActiveMs}
                hint={`Floor 1000 ms, hard ceiling ${view.hardBounds.maxActiveMs} ms.`}
                required
                testId="admin-limit-active-ms"
              />
              <NumberField
                id="max-step-attempts"
                label="Maximum step attempts"
                value={form.maxStepAttempts}
                onChange={(value) => setForm({ ...form, maxStepAttempts: value })}
                min={1}
                max={view.hardBounds.maxStepAttempts}
                hint={`Floor 1, hard ceiling ${view.hardBounds.maxStepAttempts}. External steps always stay at one attempt.`}
                required
                testId="admin-limit-step-attempts"
              />
              <div className="nexus-form-actions">
                <button
                  className="nexus-button nexus-button--primary"
                  type="submit"
                  disabled={submitting}
                  data-testid="admin-limit-submit"
                >
                  {submitting ? 'Storing revision…' : 'Store candidate revision'}
                </button>
              </div>
            </form>
          </section>
        </>
      )}
    </div>
  );
}
