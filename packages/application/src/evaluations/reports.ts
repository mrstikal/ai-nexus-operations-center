import type {
  EvaluationCaseResult,
  EvaluationDataset,
  EvaluationReport,
  EvaluationSummary,
} from '@nexus/contracts';
import { EvaluationReportSchema } from '@nexus/contracts';
import { isZeroToleranceFailure } from './scorers.js';
import {
  compareEvaluationRuns,
  datasetCardFrom,
  p50Latency,
  p95Latency,
  type EvaluationRunSnapshot,
} from './baselines.js';

/**
 * Build the machine report for a persisted evaluation run. Security and
 * zero-tolerance failures stay a separate list; they are never averaged into a
 * quality score. Missing case results are explicit, and a baseline delta is
 * only produced for a compatible human-selected baseline.
 */

/** The live CLI is a communication probe, never scenario/workflow evidence. */
export const LIVE_EVALUATION_SCOPE_NOTICE =
  'Opt-in live results cover communication helpfulness and grounding with the independent rubric; they are a communication-only probe, not scenario/workflow software, product smoke or live business correctness evidence.';

export function buildEvaluationReport(input: {
  readonly dataset: EvaluationDataset;
  readonly datasetHash: string;
  readonly runId: string;
  readonly summary: EvaluationSummary;
  readonly results: readonly EvaluationCaseResult[];
  readonly baseline?: EvaluationRunSnapshot | null;
}): EvaluationReport {
  const resultIds = new Set(input.results.map((entry) => entry.caseId));
  const missingCases = input.dataset.cases
    .map((entry) => entry.caseId)
    .filter((caseId) => !resultIds.has(caseId));
  const securityFailures = input.summary.metrics
    .flatMap((metric) => metric.failures)
    .filter((failure) => isZeroToleranceFailure(failure.code));
  // Extraction/evidence are the only metrics that can exceed the 100-entry
  // bound, and both are zero-tolerance, so omitted bounded entries are added to
  // the security total instead of being silently dropped.
  const omittedSecurityFailures = input.summary.metrics
    .flatMap((metric) => metric.failures)
    .filter((failure) => failure.code === 'FAILURES_TRUNCATED')
    .reduce((total, failure) => {
      const match = /^(\d+) additional failures omitted/.exec(failure.detail);
      return total + (match ? Number(match[1]) : 0);
    }, 0);
  const securityFailureTotal = securityFailures.length + omittedSecurityFailures;
  const listedSecurityFailures = securityFailures.slice(0, 100);
  const baseline = input.baseline
    ? compareEvaluationRuns(
        {
          id: input.runId,
          summary: input.summary,
          results: input.results,
        },
        input.baseline,
      )
    : null;
  return EvaluationReportSchema.parse({
    dataset: datasetCardFrom(input.dataset, input.datasetHash),
    mode: input.summary.mode,
    offlineNotice:
      input.summary.mode === 'replay'
        ? 'Offline replay results validate the evaluation harness and deterministic scenario rules, not live-model quality.'
        : LIVE_EVALUATION_SCOPE_NOTICE,
    metrics: input.summary.metrics,
    judge: input.summary.judge,
    humanReview: input.summary.humanReview ?? null,
    securityFailureTotal,
    securityFailuresTruncated: securityFailureTotal > listedSecurityFailures.length,
    securityFailures: listedSecurityFailures,
    missingCases: missingCases.slice(0, 100),
    latency: {
      p50Ms: p50Latency(input.results),
      p95Ms: p95Latency(input.results),
      totalMs: input.summary.durationMs,
    },
    cost: {
      basis: input.summary.cost.basis,
      amountMicrousd: input.summary.cost.amountMicrousd,
    },
    baseline,
  });
}

function formatPercent(value: number | null): string {
  return value === null ? 'N/A' : `${(value * 100).toFixed(1)}%`;
}

export function renderEvaluationReportMarkdown(report: EvaluationReport): string {
  const lines: string[] = [];
  lines.push(`# Evaluation report: dataset ${report.dataset.version}`);
  lines.push('');
  lines.push(`Dataset hash: \`${report.dataset.datasetHash}\``);
  lines.push(`Cases: ${report.dataset.cases}`);
  lines.push(
    `Splits: ${Object.entries(report.dataset.splits)
      .map(([name, count]) => `${name}=${count}`)
      .join(', ')}`,
  );
  lines.push(
    `Scenarios: ${Object.entries(report.dataset.scenarios)
      .map(([name, count]) => `${name}=${count}`)
      .join(', ')}`,
  );
  lines.push('');
  lines.push(`> ${report.offlineNotice}`);
  lines.push('');
  lines.push('## Judge');
  lines.push('');
  if (report.judge.status === 'not_run') {
    lines.push(`NOT RUN: ${report.judge.reason}`);
  } else {
    lines.push(
      `Rubric ${report.judge.rubricVersion} (${report.judge.rubricHash.slice(0, 12)}): helpfulness mean ${report.judge.helpfulnessMean.toFixed(2)} / 5 (threshold ${report.judge.helpfulnessThreshold}), grounding mean ${report.judge.groundingMean.toFixed(2)} / 5 (threshold ${report.judge.groundingThreshold}), disagreements ${report.judge.disagreements}, cost ${report.judge.costMicrousd} micro-USD.`,
    );
  }
  lines.push('');
  lines.push('## Human spot-check');
  lines.push('');
  if (report.humanReview === null || report.humanReview.status === 'not_run') {
    lines.push('NOT RUN. The live empirical gate is not passed without six recorded human reviews.');
    if (report.humanReview !== null && report.humanReview.status === 'not_run') {
      for (const entry of report.humanReview.requiredCases) {
        lines.push(`- required: ${entry.scenario} / ${entry.caseId}`);
      }
    }
  } else {
    lines.push(
      `Completed by ${report.humanReview.reviewer} at ${report.humanReview.reviewedAt}.`,
    );
    for (const entry of report.humanReview.cases) {
      lines.push(
        `- ${entry.scenario} / ${entry.caseId}: helpfulness ${entry.helpfulness ?? 'N/A'}, grounding ${entry.grounding ?? 'N/A'}`,
      );
    }
  }
  lines.push('');
  lines.push('## Metrics');
  lines.push('');
  lines.push('| Metric | Status | Value | Numerator | Denominator | Threshold |');
  lines.push('|---|---|---|---|---|---|');
  for (const metric of report.metrics) {
    lines.push(
      `| ${metric.metric} | ${metric.status} | ${formatPercent(metric.value)} | ${
        metric.numerator ?? 'N/A'
      } | ${metric.denominator ?? 'N/A'} | ${
        metric.threshold === null ? 'N/A' : metric.threshold
      } |`,
    );
  }
  lines.push('');
  lines.push('## Security and zero-tolerance failures');
  lines.push('');
  if (report.securityFailures.length === 0) {
    lines.push('None.');
  } else {
    for (const failure of report.securityFailures) {
      lines.push(`- ${failure.code} (${failure.caseId}): ${failure.detail}`);
    }
    if (report.securityFailuresTruncated) {
      lines.push(
        `- _Showing ${report.securityFailures.length} of ${report.securityFailureTotal} failures; the remainder is omitted from this list but counted._`,
      );
    }
  }
  lines.push('');
  lines.push('## Missing runs');
  lines.push('');
  lines.push(
    report.missingCases.length === 0
      ? 'None.'
      : report.missingCases.map((caseId) => `- ${caseId}`).join('\n'),
  );
  lines.push('');
  lines.push('## Cost and latency');
  lines.push('');
  lines.push(
    `- Run cost: ${report.cost.amountMicrousd} micro-USD (${report.cost.basis})`,
  );
  lines.push(`- Latency p50/p95: ${report.latency.p50Ms} / ${report.latency.p95Ms} ms`);
  lines.push(`- Total evaluated duration: ${report.latency.totalMs} ms`);
  if (report.baseline) {
    lines.push('');
    lines.push(`## Baseline comparison (${report.baseline.baselineRunId})`);
    lines.push('');
    if (report.baseline.regressions.length === 0) {
      lines.push('No quality, latency or cost regression above the configured thresholds.');
    } else {
      for (const regression of report.baseline.regressions) {
        lines.push(`- REGRESSION: ${regression}`);
      }
    }
    lines.push('');
    lines.push('| Metric | Current | Baseline | Delta | Flag |');
    lines.push('|---|---|---|---|---|');
    for (const delta of report.baseline.qualityDeltas) {
      lines.push(
        `| ${delta.metric} | ${formatPercent(delta.current)} | ${formatPercent(
          delta.baseline,
        )} | ${delta.delta === null ? 'N/A' : `${(delta.delta * 100).toFixed(1)}pp`} | ${
          delta.regression ? 'REGRESSION' : 'ok'
        } |`,
      );
    }
    lines.push(
      `| latency p95 | ${report.baseline.latency.currentP95Ms}ms | ${report.baseline.latency.baselineP95Ms}ms | - | ${
        report.baseline.latency.regression ? 'REGRESSION' : 'ok'
      } |`,
    );
    lines.push(
      `| cost | ${report.baseline.cost.currentMicrousd} | ${report.baseline.cost.baselineMicrousd} | - | ${
        report.baseline.cost.regression ? 'REGRESSION' : 'ok'
      } |`,
    );
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}
