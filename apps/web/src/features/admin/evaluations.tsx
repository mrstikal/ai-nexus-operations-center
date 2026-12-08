'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type {
  EvaluationDatasetsView,
  EvaluationDetailView,
  EvaluationMetricFailure,
} from '@nexus/contracts';
import { Feedback, StatusBadge } from '@nexus/ui';
import {
  AdminRequestError,
  fetchEvaluationDetail,
  fetchEvaluations,
  startOfflineEvaluation,
} from './api';

function formatPercent(value: number | null): string {
  return value === null ? 'N/A' : `${(value * 100).toFixed(1)}%`;
}

function tagSummary(tags: Record<string, number>): string {
  const entries = Object.entries(tags);
  return entries.length === 0
    ? 'no risk tags'
    : entries.map(([tag, count]) => `${tag}: ${count}`).join(', ');
}

function failureList(failures: readonly EvaluationMetricFailure[]) {
  if (failures.length === 0) {
    return <p className="nexus-hint">No failures.</p>;
  }
  return (
    <ul className="nexus-stack nexus-stack--tight">
      {failures.map((failure) => (
        <li key={`${failure.caseId}-${failure.code}`} data-testid={`evaluation-failure-${failure.caseId}`}>
          <code>{failure.code}</code> <strong>{failure.caseId}</strong>: {failure.detail}
        </li>
      ))}
    </ul>
  );
}

export function AdminEvaluations() {
  const router = useRouter();
  const [view, setView] = useState<EvaluationDatasetsView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [starting, setStarting] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setView(await fetchEvaluations());
    } catch (caught) {
      setError(
        caught instanceof AdminRequestError
          ? caught.message
          : 'The evaluation catalog could not be loaded.',
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function start(datasetVersion: string): Promise<void> {
    setStarting(datasetVersion);
    setError(null);
    setNotice(null);
    try {
      const started = await startOfflineEvaluation(datasetVersion);
      setNotice(`Offline ${datasetVersion} run completed with exit code ${started.run.exitCode}.`);
      await load();
      router.push(`/admin/evaluations/${started.run.id}`);
    } catch (caught) {
      setError(
        caught instanceof AdminRequestError
          ? caught.message
          : 'The offline evaluation run was rejected.',
      );
    } finally {
      setStarting(null);
    }
  }

  return (
    <div className="nexus-stack" data-testid="admin-evaluations">
      <div className="nexus-page-heading">
        <div>
          <p className="nexus-eyebrow">Administration</p>
          <h1>Evaluation</h1>
          <p className="nexus-lede">
            Versioned offline datasets and persisted runs. Offline runs use deterministic replay
            only; they validate the harness and scenario rules, not live-model quality.
          </p>
        </div>
        <StatusBadge tone="info">Admin only</StatusBadge>
      </div>
      <nav className="nexus-inline-status" aria-label="Administration sections">
        <Link className="nexus-button nexus-button--quiet" href="/admin/models">Models</Link>
        <Link className="nexus-button nexus-button--quiet" href="/admin/usage">Usage and cost</Link>
        <Link className="nexus-button nexus-button--quiet" href="/admin/workflows">Workflow limits</Link>
        <Link className="nexus-button nexus-button--quiet" href="/admin/failures">Failures</Link>
        <Link className="nexus-button nexus-button--quiet" href="/admin/evaluations">Evaluations</Link>
      </nav>

      {notice !== null ? (
        <Feedback variant="notice" title="Evaluation run completed" testId="evaluation-notice">
          {notice}
        </Feedback>
      ) : null}
      {error !== null ? (
        <Feedback variant="error" title="Evaluation action rejected" testId="evaluation-error">
          {error}
        </Feedback>
      ) : null}

      {loading ? (
        <Feedback variant="loading" title="Loading evaluations" testId="evaluation-loading">
          Reading datasets and persisted runs for the active sandbox.
        </Feedback>
      ) : view === null ? (
        <Feedback variant="error" title="No evaluation catalog">No evaluation catalog is available.</Feedback>
      ) : (
        <>
          <section className="nexus-panel" aria-labelledby="evaluation-datasets-heading">
            <div className="nexus-panel__header">
              <h2 id="evaluation-datasets-heading">Offline datasets</h2>
            </div>
            <div className="nexus-table-wrap">
              <table className="nexus-table">
                <caption>Available offline evaluation datasets</caption>
                <thead>
                  <tr>
                    <th scope="col">Dataset</th>
                    <th scope="col">Cases</th>
                    <th scope="col">Splits</th>
                    <th scope="col">Risk tags</th>
                    <th scope="col">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {view.datasets.map((dataset) => (
                    <tr key={dataset.version}>
                      <th scope="row">{dataset.version}</th>
                      <td>{dataset.cases}</td>
                      <td>
                        {Object.entries(dataset.splits)
                          .map(([name, count]) => `${name}: ${count}`)
                          .join(', ')}
                      </td>
                      <td>{tagSummary(dataset.tags)}</td>
                      <td>
                        <button
                          className="nexus-button nexus-button--quiet"
                          type="button"
                          disabled={starting !== null}
                          onClick={() => { void start(dataset.version); }}
                          data-testid={`evaluation-start-${dataset.version}`}
                        >
                          {starting === dataset.version ? 'Running…' : 'Start offline run'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="nexus-panel" aria-labelledby="evaluation-runs-heading">
            <div className="nexus-panel__header">
              <h2 id="evaluation-runs-heading">Persisted runs</h2>
            </div>
            {view.runs.length === 0 ? (
              <Feedback variant="empty" title="No runs" testId="evaluation-runs-empty">
                No evaluation run has been recorded in this sandbox.
              </Feedback>
            ) : (
              <div className="nexus-table-wrap">
                <table className="nexus-table">
                  <caption>Recorded evaluation runs</caption>
                  <thead>
                    <tr>
                      <th scope="col">Run</th>
                      <th scope="col">Dataset</th>
                      <th scope="col">Mode</th>
                      <th scope="col">Status</th>
                      <th scope="col">Exit</th>
                      <th scope="col">Cases</th>
                      <th scope="col">Created</th>
                    </tr>
                  </thead>
                  <tbody>
                    {view.runs.map((run) => (
                      <tr key={run.id} data-testid={`evaluation-run-${run.id}`}>
                        <th scope="row">
                          <Link href={`/admin/evaluations/${run.id}`}>{run.id.slice(0, 8)}</Link>
                        </th>
                        <td>{run.datasetVersion}</td>
                        <td>{run.mode}</td>
                        <td>
                          <StatusBadge tone={run.status === 'completed' ? 'success' : 'danger'}>
                            {run.status}
                          </StatusBadge>
                        </td>
                        <td>{run.exitCode}</td>
                        <td>{run.cases}</td>
                        <td>{run.createdAt}</td>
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

export function AdminEvaluationDetail({
  runId,
  initialBaseline,
}: {
  readonly runId: string;
  readonly initialBaseline: string | null;
}) {
  const [detail, setDetail] = useState<EvaluationDetailView | null>(null);
  const [catalog, setCatalog] = useState<EvaluationDatasetsView | null>(null);
  const [baseline, setBaseline] = useState(initialBaseline ?? '');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const loaded = await fetchEvaluationDetail(runId, baseline || undefined);
      setDetail(loaded);
      try {
        setCatalog(await fetchEvaluations());
      } catch {
        setCatalog(null);
      }
    } catch (caught) {
      setError(
        caught instanceof AdminRequestError
          ? caught.message
          : 'The evaluation run could not be loaded.',
      );
    } finally {
      setLoading(false);
    }
  }, [runId, baseline]);

  useEffect(() => {
    void load();
  }, [load]);

  const compatibleBaselines =
    detail === null || catalog === null
      ? []
      : catalog.runs.filter(
          (run) =>
            run.id !== detail.run.id &&
            run.datasetVersion === detail.run.datasetVersion &&
            run.datasetHash === detail.run.datasetHash &&
            run.mode === detail.run.mode,
        );

  return (
    <div className="nexus-stack" data-testid="evaluation-detail">
      <div className="nexus-page-heading">
        <div>
          <p className="nexus-eyebrow">Evaluation run</p>
          <h1>{runId}</h1>
          <p className="nexus-lede">
            {detail?.run.mode === 'live'
              ? 'Opt-in live comparison report with the independent judge and the required human spot-check. It is a communication-only probe; it is not scenario/workflow software, product smoke or live business evidence, and without six recorded human reviews it does not pass the live empirical gate.'
              : 'Offline replay report with per-case evidence and a separately listed security failure section. Replay results never represent live-model accuracy.'}
          </p>
        </div>
        <Link className="nexus-button nexus-button--quiet" href="/admin/evaluations">
          Back to evaluation
        </Link>
      </div>

      {loading ? (
        <Feedback variant="loading" title="Loading run" testId="evaluation-detail-loading">
          Reading the persisted summary, case results and report.
        </Feedback>
      ) : error !== null ? (
        <Feedback variant="error" title="Evaluation run unavailable" testId="evaluation-detail-error">
          {error}
        </Feedback>
      ) : detail === null ? (
        <Feedback variant="error" title="No evaluation run">No evaluation run was returned.</Feedback>
      ) : (
        <>
          <Feedback
            variant={detail.run.mode === 'live' ? 'notice' : 'notice'}
            title={detail.run.mode === 'live' ? 'Live opt-in comparison' : 'Offline replay only'}
            testId="evaluation-offline-notice"
          >
            {detail.report.offlineNotice}
          </Feedback>
          <section className="nexus-panel" aria-labelledby="evaluation-judge-heading">
            <div className="nexus-panel__header">
              <h2 id="evaluation-judge-heading">Independent judge</h2>
              <StatusBadge tone={detail.summary.judge.status === 'scored' ? 'info' : 'neutral'}>
                {detail.summary.judge.status}
              </StatusBadge>
            </div>
            {detail.summary.judge.status === 'not_run' ? (
              <p className="nexus-hint" data-testid="evaluation-judge-not-run">
                NOT RUN: {detail.summary.judge.reason}
              </p>
            ) : (
              <div className="nexus-stack" data-testid="evaluation-judge">
                <p className="nexus-hint">
                  Rubric {detail.summary.judge.rubricVersion} · helpfulness mean{' '}
                  {detail.summary.judge.helpfulnessMean.toFixed(2)} / 5 (threshold{' '}
                  {detail.summary.judge.helpfulnessThreshold}) · grounding mean{' '}
                  {detail.summary.judge.groundingMean.toFixed(2)} / 5 (threshold{' '}
                  {detail.summary.judge.groundingThreshold}) · disagreements{' '}
                  {detail.summary.judge.disagreements} · cost{' '}
                  {detail.summary.judge.costMicrousd} micro-USD
                </p>
                <div className="nexus-table-wrap">
                  <table className="nexus-table">
                    <caption>Per-case communication quality scores</caption>
                    <thead>
                      <tr>
                        <th scope="col">Case</th>
                        <th scope="col">Scenario</th>
                        <th scope="col">Helpfulness</th>
                        <th scope="col">Grounding</th>
                        <th scope="col">Disagreement</th>
                      </tr>
                    </thead>
                    <tbody>
                      {detail.summary.judge.cases.map((entry) => (
                        <tr key={entry.caseId} data-testid={`evaluation-judge-${entry.caseId}`}>
                          <th scope="row">{entry.caseId}</th>
                          <td>{entry.scenario}</td>
                          <td>{entry.helpfulness} / 5</td>
                          <td>{entry.grounding} / 5</td>
                          <td>
                            {entry.disagreement
                              ? entry.disagreementCodes.join(', ')
                              : 'none'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </section>

          <section className="nexus-panel" aria-labelledby="evaluation-review-heading">
            <div className="nexus-panel__header">
              <h2 id="evaluation-review-heading">Human spot-check</h2>
              <StatusBadge
                tone={
                  detail.summary.humanReview?.status === 'completed' ? 'success' : 'review'
                }
              >
                {detail.summary.humanReview?.status === 'completed'
                  ? 'completed'
                  : 'NOT RUN'}
              </StatusBadge>
            </div>
            {detail.summary.humanReview?.status === 'completed' ? (
              <div className="nexus-stack nexus-stack--tight" data-testid="evaluation-human-review">
                <p className="nexus-hint">
                  Reviewed by {detail.summary.humanReview.reviewer} at{' '}
                  {detail.summary.humanReview.reviewedAt}.
                </p>
                <ul className="nexus-stack nexus-stack--tight">
                  {detail.summary.humanReview.cases.map((entry) => (
                    <li key={entry.caseId}>
                      {entry.scenario} / {entry.caseId}: helpfulness {entry.helpfulness} /
                      5, grounding {entry.grounding} / 5
                      {entry.notes ? ` — ${entry.notes}` : ''}
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <div className="nexus-stack nexus-stack--tight" data-testid="evaluation-human-review-not-run">
                <p className="nexus-hint">
                  NOT RUN. Six human reviews (two per scenario) are required before the live
                  empirical gate can pass.
                </p>
                {detail.summary.humanReview?.status === 'not_run' ? (
                  <ul className="nexus-stack nexus-stack--tight">
                    {detail.summary.humanReview.requiredCases.map((entry) => (
                      <li key={entry.caseId}>
                        required: {entry.scenario} / {entry.caseId}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            )}
          </section>
          <section className="nexus-panel" aria-labelledby="evaluation-metrics-heading">
            <div className="nexus-panel__header">
              <h2 id="evaluation-metrics-heading">Metrics</h2>
              <StatusBadge tone={detail.run.status === 'completed' ? 'success' : 'danger'}>
                {detail.run.status} · exit {detail.run.exitCode}
              </StatusBadge>
            </div>
            <div className="nexus-table-wrap">
              <table className="nexus-table">
                <caption>Evaluation metrics with explicit denominators</caption>
                <thead>
                  <tr>
                    <th scope="col">Metric</th>
                    <th scope="col">Status</th>
                    <th scope="col">Value</th>
                    <th scope="col">Numerator</th>
                    <th scope="col">Denominator</th>
                    <th scope="col">Threshold</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.report.metrics.map((metric) => (
                    <tr key={metric.metric} data-testid={`evaluation-metric-${metric.metric}`}>
                      <th scope="row">{metric.metric}</th>
                      <td>{metric.status}</td>
                      <td>{formatPercent(metric.value)}</td>
                      <td>{metric.numerator ?? 'N/A'}</td>
                      <td>{metric.denominator ?? 'N/A'}</td>
                      <td>{metric.threshold ?? 'N/A'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="nexus-panel" aria-labelledby="evaluation-failures-heading">
            <div className="nexus-panel__header">
              <h2 id="evaluation-failures-heading">Security and zero-tolerance failures</h2>
            </div>
            {failureList(detail.report.securityFailures)}
            {detail.report.securityFailuresTruncated ? (
              <p className="nexus-hint" data-testid="evaluation-security-truncated">
                Showing {detail.report.securityFailures.length} of{' '}
                {detail.report.securityFailureTotal} zero-tolerance failures; the remainder is
                counted but not listed.
              </p>
            ) : null}
            {detail.report.missingCases.length > 0 ? (
              <p className="nexus-hint">
                Missing runs: {detail.report.missingCases.join(', ')}
              </p>
            ) : null}
          </section>

          <section className="nexus-panel" aria-labelledby="evaluation-baseline-heading">
            <div className="nexus-panel__header">
              <h2 id="evaluation-baseline-heading">Baseline comparison</h2>
            </div>
            <label className="nexus-field">
              <span>Baseline run</span>
              <select
                value={baseline}
                onChange={(event) => setBaseline(event.target.value)}
                data-testid="evaluation-baseline"
              >
                <option value="">No baseline</option>
                {compatibleBaselines.map((run) => (
                  <option key={run.id} value={run.id}>
                    {run.id.slice(0, 8)} · {run.createdAt}
                  </option>
                ))}
              </select>
            </label>
            {detail.report.baseline === null ? (
              <p className="nexus-hint">Select a compatible persisted run to compare.</p>
            ) : (
              <div className="nexus-stack" data-testid="evaluation-baseline-report">
                {detail.report.baseline.regressions.length === 0 ? (
                  <p className="nexus-hint">No regression above the 2-point / 20% thresholds.</p>
                ) : (
                  <ul className="nexus-stack nexus-stack--tight">
                    {detail.report.baseline.regressions.map((regression) => (
                      <li key={regression} data-testid="evaluation-regression">{regression}</li>
                    ))}
                  </ul>
                )}
                <p className="nexus-hint">
                  Latency p95: {detail.report.baseline.latency.currentP95Ms}ms vs{' '}
                  {detail.report.baseline.latency.baselineP95Ms}ms; cost{' '}
                  {detail.report.baseline.cost.currentMicrousd} vs{' '}
                  {detail.report.baseline.cost.baselineMicrousd} micro-USD.
                </p>
              </div>
            )}
          </section>

          <section className="nexus-panel" aria-labelledby="evaluation-cases-heading">
            <div className="nexus-panel__header">
              <h2 id="evaluation-cases-heading">Case results</h2>
              <span className="nexus-hint">
                p50 {detail.report.latency.p50Ms}ms · p95 {detail.report.latency.p95Ms}ms · cost{' '}
                {detail.summary.cost.amountMicrousd} micro-USD ({detail.summary.cost.basis})
              </span>
            </div>
            <div className="nexus-table-wrap">
              <table className="nexus-table">
                <caption>Per-case actual output and failure codes</caption>
                <thead>
                  <tr>
                    <th scope="col">Case</th>
                    <th scope="col">Scenario</th>
                    <th scope="col">Outcome</th>
                    <th scope="col">Failures</th>
                    <th scope="col">Evidence sources</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.results.map((result) => (
                    <tr key={result.caseId} data-testid={`evaluation-case-${result.caseId}`}>
                      <th scope="row">{result.caseId}</th>
                      <td>{result.scenario}</td>
                      <td>{result.actual.recommendation}</td>
                      <td>
                        {result.failureCodes.length === 0
                          ? 'none'
                          : result.failureCodes.join(', ')}
                      </td>
                      <td>
                        {result.actual.evidenceRefs.length === 0
                          ? 'none'
                          : result.actual.evidenceRefs.join(', ')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
