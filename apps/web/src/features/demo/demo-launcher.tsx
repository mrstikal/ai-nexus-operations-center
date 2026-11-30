'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  DemoCatalogResponseSchema,
  DemoLaunchResponseSchema,
  type DemoCatalogResponse,
  type DemoCatalogScenario,
  type DemoLaunchStatus,
} from '@nexus/contracts';
import { Feedback, StatusBadge } from '@nexus/ui';
import { readProblem } from '../../lib/browser';
import { idempotencyKey, loadCsrfToken, parseCommandResponse, sendCommand } from '../../lib/commands';
import { formatUtcTimestamp } from '../cases/format';
import { CustomerRequestLauncher } from '../customer/request-intake';

function launchTone(
  status: DemoLaunchStatus | null,
): 'success' | 'review' | 'danger' | 'neutral' | 'info' {
  if (status === null) {
    return 'neutral';
  }
  if (status.runStatus === null) {
    return 'info';
  }
  switch (status.runStatus) {
    case 'completed':
      return 'success';
    case 'failed':
    case 'cancelled':
      return 'danger';
    case 'waiting_approval':
    case 'waiting_input':
    case 'waiting_dependency':
    case 'blocked':
    case 'budget_exhausted':
      return 'review';
    default:
      return 'info';
  }
}

function launchLabel(status: DemoLaunchStatus | null): string {
  if (status === null) {
    return 'Not launched';
  }
  if (status.runStatus === null) {
    return 'Launch queued; the worker has not started this case yet.';
  }
  return `Run ${status.runStatus.replaceAll('_', ' ')} · case ${status.caseStatus.replaceAll('_', ' ')}`;
}

export interface DemoLauncherProps {
  readonly canLaunch: boolean;
}

export function DemoLauncher({ canLaunch }: DemoLauncherProps) {
  const [catalog, setCatalog] = useState<DemoCatalogResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const keysRef = useRef(new Map<string, string>());

  const load = useCallback(async (signal: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch('/api/v1/demo/scenarios', {
        cache: 'no-store',
        credentials: 'same-origin',
        signal,
      });
      if (!response.ok) {
        const problem = await readProblem(response);
        setError(problem.message ?? 'The demo catalog could not be loaded.');
        setCatalog(null);
        return;
      }
      const parsed = DemoCatalogResponseSchema.safeParse(await response.json());
      if (!parsed.success) {
        setError('The demo catalog response was not valid.');
        setCatalog(null);
        return;
      }
      setCatalog(parsed.data);
    } catch (caught) {
      if (caught instanceof DOMException && caught.name === 'AbortError') {
        return;
      }
      setError('The demo catalog could not reach the server.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, reloadToken]);

  async function launch(scenario: DemoCatalogScenario): Promise<void> {
    if (pendingId !== null) {
      return;
    }
    setPendingId(scenario.id);
    setError(null);
    setNotice(null);
    try {
      const token = await loadCsrfToken();
      if (token.token === null) {
        setError(token.message ?? 'The security token could not be loaded.');
        return;
      }
      let key = keysRef.current.get(scenario.id);
      if (key === undefined) {
        key = idempotencyKey();
        keysRef.current.set(scenario.id, key);
      }
      const response = await sendCommand(
        `/api/v1/demo/scenarios/${scenario.id}/launch`,
        { method: 'POST', key, body: {} },
        token.token,
      );
      const outcome = await parseCommandResponse(response, (value) => {
        const parsed = DemoLaunchResponseSchema.safeParse(value);
        return parsed.success ? parsed.data : null;
      });
      if (!outcome.ok) {
        keysRef.current.delete(scenario.id);
        setError(
          outcome.problem.message ??
            'The scenario could not be launched. No existing run was overwritten.',
        );
        setReloadToken((value) => value + 1);
        return;
      }
      keysRef.current.delete(scenario.id);
      setNotice(
        outcome.data.deduplicated
          ? `This launch key already started case ${outcome.data.caseId}; the original result was reused.`
          : `Launch recorded for case ${outcome.data.caseId}. The shared workflow journal owns the run; open the case to follow its progress.`,
      );
      setReloadToken((value) => value + 1);
    } catch {
      setError('The launch request could not reach the server.');
    } finally {
      setPendingId(null);
    }
  }

  if (loading && catalog === null) {
    return (
      <Feedback variant="loading" title="Loading the replay catalog" testId="demo-loading">
        The launcher reads the checked-in scenario manifest and the latest launch state.
      </Feedback>
    );
  }

  if (error !== null && catalog === null) {
    return (
      <Feedback variant="error" title="The demo catalog is unavailable" testId="demo-error">
        {error}
      </Feedback>
    );
  }

  const data = catalog;
  if (data === null) {
    return null;
  }

  return (
    <section className="nexus-stack" data-testid="demo-launcher" aria-labelledby="demo-heading">
      <div className="nexus-page-heading">
        <p className="nexus-eyebrow">Replay launcher</p>
        <h1 id="demo-heading">Launch a replay scenario</h1>
        <p className="nexus-lede">
          Start a supply, reconciliation or customer request without a CLI or API key. A launch
          creates a new case through the ordinary intake and document services; A and B attach their
          checked-in source document, while C creates a case whose exact claim is operator intake.
          Replay is the only enabled mode and its inference cost is zero.
        </p>
      </div>

      <div className="nexus-toolbar" role="status" aria-live="polite">
        <StatusBadge tone="info">Replay only</StatusBadge>
        <span className="nexus-hint" data-testid="demo-business-date">
          Simulated business date: {formatUtcTimestamp(data.businessDate)}
        </span>
        {!canLaunch ? (
          <StatusBadge tone="neutral">Launch requires the operator role</StatusBadge>
        ) : null}
      </div>

      {notice !== null ? (
        <Feedback variant="notice" title="Launch status" testId="demo-notice">
          {notice}
        </Feedback>
      ) : null}
      {error !== null ? (
        <Feedback variant="error" title="Launch was not accepted" testId="demo-error">
          {error}
        </Feedback>
      ) : null}

      <div className="nexus-card-grid">
        {data.scenarios.map((scenario) => (
          <article
            className="nexus-card"
            data-testid={`demo-scenario-${scenario.id}`}
            key={scenario.id}
            aria-labelledby={`demo-${scenario.id}-title`}
          >
            <div className="nexus-card__header">
              <h2 id={`demo-${scenario.id}-title`}>{scenario.title}</h2>
              <StatusBadge tone={launchTone(scenario.latestLaunch)}>
                {scenario.latestLaunch === null ? 'Fresh scenario' : 'Launched'}
              </StatusBadge>
            </div>
            <p>{scenario.description}</p>
            <dl className="nexus-detail-list">
              <div>
                <dt>Expected situation</dt>
                <dd data-testid="demo-expected">{scenario.expectedSituation}</dd>
              </div>
              <div>
                <dt>AI and deterministic capabilities</dt>
                <dd>
                  <ul>
                    {scenario.capabilities.map((capability) => (
                      <li key={capability}>{capability}</li>
                    ))}
                  </ul>
                </dd>
              </div>
              <div>
                <dt>Input document</dt>
                <dd>
                  {scenario.document.filename} · {scenario.document.mediaType}
                </dd>
              </div>
              <div>
                <dt>Fixture target</dt>
                <dd>
                  {scenario.supplierName} · {scenario.purchaseOrderReference}
                </dd>
              </div>
              <div>
                <dt>Cost</dt>
                <dd data-testid="demo-cost">{scenario.cost.label}</dd>
              </div>
              <div>
                <dt>Latest launch</dt>
                <dd data-testid="demo-launch-status">
                  {launchLabel(scenario.latestLaunch)}
                  {scenario.latestLaunch === null ? null : (
                    <>
                      {' '}
                      <Link href={`/cases/${scenario.latestLaunch.caseId}`}>
                        Open case {scenario.latestLaunch.caseId}
                      </Link>
                    </>
                  )}
                </dd>
              </div>
            </dl>
            {scenario.unavailableReason !== null ? (
              <Feedback variant="read-only" title="Fixture unavailable">
                {scenario.unavailableReason}
              </Feedback>
            ) : (
              <div className="nexus-form-actions">
                <button
                  className="nexus-button nexus-button--primary"
                  data-testid={`demo-launch-${scenario.id}`}
                  disabled={!canLaunch || pendingId !== null || !scenario.launchable}
                  onClick={() => void launch(scenario)}
                  type="button"
                >
                  {pendingId === scenario.id ? 'Launching…' : 'Launch replay'}
                </button>
                <span className="nexus-hint">
                  A successful launcher never resets mutable fixture records. Relaunching the same
                  scenario conflicts until the F56 reset flow retires this sandbox.
                </span>
              </div>
            )}
          </article>
        ))}
      </div>

      <CustomerRequestLauncher canLaunch={canLaunch} />

      <div className="nexus-panel" data-testid="demo-security">
        <div className="nexus-panel__header">
          <h2>Expected safety rejections</h2>
          <StatusBadge tone="neutral">Not launchable</StatusBadge>
        </div>
        <p className="nexus-hint">
          The manifest binds the remaining safety fixtures to their existing server-side rejection
          paths. The launcher never sends them to a workflow or simulator command.
        </p>
        <ul>
          {data.securityVariants.map((variant) => (
            <li key={variant.id}>
              <strong>{variant.title}</strong> (<code>{variant.id}</code>) — expected outcome:{' '}
              {variant.expectedOutcome}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
