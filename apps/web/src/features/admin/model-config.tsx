'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import {
  MODEL_ROLES,
  type AdminModelsView,
  type ModelRevisionRequest,
} from '@nexus/contracts';
import {
  Feedback,
  SelectField,
  StatusBadge,
  TextField,
} from '@nexus/ui';
import {
  AdminRequestError,
  createModelRevision,
  fetchAdminModels,
} from './api';
import { CapabilityStatus } from './capability-status';

function statusTone(status: string): 'success' | 'review' | 'danger' | 'neutral' {
  if (status === 'active' || status === 'ready') {
    return 'success';
  }
  if (status === 'rejected') {
    return 'danger';
  }
  if (status === 'candidate' || status === 'validating') {
    return 'review';
  }
  return 'neutral';
}

const EMPTY_FORM: ModelRevisionRequest = {
  configRevision: '',
  mode: 'live',
  chatModel: '',
  verifyModel: '',
  embedModel: '',
  fallbackModel: null,
};

export function AdminModelConfiguration() {
  const [view, setView] = useState<AdminModelsView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [form, setForm] = useState<ModelRevisionRequest>(EMPTY_FORM);
  const [submitting, setSubmitting] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await fetchAdminModels();
      setView(next);
      setForm((current) => ({
        ...current,
        chatModel:
          current.chatModel !== ''
            ? current.chatModel
            : (next.availableModels.find((model) => model.roles.includes('vision'))?.modelId ??
              ''),
        verifyModel:
          current.verifyModel !== ''
            ? current.verifyModel
            : (next.availableModels.find((model) => model.roles.includes('verify'))?.modelId ??
              ''),
        embedModel:
          current.embedModel !== ''
            ? current.embedModel
            : (next.availableModels.find((model) => model.roles.includes('embed'))?.modelId ??
              ''),
      }));
    } catch (caught) {
      setError(
        caught instanceof AdminRequestError
          ? caught.message
          : 'The model configuration could not be loaded.',
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const chatOptions = useMemo(
    () =>
      (view?.availableModels ?? [])
        .filter((model) => model.roles.includes('vision') && model.roles.includes('analyse'))
        .map((model) => ({
          value: model.modelId,
          label: `${model.modelId} · in ${model.inputMicrousdPerToken} / out ${model.outputMicrousdPerToken} µUSD per token`,
        })),
    [view],
  );
  const verifyOptions = useMemo(
    () =>
      (view?.availableModels ?? [])
        .filter((model) => model.roles.includes('verify'))
        .map((model) => ({ value: model.modelId, label: model.modelId })),
    [view],
  );
  const embedOptions = useMemo(
    () =>
      (view?.availableModels ?? [])
        .filter((model) => model.roles.includes('embed'))
        .map((model) => ({ value: model.modelId, label: model.modelId })),
    [view],
  );
  const fallbackOptions = useMemo(() => {
    const candidates = (view?.availableModels ?? []).filter(
      (model) => model.roles.length === MODEL_ROLES.length,
    );
    return [
      { value: '', label: 'None' },
      ...candidates.map((model) => ({ value: model.modelId, label: model.modelId })),
    ];
  }, [view]);

  async function submit(): Promise<void> {
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      const response = await createModelRevision({
        ...form,
        fallbackModel: form.fallbackModel === '' ? null : form.fallbackModel,
      });
      setNotice(
        `Revision ${response.validation.configRevision} stored as ${response.validation.status}. ` +
          'A worker preflight and a ZDR-only privacy attestation are required before activation; ' +
          'existing runs keep their pinned configuration.',
      );
      await load();
    } catch (caught) {
      setError(
        caught instanceof AdminRequestError
          ? caught.message
          : 'The model revision was rejected.',
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="nexus-stack" data-testid="admin-models">
      <div className="nexus-page-heading">
        <div>
          <p className="nexus-eyebrow">Administration</p>
          <h1>Model configuration</h1>
          <p className="nexus-lede">
            Inspect the preflighted routing revision and the routes actually used by the ledger.
            A model revision is immutable and applies to new runs only. API keys, provider URLs and
            prompts are not editable here.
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
        <Feedback variant="notice" title="Model revision stored" testId="admin-models-notice">
          {notice}
        </Feedback>
      ) : null}
      {error !== null ? (
        <Feedback variant="error" title="Model administration failed" testId="admin-models-error">
          {error}
        </Feedback>
      ) : null}

      {loading ? (
        <Feedback variant="loading" title="Loading model configuration" testId="admin-models-loading">
          Reading the latest validation and ledger usage.
        </Feedback>
      ) : view === null ? (
        <Feedback variant="error" title="No model configuration" testId="admin-models-empty">
          No configuration administration view is available.
        </Feedback>
      ) : (
        <>
          <CapabilityStatus status={view.liveStatus} />

          <section className="nexus-panel" aria-labelledby="validation-heading">
            <div className="nexus-panel__header">
              <h2 id="validation-heading">Latest preflight</h2>
              <StatusBadge tone={statusTone(view.validation?.status ?? 'candidate')}>
                {view.validation?.status ?? 'none'}
              </StatusBadge>
            </div>
            {view.validation === null ? (
              <p className="nexus-hint" data-testid="admin-validation-none">
                No live model configuration preflight has been recorded. Replay remains available.
              </p>
            ) : (
              <dl className="nexus-detail-list" data-testid="admin-validation">
                <div>
                  <dt>Revision</dt>
                  <dd>{view.validation.configRevision}</dd>
                </div>
                <div>
                  <dt>Active revision</dt>
                  <dd>{view.activeRevision ?? 'none'}</dd>
                </div>
                <div>
                  <dt>Config hash</dt>
                  <dd className="nexus-code-block">{view.validation.configHash}</dd>
                </div>
                <div>
                  <dt>Key configured</dt>
                  <dd>
                    {view.validation.keyConfigured
                      ? 'yes (value never exposed)'
                      : 'no key on the server'}
                  </dd>
                </div>
                <div>
                  <dt>ZDR-only attestation</dt>
                  <dd>
                    {view.validation.privacyZdrOnly
                      ? `attested ${view.validation.privacyAttestedAt ?? ''}`
                      : 'missing'}
                  </dd>
                </div>
                <div>
                  <dt>Price snapshot expiry</dt>
                  <dd>{view.validation.expiresAt ?? 'not validated'}</dd>
                </div>
              </dl>
            )}
          </section>

          <section className="nexus-panel" aria-labelledby="routing-heading">
            <div className="nexus-panel__header">
              <h2 id="routing-heading">Configured versus used routes</h2>
              <span className="nexus-hint">Ledger rows are read-only</span>
            </div>
            <div className="nexus-table-wrap">
              <table className="nexus-table">
                <caption>Role routing and actual ledger usage</caption>
                <thead>
                  <tr>
                    <th scope="col">Role</th>
                    <th scope="col">Configured route</th>
                    <th scope="col">Actually used</th>
                  </tr>
                </thead>
                <tbody>
                  {view.roles.map((role) => (
                    <tr key={role.role} data-testid={`admin-role-${role.role}`}>
                      <th scope="row">{role.role}</th>
                      <td>
                        {role.configuredProvider}/{role.configuredModel} (prompt{' '}
                        {role.configuredPromptVersion})
                      </td>
                      <td>
                        {role.usedRoutes.length === 0 ? (
                          <span className="nexus-hint">no recorded calls</span>
                        ) : (
                          <ul>
                            {role.usedRoutes.map((row) => (
                              <li key={`${row.provider}/${row.model}/${row.mode}`}>
                                {row.mode} {row.provider}/{row.model}: {row.calls} calls,{' '}
                                {row.settledMicrousd} µUSD settled
                              </li>
                            ))}
                          </ul>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="nexus-panel" aria-labelledby="pins-heading">
            <div className="nexus-panel__header">
              <h2 id="pins-heading">Configuration pinned to runs</h2>
              <span className="nexus-hint">A later revision never rewrites these rows</span>
            </div>
            {view.revisionPins.length === 0 ? (
              <p className="nexus-hint" data-testid="admin-pins-empty">
                No workflow run has been scheduled in this sandbox.
              </p>
            ) : (
              <div className="nexus-table-wrap">
                <table className="nexus-table">
                  <thead>
                    <tr>
                      <th scope="col">Run</th>
                      <th scope="col">Definition</th>
                      <th scope="col">Status</th>
                      <th scope="col">Model revision</th>
                      <th scope="col">Config revision</th>
                      <th scope="col">Created</th>
                    </tr>
                  </thead>
                  <tbody>
                    {view.revisionPins.map((pin) => (
                      <tr key={pin.runId}>
                        <td className="nexus-code-block">{pin.runId}</td>
                        <td>{pin.definitionName}</td>
                        <td>{pin.status}</td>
                        <td>{pin.modelRevision}</td>
                        <td>{pin.configRevision}</td>
                        <td>{pin.createdAt}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="nexus-panel" aria-labelledby="revision-form-heading">
            <div className="nexus-panel__header">
              <h2 id="revision-form-heading">Select a preflighted model revision</h2>
              <span className="nexus-hint">Closed allowlist · immutable content</span>
            </div>
            <form
              className="nexus-form-grid"
              onSubmit={(event) => {
                event.preventDefault();
                void submit();
              }}
            >
              <TextField
                id="model-revision"
                label="Revision name"
                value={form.configRevision}
                onChange={(value) => setForm({ ...form, configRevision: value })}
                required
                maxLength={100}
                testId="admin-model-revision"
              />
              <SelectField
                id="model-mode"
                label="Mode"
                value={form.mode}
                onChange={(value) =>
                  setForm({ ...form, mode: value === 'replay' ? 'replay' : 'live' })
                }
                options={[
                  { value: 'live', label: 'Live (requires preflight)' },
                  { value: 'replay', label: 'Replay' },
                ]}
                testId="admin-model-mode"
              />
              <SelectField
                id="chat-model"
                label="Chat / structured model"
                value={form.chatModel}
                onChange={(value) => setForm({ ...form, chatModel: value })}
                options={chatOptions}
                required
                testId="admin-chat-model"
              />
              <SelectField
                id="verify-model"
                label="Reviewer model"
                value={form.verifyModel}
                onChange={(value) => setForm({ ...form, verifyModel: value })}
                options={verifyOptions}
                required
                testId="admin-verify-model"
              />
              <SelectField
                id="embed-model"
                label="Embedding model"
                value={form.embedModel}
                onChange={(value) => setForm({ ...form, embedModel: value })}
                options={embedOptions}
                required
                testId="admin-embed-model"
              />
              <SelectField
                id="fallback-model"
                label="Global fallback"
                value={form.fallbackModel ?? ''}
                onChange={(value) =>
                  setForm({ ...form, fallbackModel: value === '' ? null : value })
                }
                options={fallbackOptions}
                hint="A fallback must cover every routed role; the current embedding route usually leaves only None."
                testId="admin-fallback-model"
              />
              <div className="nexus-form-actions">
                <button
                  className="nexus-button nexus-button--primary"
                  type="submit"
                  disabled={submitting}
                  data-testid="admin-model-submit"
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
