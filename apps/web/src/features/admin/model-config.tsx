'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import {
  MODEL_ROLES,
  ModelCatalogSnapshotSchema,
  type AdminModelRevisionSummary,
  type AdminModelsView,
  type ModelCatalogSnapshot,
  type ModelLifecycleAction,
  type ModelRevisionRequest,
  type ModelRole,
  type ModelRoleRouteSelection,
} from '@nexus/contracts';
import {
  Feedback,
  SelectField,
  StatusBadge,
  TextField,
} from '@nexus/ui';
import {
  AdminRequestError,
  attestModelRevision,
  createModelRevision,
  fetchAdminModels,
  importModelCatalog,
  lifecycleModelRevision,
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
  roleRoutes: {},
};

function emptyRoleRoutes(): Record<ModelRole, ModelRoleRouteSelection> {
  return Object.fromEntries(
    MODEL_ROLES.map((role) => [role, { model: '', upstreamProvider: null }]),
  ) as Record<ModelRole, ModelRoleRouteSelection>;
}

const DEFAULT_ATTESTATION_SOURCE =
  'Administrator confirmed the OpenRouter account and guardrails enforce zero data retention for this route.';

interface RouteCheck {
  readonly role: string;
  readonly kind: string;
  readonly model: string;
  readonly provider: string;
  readonly upstreamProvider: string;
  readonly status: string;
  readonly code: string | null;
  readonly message: string | null;
  readonly contextTokens: number | null;
  readonly embeddingDimensions: number | null;
}

function routeChecksOf(revision: AdminModelRevisionSummary): RouteCheck[] {
  if (!Array.isArray(revision.routeChecks)) {
    return [];
  }
  return revision.routeChecks.flatMap((entry) => {
    if (typeof entry !== 'object' || entry === null) {
      return [];
    }
    const record = entry as Record<string, unknown>;
    return [
      {
        role: typeof record['role'] === 'string' ? record['role'] : 'unknown',
        kind: typeof record['kind'] === 'string' ? record['kind'] : 'primary',
        model: typeof record['model'] === 'string' ? record['model'] : '',
        provider: typeof record['provider'] === 'string' ? record['provider'] : '',
        upstreamProvider:
          typeof record['upstreamProvider'] === 'string'
            ? record['upstreamProvider']
            : '',
        status: typeof record['status'] === 'string' ? record['status'] : 'unknown',
        code: typeof record['code'] === 'string' ? record['code'] : null,
        message: typeof record['message'] === 'string' ? record['message'] : null,
        contextTokens:
          typeof record['contextTokens'] === 'number' ? record['contextTokens'] : null,
        embeddingDimensions:
          typeof record['embeddingDimensions'] === 'number'
            ? record['embeddingDimensions']
            : null,
      },
    ];
  });
}

export function AdminModelConfiguration() {
  const [view, setView] = useState<AdminModelsView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [form, setForm] = useState<ModelRevisionRequest>(EMPTY_FORM);
  const formRef = useRef<ModelRevisionRequest>(EMPTY_FORM);
  const [submitting, setSubmitting] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [attestationSource, setAttestationSource] = useState(DEFAULT_ATTESTATION_SOURCE);
  const [zdrConfirmed, setZdrConfirmed] = useState(false);
  const [catalogJson, setCatalogJson] = useState('');
  const [catalogReviewed, setCatalogReviewed] = useState(false);
  const [catalogBusy, setCatalogBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await fetchAdminModels();
      setView(next);
      const current = formRef.current;
      const providers = next.catalog.providerConstraints;
      const defaultProvider = providers[0] ?? null;
      const currentRoutes = current.roleRoutes ?? {};
      const routes = emptyRoleRoutes();
      const resets: string[] = [];
      for (const role of MODEL_ROLES) {
        const selected = currentRoutes[role];
        const modelValid =
          selected !== undefined &&
          next.availableModels.some(
            (entry) =>
              entry.modelId === selected.model && entry.roles.includes(role),
          );
        const model = modelValid
          ? selected.model
          : (next.availableModels.find((entry) =>
              entry.roles.includes(role),
            )?.modelId ?? '');
        if (!modelValid && selected !== undefined && selected.model !== '') {
          resets.push(`${role} model "${selected.model}"`);
        }
        const providerValid =
          selected !== undefined &&
          typeof selected.upstreamProvider === 'string' &&
          providers.includes(selected.upstreamProvider);
        const upstreamProvider =
          providers.length === 1
            ? providers[0]!
            : providerValid
              ? selected.upstreamProvider!
              : defaultProvider;
        if (
          !providerValid &&
          selected !== undefined &&
          typeof selected.upstreamProvider === 'string' &&
          selected.upstreamProvider !== ''
        ) {
          resets.push(`${role} provider "${selected.upstreamProvider}"`);
        }
        routes[role] = { model, upstreamProvider };
      }
      const fallbackCandidates = new Set(
        next.availableModels
          .filter((model) => model.roles.length === MODEL_ROLES.length)
          .map((model) => model.modelId),
      );
      const fallbackModel =
        current.fallbackModel !== null &&
        fallbackCandidates.has(current.fallbackModel)
          ? current.fallbackModel
          : null;
      if (current.fallbackModel !== null && fallbackModel === null) {
        resets.push(`fallback model "${current.fallbackModel}"`);
      }
      const fallbackProviderValid =
        typeof current.fallbackProvider === 'string' &&
        providers.includes(current.fallbackProvider);
      if (
        fallbackModel !== null &&
        !fallbackProviderValid &&
        typeof current.fallbackProvider === 'string' &&
        current.fallbackProvider !== ''
      ) {
        resets.push(`fallback provider "${current.fallbackProvider}"`);
      }
      const fallbackProvider =
        fallbackModel !== null && fallbackProviderValid
          ? current.fallbackProvider!
          : providers.length === 1
            ? providers[0]!
            : defaultProvider;
      setForm({
        ...current,
        chatModel: routes.classify.model,
        verifyModel: routes.verify.model,
        embedModel: routes.embed.model,
        fallbackModel,
        fallbackProvider,
        roleRoutes: routes,
      });
      if (resets.length > 0) {
        setNotice(
          `The refreshed catalog no longer supports: ${resets.join(', ')}. Those selections were reset.`,
        );
      }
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
    formRef.current = form;
  }, [form]);

  useEffect(() => {
    void load();
  }, [load]);

  const roleRoutes = useMemo(
    () => ({ ...emptyRoleRoutes(), ...(form.roleRoutes ?? {}) }),
    [form.roleRoutes],
  );
  const catalogProviders = view?.catalog.providerConstraints ?? [];
  const roleOptions = useCallback(
    (role: ModelRole) =>
      (view?.availableModels ?? [])
        .filter((model) => model.roles.includes(role))
        .map((model) => ({
          value: model.modelId,
          label: `${model.modelId} · ${model.contextTokens} ctx · in ${model.inputMicrousdPerToken} / out ${model.outputMicrousdPerToken} µUSD·token`,
        })),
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

  function updateRole(role: ModelRole, model: string): void {
    const nextRoutes = {
      ...roleRoutes,
      [role]: { ...roleRoutes[role], model },
    };
    setForm({
      ...form,
      chatModel:
        role === 'classify' || role === 'extract' || role === 'analyse' || role === 'vision' || role === 'write'
          ? model
          : nextRoutes.classify.model,
      verifyModel: role === 'verify' ? model : nextRoutes.verify.model,
      embedModel: role === 'embed' ? model : nextRoutes.embed.model,
      roleRoutes: nextRoutes,
    });
  }

  function updateRoleProvider(role: ModelRole, upstreamProvider: string): void {
    setForm({
      ...form,
      roleRoutes: {
        ...roleRoutes,
        [role]: { ...roleRoutes[role], upstreamProvider: upstreamProvider || null },
      },
    });
  }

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

  async function submitCatalog(): Promise<void> {
    setCatalogBusy(true);
    setError(null);
    setNotice(null);
    try {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(catalogJson);
      } catch {
        throw new AdminRequestError('The catalog JSON could not be parsed.');
      }
      const parsed = ModelCatalogSnapshotSchema.safeParse(parsedJson);
      if (!parsed.success) {
        throw new AdminRequestError(
          `The catalog snapshot is not valid: ${parsed.error.issues
            .slice(0, 3)
            .map((issue) => issue.message)
            .join('; ')}`,
        );
      }
      const snapshot: ModelCatalogSnapshot = parsed.data;
      const response = await importModelCatalog(snapshot);
      setNotice(
        `Catalog ${response.catalog.revision} stored from ${response.catalog.source} ` +
          `with content hash ${response.catalog.contentHash.slice(0, 12)}. ` +
          'No inference request was made; candidate revisions and active runs keep their pins.',
      );
      setCatalogReviewed(false);
      await load();
    } catch (caught) {
      setError(
        caught instanceof AdminRequestError
          ? caught.message
          : 'The catalog snapshot was rejected.',
      );
    } finally {
      setCatalogBusy(false);
    }
  }

  async function runLifecycle(
    revision: AdminModelRevisionSummary,
    action: ModelLifecycleAction,
  ): Promise<void> {
    setBusyId(revision.id);
    setError(null);
    setNotice(null);
    try {
      const response =
        action === 'attest'
          ? await attestModelRevision({
              id: revision.id,
              expectedVersion: revision.version,
              expectedConfigHash: revision.configHash,
              source: attestationSource,
            })
          : await lifecycleModelRevision({
              id: revision.id,
              action,
              expectedVersion: revision.version,
              expectedConfigHash: revision.configHash,
            });
      setNotice(
        `${action} on ${response.validation.configRevision}: ` +
          `${response.validation.status} (row version ${response.validation.version}` +
          `${response.operation.idempotent ? ', idempotent replay' : ''}).`,
      );
      await load();
    } catch (caught) {
      setError(
        caught instanceof AdminRequestError
          ? caught.message
          : `The ${action} command was rejected.`,
      );
    } finally {
      setBusyId(null);
    }
  }

  function actions(revision: AdminModelRevisionSummary) {
    const busy = busyId === revision.id;
    return (
      <div className="nexus-form-actions">
        {['candidate', 'ready', 'rejected'].includes(revision.status) ? (
          <button
            className="nexus-button nexus-button--quiet"
            type="button"
            disabled={busy || !zdrConfirmed || attestationSource.trim() === ''}
            onClick={() => void runLifecycle(revision, 'attest')}
            data-testid={`admin-model-attest-${revision.configRevision}`}
          >
            Attest privacy
          </button>
        ) : null}
        {revision.status === 'ready' ? (
          <button
            className="nexus-button nexus-button--primary"
            type="button"
            disabled={busy}
            onClick={() => void runLifecycle(revision, 'activate')}
            data-testid={`admin-model-activate-${revision.configRevision}`}
          >
            Activate
          </button>
        ) : null}
        {revision.status === 'ready' || revision.status === 'rejected' ? (
          <button
            className="nexus-button nexus-button--quiet"
            type="button"
            disabled={busy}
            onClick={() => void runLifecycle(revision, 'retry')}
            data-testid={`admin-model-retry-${revision.configRevision}`}
          >
            Retry preflight
          </button>
        ) : null}
        {revision.status === 'active' ? (
          <button
            className="nexus-button nexus-button--quiet"
            type="button"
            disabled={busy}
            onClick={() => void runLifecycle(revision, 'retire')}
            data-testid={`admin-model-retire-${revision.configRevision}`}
          >
            Retire
          </button>
        ) : null}
      </div>
    );
  }

  return (
    <div className="nexus-stack" data-testid="admin-models">
      <div className="nexus-page-heading">
        <div>
          <p className="nexus-eyebrow">Administration</p>
          <h1>Model configuration</h1>
          <p className="nexus-lede">
            Inspect preflight attempts and the routes actually used by the ledger. A model revision
            is immutable and applies to new runs only. API keys, provider URLs and prompts are not
            editable here.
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
        <Feedback variant="notice" title="Model configuration notice" testId="admin-models-notice">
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
          Reading the latest validation, attempts and ledger usage.
        </Feedback>
      ) : view === null ? (
        <Feedback variant="error" title="No model configuration" testId="admin-models-empty">
          No configuration administration view is available.
        </Feedback>
      ) : (
        <>
          <CapabilityStatus status={view.liveStatus} />

          <section className="nexus-panel" aria-labelledby="catalog-heading" data-testid="admin-catalog-panel">
            <div className="nexus-panel__header">
              <h2 id="catalog-heading">Catalog snapshot</h2>
              <StatusBadge tone={view.catalog.stale ? 'danger' : 'success'}>
                {view.catalog.stale ? 'stale' : 'current'}
              </StatusBadge>
            </div>
            <dl className="nexus-detail-list" data-testid="admin-catalog">
              <div>
                <dt>Revision</dt>
                <dd>{view.catalog.revision}</dd>
              </div>
              <div>
                <dt>Source</dt>
                <dd>
                  {view.catalog.source}
                  {view.catalog.importedBy === null
                    ? ''
                    : ` · ${view.catalog.importedBy} at ${view.catalog.importedAt}`}
                </dd>
              </div>
              <div>
                <dt>Content hash</dt>
                <dd className="nexus-code-block">{view.catalog.contentHash}</dd>
              </div>
              <div>
                <dt>Checked / expires</dt>
                <dd>
                  {view.catalog.checkedAt} → {view.catalog.expiresAt}
                </dd>
              </div>
              <div>
                <dt>Reviewed upstream providers</dt>
                <dd>{view.catalog.providerConstraints.join(', ')}</dd>
              </div>
            </dl>
            <details className="nexus-details">
              <summary>Import a reviewed pricing snapshot</summary>
              <p className="nexus-hint">
                Free metadata setup only: no key, URL or inference request. Models are limited
                to 20 entries, prices are USD per million tokens, and the embedding route must
                stay at 1536 dimensions.
              </p>
              <label className="nexus-field">
                <span>Reviewed snapshot JSON</span>
                <textarea
                  className="nexus-textarea nexus-code-block"
                  rows={8}
                  value={catalogJson}
                  onChange={(event) => setCatalogJson(event.target.value)}
                  data-testid="admin-catalog-json"
                />
              </label>
              <label className="nexus-checkbox">
                <input
                  type="checkbox"
                  checked={catalogReviewed}
                  onChange={(event) => setCatalogReviewed(event.target.checked)}
                  data-testid="admin-catalog-reviewed"
                />
                I reviewed the provider, price, context and capability metadata in this snapshot
              </label>
              <div className="nexus-form-actions">
                <button
                  className="nexus-button nexus-button--primary"
                  type="button"
                  disabled={catalogBusy || !catalogReviewed || catalogJson.trim() === ''}
                  onClick={() => void submitCatalog()}
                  data-testid="admin-catalog-import"
                >
                  {catalogBusy ? 'Importing…' : 'Import catalog snapshot'}
                </button>
              </div>
            </details>
          </section>

          <section className="nexus-panel" aria-labelledby="operations-heading">
            <div className="nexus-panel__header">
              <h2 id="operations-heading">Operation readiness</h2>
              <span className="nexus-hint">One disabled optional capability never hides the others</span>
            </div>
            <div className="nexus-table-wrap">
              <table className="nexus-table" data-testid="admin-operation-readiness">
                <thead>
                  <tr>
                    <th scope="col">Operation</th>
                    <th scope="col">Ready</th>
                    <th scope="col">Blockers</th>
                  </tr>
                </thead>
                <tbody>
                  {view.operations.map((operation) => (
                    <tr key={operation.operation} data-testid={`admin-operation-${operation.operation}`}>
                      <th scope="row">{operation.operation}</th>
                      <td>
                        <StatusBadge tone={operation.ready ? 'success' : 'neutral'}>
                          {operation.ready ? 'ready' : 'blocked'}
                        </StatusBadge>
                      </td>
                      <td>
                        {operation.blockers.length === 0
                          ? 'none'
                          : operation.blockers
                              .map((blocker) => `${blocker.code}: ${blocker.message}`)
                              .join(' · ')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="nexus-panel" aria-labelledby="worker-signal-heading">
            <div className="nexus-panel__header">
              <h2 id="worker-signal-heading">Worker-observed availability</h2>
              <StatusBadge tone={view.workerSignal?.workerAvailable ? 'success' : 'neutral'}>
                {view.workerSignal?.workerAvailable ? 'Worker observed' : 'No signal'}
              </StatusBadge>
            </div>
            {view.workerSignal === null ? (
              <p className="nexus-hint" data-testid="admin-worker-signal-none">
                No worker preflight loop has published a non-secret availability signal yet.
              </p>
            ) : (
              <dl className="nexus-detail-list" data-testid="admin-worker-signal">
                <div>
                  <dt>Last observed</dt>
                  <dd>{view.workerSignal.observedAt}</dd>
                </div>
                <div>
                  <dt>Key configured (worker-observed)</dt>
                  <dd>{view.workerSignal.keyConfigured ? 'yes (value never exposed)' : 'no'}</dd>
                </div>
                <div>
                  <dt>Live ready</dt>
                  <dd>{view.workerSignal.liveReady ? 'yes' : 'no'}</dd>
                </div>
                <div>
                  <dt>Configuration identity</dt>
                  <dd>
                    {view.workerSignal.configRevision ?? 'none'} /{' '}
                    {view.workerSignal.configHash?.slice(0, 12) ?? 'none'}
                  </dd>
                </div>
              </dl>
            )}
          </section>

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
                      ? `attested ${view.validation.privacyAttestedAt ?? ''} for ${
                          view.validation.privacyAttestedConfigHash?.slice(0, 12) ?? 'unknown'
                        }`
                      : 'missing'}
                  </dd>
                </div>
                <div>
                  <dt>Price snapshot expiry</dt>
                  <dd>{view.validation.expiresAt ?? 'not validated'}</dd>
                </div>
                <div>
                  <dt>Catalog identity</dt>
                  <dd>
                    {view.validation.catalogRevision ?? 'none'} /{' '}
                    {view.validation.catalogHash?.slice(0, 12) ?? 'none'}
                    {view.validation.catalogCheckedAt === null
                      ? ''
                      : ` · checked ${view.validation.catalogCheckedAt.slice(0, 10)}`}
                  </dd>
                </div>
              </dl>
            )}
          </section>

          <section className="nexus-panel" aria-labelledby="revisions-heading">
            <div className="nexus-panel__header">
              <h2 id="revisions-heading">Configured revisions</h2>
              <span className="nexus-hint">Candidate and active identities stay separate</span>
            </div>
            <div className="nexus-form-grid">
              <TextField
                id="attestation-source"
                label="Attestation source"
                value={attestationSource}
                onChange={setAttestationSource}
                hint="Recorded with the admin identity and timestamp; the key value is never read by the API."
                maxLength={500}
                testId="admin-model-attest-source"
              />
              <label className="nexus-checkbox">
                <input
                  type="checkbox"
                  checked={zdrConfirmed}
                  onChange={(event) => setZdrConfirmed(event.target.checked)}
                  data-testid="admin-model-zdr"
                />
                I confirm the OpenRouter account/routes enforce ZDR-only handling
              </label>
            </div>
            {view.revisions.length === 0 ? (
              <p className="nexus-hint" data-testid="admin-revisions-empty">
                No model revision candidates have been stored.
              </p>
            ) : (
              <div className="nexus-table-wrap">
                <table className="nexus-table">
                  <caption>Immutable revisions and their lifecycle actions</caption>
                  <thead>
                    <tr>
                      <th scope="col">Revision</th>
                      <th scope="col">Mode</th>
                      <th scope="col">Status</th>
                      <th scope="col">Version</th>
                      <th scope="col">Preflight</th>
                      <th scope="col">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {view.revisions.map((revision) => (
                      <tr
                        key={revision.id}
                        data-testid={`admin-model-row-${revision.configRevision}`}
                      >
                        <th scope="row">{revision.configRevision}</th>
                        <td>{revision.mode}</td>
                        <td>
                          <StatusBadge tone={statusTone(revision.status)}>
                            {revision.status}
                          </StatusBadge>
                        </td>
                        <td>{revision.version}</td>
                        <td>
                          {revision.validatedAt === null
                            ? 'not validated'
                            : `validated ${revision.validatedAt}`}
                          {revision.privacyZdrOnly ? ' · attested' : ''}
                        </td>
                        <td>{actions(revision)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="nexus-panel" aria-labelledby="route-checks-heading">
            <div className="nexus-panel__header">
              <h2 id="route-checks-heading">Preflight route checks</h2>
              <span className="nexus-hint">One row per role from the last attempt</span>
            </div>
            {view.revisions.every((revision) => routeChecksOf(revision).length === 0) ? (
              <p className="nexus-hint" data-testid="admin-route-checks-empty">
                No route check has been recorded yet.
              </p>
            ) : (
              <div className="nexus-table-wrap">
                <table className="nexus-table" data-testid="admin-route-checks">
                  <thead>
                    <tr>
                      <th scope="col">Revision</th>
                      <th scope="col">Kind</th>
                      <th scope="col">Role</th>
                      <th scope="col">Route</th>
                      <th scope="col">Context / dims</th>
                      <th scope="col">Status</th>
                      <th scope="col">Code</th>
                      <th scope="col">Message</th>
                    </tr>
                  </thead>
                  <tbody>
                    {view.revisions.flatMap((revision) =>
                      routeChecksOf(revision).map((check) => (
                        <tr
                          key={`${revision.id}-${check.kind}-${check.role}-${check.status}-${check.model}`}
                          data-testid={`admin-route-check-${revision.configRevision}`}
                        >
                          <td>{revision.configRevision}</td>
                          <td>{check.kind}</td>
                          <td>{check.role}</td>
                          <td>
                            {check.provider === '' ? 'none' : check.provider}
                            {check.upstreamProvider === '' ? '' : ` → ${check.upstreamProvider}`}/
                            {check.model === '' ? 'none' : check.model}
                          </td>
                          <td>
                            {check.contextTokens ?? 'n/a'}
                            {check.embeddingDimensions === null
                              ? ''
                              : ` / ${check.embeddingDimensions}d`}
                          </td>
                          <td>
                            <StatusBadge tone={statusTone(check.status)}>
                              {check.status}
                            </StatusBadge>
                          </td>
                          <td>{check.code ?? 'none'}</td>
                          <td>{check.message ?? 'none'}</td>
                        </tr>
                      )),
                    )}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="nexus-panel" aria-labelledby="attempts-heading">
            <div className="nexus-panel__header">
              <h2 id="attempts-heading">Validation attempt history</h2>
              <span className="nexus-hint">Transient failures stay inspectable</span>
            </div>
            {view.validationAttempts.length === 0 ? (
              <p className="nexus-hint" data-testid="admin-attempts-empty">
                No worker preflight attempt has run yet.
              </p>
            ) : (
              <div className="nexus-table-wrap">
                <table className="nexus-table" data-testid="admin-attempts">
                  <thead>
                    <tr>
                      <th scope="col">Revision</th>
                      <th scope="col">Attempt</th>
                      <th scope="col">Outcome</th>
                      <th scope="col">Started</th>
                      <th scope="col">Finished</th>
                      <th scope="col">Error</th>
                    </tr>
                  </thead>
                  <tbody>
                    {view.validationAttempts.map((attempt) => (
                      <tr key={attempt.id}>
                        <td>{attempt.configRevision}</td>
                        <td>{attempt.attempt}</td>
                        <td>
                          <StatusBadge tone={statusTone(attempt.outcome)}>
                            {attempt.outcome}
                          </StatusBadge>
                        </td>
                        <td>{attempt.startedAt}</td>
                        <td>{attempt.finishedAt ?? 'open'}</td>
                        <td>
                          {attempt.errorCode === null
                            ? 'none'
                            : `${attempt.errorCode}: ${attempt.errorMessage ?? ''}`}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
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
                        {role.configuredProvider}
                        {role.configuredUpstreamProvider === null
                          ? ''
                          : ` → ${role.configuredUpstreamProvider}`}
                        /{role.configuredModel} (prompt {role.configuredPromptVersion})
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
              {MODEL_ROLES.map((role) => (
                <div key={role} className="nexus-form-grid">
                  <SelectField
                    id={`role-model-${role}`}
                    label={`${role} model`}
                    value={roleRoutes[role].model}
                    onChange={(value) => updateRole(role, value)}
                    options={roleOptions(role)}
                    required
                    testId={
                      role === 'classify'
                        ? 'admin-chat-model'
                        : role === 'verify'
                          ? 'admin-verify-model'
                          : role === 'embed'
                            ? 'admin-embed-model'
                            : `admin-role-model-${role}`
                    }
                  />
                  {catalogProviders.length > 1 ? (
                    <SelectField
                      id={`role-provider-${role}`}
                      label={`${role} upstream provider`}
                      value={roleRoutes[role].upstreamProvider ?? catalogProviders[0] ?? ''}
                      onChange={(value) => updateRoleProvider(role, value)}
                      options={catalogProviders.map((provider) => ({
                        value: provider,
                        label: provider,
                      }))}
                      testId={`admin-role-provider-${role}`}
                    />
                  ) : null}
                </div>
              ))}
              <SelectField
                id="fallback-model"
                label="Global fallback"
                value={form.fallbackModel ?? ''}
                onChange={(value) =>
                  setForm({ ...form, fallbackModel: value === '' ? null : value })
                }
                options={fallbackOptions}
                hint="A fallback must cover every routed role; the current embedding route usually leaves only None. Each route keeps its explicit, reviewed upstream provider."
                testId="admin-fallback-model"
              />
              {catalogProviders.length > 1 && form.fallbackModel !== null ? (
                <SelectField
                  id="fallback-provider"
                  label="Fallback upstream provider"
                  value={form.fallbackProvider ?? catalogProviders[0] ?? ''}
                  onChange={(value) =>
                    setForm({ ...form, fallbackProvider: value === '' ? null : value })
                  }
                  options={catalogProviders.map((provider) => ({
                    value: provider,
                    label: provider,
                  }))}
                  testId="admin-fallback-provider"
                />
              ) : null}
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
