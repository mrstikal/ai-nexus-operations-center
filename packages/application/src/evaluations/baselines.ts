import type {
  EvaluationBaselineComparison,
  EvaluationCaseResult,
  EvaluationDataset,
  EvaluationMetricKey,
  EvaluationSummary,
} from '@nexus/contracts';
import { EvaluationBaselineComparisonSchema } from '@nexus/contracts';

/**
 * Baseline comparison (F53). A baseline is a persisted earlier run selected by
 * a human. Only runs over the same dataset version, dataset hash, mode and
 * metric set are comparable; anything else is rejected instead of producing a
 * misleading delta. Deltas use percentage points for quality and relative
 * thresholds for latency/cost.
 */
export const QUALITY_REGRESSION_POINTS = 0.02;
export const LATENCY_REGRESSION_RATIO = 1.2;
export const COST_REGRESSION_RATIO = 1.2;
/**
 * Sub-10ms p95 measurements are dominated by timer/scheduler noise. The 20%
 * latency gate applies only once the baseline has a meaningful signal.
 */
export const MIN_LATENCY_BASELINE_MS = 10;

export class EvaluationBaselineError extends Error {
  readonly code = 'INCOMPATIBLE_BASELINE';
  constructor(message: string) {
    super(message);
    this.name = 'EvaluationBaselineError';
  }
}

export interface EvaluationRunSnapshot {
  readonly id: string;
  readonly summary: EvaluationSummary;
  readonly results: readonly EvaluationCaseResult[];
}

function metricSet(summary: EvaluationSummary): string {
  return summary.metrics
    .map((entry) => entry.metric)
    .sort()
    .join(',');
}

function latencyValues(results: readonly EvaluationCaseResult[]): number[] {
  return results.map((entry) => entry.actual.durationMs).sort((left, right) => left - right);
}

export function percentile(values: readonly number[], fraction: number): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(sorted.length * fraction) - 1),
  );
  return sorted[index]!;
}

export function p50Latency(results: readonly EvaluationCaseResult[]): number {
  return percentile(latencyValues(results), 0.5);
}

export function p95Latency(results: readonly EvaluationCaseResult[]): number {
  return percentile(latencyValues(results), 0.95);
}

export function totalCostMicrousd(results: readonly EvaluationCaseResult[]): bigint {
  return results.reduce(
    (total, entry) => total + BigInt(entry.actual.costMicrousd),
    0n,
  );
}

function relativeIncreaseExceeds(current: bigint, baseline: bigint, ratio: number): boolean {
  if (baseline === 0n) {
    return current > 0n;
  }
  return Number(current * 100n) > Number(baseline * BigInt(Math.round(ratio * 100)));
}

function currentMetricValue(
  summary: EvaluationSummary,
  metric: EvaluationMetricKey,
): number | null {
  const entry = summary.metrics.find((candidate) => candidate.metric === metric);
  return entry?.status === 'scored' ? (entry.value ?? null) : null;
}

export function compareEvaluationRuns(
  current: EvaluationRunSnapshot,
  baseline: EvaluationRunSnapshot,
): EvaluationBaselineComparison {
  if (current.summary.datasetVersion !== baseline.summary.datasetVersion) {
    throw new EvaluationBaselineError(
      `Baseline dataset ${baseline.summary.datasetVersion} is not compatible with ${current.summary.datasetVersion}`,
    );
  }
  if (current.summary.datasetHash !== baseline.summary.datasetHash) {
    throw new EvaluationBaselineError(
      'Baseline dataset hash differs from the current dataset hash',
    );
  }
  if (current.summary.mode !== baseline.summary.mode) {
    throw new EvaluationBaselineError('Baseline mode differs from the current mode');
  }
  if (metricSet(current.summary) !== metricSet(baseline.summary)) {
    throw new EvaluationBaselineError('Baseline metric set differs from the current run');
  }
  if (baseline.id === current.id) {
    throw new EvaluationBaselineError('A run cannot be compared with itself as a baseline');
  }

  const regressions: string[] = [];
  const qualityDeltas = current.summary.metrics
    .filter((entry) => entry.metric !== 'retrieval' || entry.status === 'scored')
    .map((entry) => {
      const baselineValue = currentMetricValue(baseline.summary, entry.metric);
      const currentValue = entry.status === 'scored' ? (entry.value ?? null) : null;
      const delta =
        currentValue === null || baselineValue === null
          ? null
          : currentValue - baselineValue;
      const regression = delta !== null && delta < -QUALITY_REGRESSION_POINTS;
      if (regression) {
        regressions.push(
          `quality:${entry.metric} dropped ${(Math.abs(delta!) * 100).toFixed(1)}pp`,
        );
      }
      return {
        metric: entry.metric,
        current: currentValue,
        baseline: baselineValue,
        delta,
        regression,
      };
    });

  const currentP50 = p50Latency(current.results);
  const currentP95 = p95Latency(current.results);
  const baselineP50 = p50Latency(baseline.results);
  const baselineP95 = p95Latency(baseline.results);
  const latencyRegression =
    baselineP95 >= MIN_LATENCY_BASELINE_MS &&
    relativeIncreaseExceeds(
      BigInt(currentP95),
      BigInt(baselineP95),
      LATENCY_REGRESSION_RATIO,
    );
  if (latencyRegression) {
    regressions.push(
      `latency:p95 increased from ${baselineP95}ms to ${currentP95}ms`,
    );
  }

  const currentCost = totalCostMicrousd(current.results);
  const baselineCost = totalCostMicrousd(baseline.results);
  const costRegression = relativeIncreaseExceeds(
    currentCost,
    baselineCost,
    COST_REGRESSION_RATIO,
  );
  if (costRegression) {
    regressions.push(
      `cost:total increased from ${baselineCost.toString()} to ${currentCost.toString()} micro-USD`,
    );
  }

  return EvaluationBaselineComparisonSchema.parse({
    baselineRunId: baseline.id,
    baselineDatasetVersion: baseline.summary.datasetVersion,
    baselineDatasetHash: baseline.summary.datasetHash,
    qualityDeltas,
    latency: {
      currentP50Ms: currentP50,
      currentP95Ms: currentP95,
      baselineP50Ms: baselineP50,
      baselineP95Ms: baselineP95,
      regression: latencyRegression,
    },
    cost: {
      currentMicrousd: currentCost.toString(),
      baselineMicrousd: baselineCost.toString(),
      regression: costRegression,
    },
    regressions,
  });
}

export function datasetCardFrom(
  dataset: EvaluationDataset,
  datasetHash: string,
) {
  const scenarios: Record<string, number> = {};
  const splits: Record<string, number> = {};
  const tags: Record<string, number> = {};
  const labelSources = new Set<string>();
  for (const entry of dataset.cases) {
    scenarios[entry.scenario] = (scenarios[entry.scenario] ?? 0) + 1;
    splits[entry.split] = (splits[entry.split] ?? 0) + 1;
    for (const tag of entry.tags) {
      tags[tag] = (tags[tag] ?? 0) + 1;
    }
    if (entry.labels.labelSource) {
      labelSources.add(entry.labels.labelSource);
    }
  }
  return {
    version: dataset.version,
    datasetHash,
    cases: dataset.cases.length,
    scenarios,
    splits,
    tags,
    labelSources: [...labelSources].sort().slice(0, 100),
  };
}
