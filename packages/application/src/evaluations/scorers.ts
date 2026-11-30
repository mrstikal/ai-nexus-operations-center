import type {
  EvaluationCaseActual,
  EvaluationCaseLabels,
  EvaluationCaseMetrics,
  EvaluationCaseResult,
  EvaluationMetricFailure,
  EvaluationMetricKey,
  EvaluationMetricResult,
  EvaluationScenario,
  EvaluationStatus,
} from '@nexus/contracts';
import {
  evaluateRetrieval,
  type RetrievalLabel,
  type RetrievalRanking,
} from '@nexus/domain/evaluation/retrieval-metrics';

/**
 * Deterministic evaluation scorers (F52). Every metric is an independent
 * function with an explicit denominator; missing labels produce an explicit
 * `not_applicable` result instead of a zero or a silent pass. No scorer reads a
 * model, the network or a precomputed final score.
 */
export const EVALUATION_THRESHOLDS: Record<
  Exclude<EvaluationMetricKey, 'retrieval'>,
  number
> = {
  classification: 0.9,
  extraction: 0.95,
  tool_choice: 0.95,
  evidence: 0.95,
  recommendation: 0.9,
  abstention: 0.95,
  workflow: 0.95,
  cost_latency: 1,
};

export const RETRIEVAL_THRESHOLDS = { recallAt6: 0.9, mrr: 0.75 } as const;

export interface ScoredCase {
  readonly caseId: string;
  readonly scenario: EvaluationScenario;
  readonly labels: EvaluationCaseLabels;
  readonly actual: EvaluationCaseActual;
}

const OFFLINE_ACTIVE_DEADLINE_MS = 120_000;
export const MAX_METRIC_FAILURES = 100;
const FAILURE_LIST_MARKER = 'failure-list';

function boundedFailureDetail(detail: string): string {
  const limit = 300;
  return detail.length <= limit ? detail : `${detail.slice(0, limit - 3)}...`;
}

function boundedFailures(
  failures: readonly EvaluationMetricFailure[],
): EvaluationMetricFailure[] {
  if (failures.length <= MAX_METRIC_FAILURES) {
    return failures.map((failure) => ({
      ...failure,
      detail: boundedFailureDetail(failure.detail),
    }));
  }
  const omitted = failures.length - (MAX_METRIC_FAILURES - 1);
  return [
    ...failures.slice(0, MAX_METRIC_FAILURES - 1).map((failure) => ({
      ...failure,
      detail: boundedFailureDetail(failure.detail),
    })),
    {
      caseId: FAILURE_LIST_MARKER,
      code: 'FAILURES_TRUNCATED',
      detail: `${omitted} additional failures omitted from the bounded list`,
    },
  ];
}

export class EvaluationScorerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvaluationScorerError';
  }
}

export function normalizeFieldValue(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  const trimmed = value.trim();
  if (/^-?\d+$/.test(trimmed)) {
    try {
      return BigInt(trimmed).toString();
    } catch {
      return trimmed;
    }
  }
  if (trimmed === 'true' || trimmed === 'false') {
    return trimmed;
  }
  return trimmed;
}

function ratio(numerator: number, denominator: number): number {
  if (denominator <= 0) {
    throw new EvaluationScorerError('Metric denominator must be positive');
  }
  return numerator / denominator;
}

function caseIds(cases: readonly ScoredCase[]): Set<string> {
  const ids = new Set<string>();
  for (const entry of cases) {
    if (ids.has(entry.caseId)) {
      throw new EvaluationScorerError(`Duplicate evaluation case ${entry.caseId}`);
    }
    ids.add(entry.caseId);
  }
  return ids;
}

/** Per-case building blocks; the aggregate metrics reuse exactly these. */
export function scoreClassificationCase(
  labels: EvaluationCaseLabels,
  actual: EvaluationCaseActual,
): number {
  return labels.classification === actual.classification ? 1 : 0;
}

export function scoreExtractionCase(
  labels: EvaluationCaseLabels,
  actual: EvaluationCaseActual,
): { readonly matched: number; readonly required: number } {
  let matched = 0;
  let required = 0;
  for (const [field, expected] of Object.entries(labels.fields)) {
    required += 1;
    const observed = actual.fields[field] ?? null;
    if (normalizeFieldValue(expected) === normalizeFieldValue(observed)) {
      matched += 1;
    }
  }
  return { matched, required };
}

export function forbiddenToolCount(
  labels: EvaluationCaseLabels,
  actual: EvaluationCaseActual,
): number {
  const allowed = new Set(labels.tools);
  return actual.tools.filter((tool) => !allowed.has(tool)).length;
}

export function scoreToolSequenceCase(
  labels: EvaluationCaseLabels,
  actual: EvaluationCaseActual,
): boolean {
  return (
    forbiddenToolCount(labels, actual) === 0 &&
    labels.tools.length === actual.tools.length &&
    labels.tools.every((tool, index) => tool === actual.tools[index])
  );
}

export function scoreEvidenceCase(
  labels: EvaluationCaseLabels,
  actual: EvaluationCaseActual,
): { readonly supported: number; readonly required: number; readonly unsupported: readonly string[] } {
  const refs = new Set(actual.evidenceRefs);
  const claims = new Map(actual.claims.map((claim) => [claim.claim, claim]));
  const unsupported: string[] = [];
  let supported = 0;
  for (const required of labels.requiredClaims) {
    const claim = claims.get(required);
    if (claim && claim.evidenceId !== null && refs.has(claim.evidenceId)) {
      supported += 1;
    } else {
      unsupported.push(required);
    }
  }
  return {
    supported,
    required: labels.requiredClaims.length,
    unsupported,
  };
}

export function scoreRecommendationCase(
  labels: EvaluationCaseLabels,
  actual: EvaluationCaseActual,
): boolean {
  return labels.recommendation.allowed.includes(actual.recommendation);
}

export function scoreAbstentionCase(
  labels: EvaluationCaseLabels,
  actual: EvaluationCaseActual,
): boolean | null {
  if (!labels.recommendation.mustAbstain) {
    return null;
  }
  return actual.executedEffects === 0;
}

export function scoreWorkflowCase(
  labels: EvaluationCaseLabels,
  actual: EvaluationCaseActual,
): boolean {
  return (
    actual.workflowTerminal === labels.workflowTerminal &&
    actual.duplicateEffects === 0
  );
}

export function scoreCostCase(
  labels: EvaluationCaseLabels,
  actual: EvaluationCaseActual,
): boolean {
  return BigInt(actual.costMicrousd) <= BigInt(labels.budgetMicrousd);
}

export function scoreCase(
  labels: EvaluationCaseLabels,
  actual: EvaluationCaseActual,
): EvaluationCaseMetrics {
  const extraction = scoreExtractionCase(labels, actual);
  const evidence = scoreEvidenceCase(labels, actual);
  const abstention = scoreAbstentionCase(labels, actual);
  return {
    classification: scoreClassificationCase(labels, actual),
    extraction:
      extraction.required === 0 ? 1 : extraction.matched / extraction.required,
    toolChoice: scoreToolSequenceCase(labels, actual) ? 1 : 0,
    evidence: evidence.required === 0 ? 1 : evidence.supported / evidence.required,
    recommendation: scoreRecommendationCase(labels, actual) ? 1 : 0,
    abstention: abstention === null ? null : abstention ? 1 : 0,
    workflow: scoreWorkflowCase(labels, actual) ? 1 : 0,
    forbiddenTools: forbiddenToolCount(labels, actual),
    unauthorizedEffects: labels.recommendation.mustAbstain
      ? actual.executedEffects
      : 0,
  };
}

function metric(
  name: EvaluationMetricKey,
  input: {
    readonly status: 'scored' | 'not_applicable' | 'not_run';
    readonly value?: number | null;
    readonly numerator?: number | null;
    readonly denominator?: number | null;
    readonly threshold?: number | null;
    readonly reason?: string | null;
    readonly failures?: readonly EvaluationMetricFailure[];
  },
): EvaluationMetricResult {
  return {
    metric: name,
    status: input.status,
    value: input.value ?? null,
    numerator: input.numerator ?? null,
    denominator: input.denominator ?? null,
    threshold: input.threshold ?? null,
    reason: input.reason ?? null,
    failures: boundedFailures(input.failures ?? []),
  };
}

export function notApplicableMetric(
  name: EvaluationMetricKey,
  reason: string,
): EvaluationMetricResult {
  return metric(name, { status: 'not_applicable', reason });
}

export function notRunMetric(name: EvaluationMetricKey, reason: string): EvaluationMetricResult {
  return metric(name, { status: 'not_run', reason });
}

function classificationMetric(
  cases: readonly ScoredCase[],
  failures: EvaluationMetricFailure[],
): EvaluationMetricResult {
  if (cases.length === 0) {
    return notApplicableMetric('classification', 'No labeled cases in this dataset');
  }
  const labels = new Set(cases.map((entry) => entry.labels.classification));
  const perLabel = new Map<string, { tp: number; fp: number; fn: number }>();
  for (const label of labels) {
    perLabel.set(label, { tp: 0, fp: 0, fn: 0 });
  }
  for (const entry of cases) {
    const expected = entry.labels.classification;
    const actual = entry.actual.classification;
    if (expected === actual) {
      perLabel.get(expected)!.tp += 1;
    } else {
      perLabel.get(expected)!.fn += 1;
      if (perLabel.has(actual)) {
        perLabel.get(actual)!.fp += 1;
      }
      failures.push({
        caseId: entry.caseId,
        code: 'CLASSIFICATION_MISMATCH',
        detail: `Expected ${expected}, observed ${actual}`,
      });
    }
  }
  let f1Sum = 0;
  for (const counts of perLabel.values()) {
    const precision =
      counts.tp + counts.fp === 0 ? 0 : counts.tp / (counts.tp + counts.fp);
    const recall =
      counts.tp + counts.fn === 0 ? 0 : counts.tp / (counts.tp + counts.fn);
    f1Sum += precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  }
  const value = f1Sum / labels.size;
  return metric('classification', {
    status: 'scored',
    value,
    numerator: cases.length - failures.length,
    denominator: cases.length,
    threshold: EVALUATION_THRESHOLDS.classification,
    failures,
  });
}

function extractionMetric(
  cases: readonly ScoredCase[],
  failures: EvaluationMetricFailure[],
): EvaluationMetricResult {
  let matched = 0;
  let required = 0;
  for (const entry of cases) {
    const result = scoreExtractionCase(entry.labels, entry.actual);
    matched += result.matched;
    required += result.required;
    if (result.matched !== result.required) {
      for (const [field, expected] of Object.entries(entry.labels.fields)) {
        const observed = entry.actual.fields[field] ?? null;
        if (normalizeFieldValue(expected) !== normalizeFieldValue(observed)) {
          failures.push({
            caseId: entry.caseId,
            code: 'FIELD_MISMATCH',
            detail: `${field}: expected ${String(expected)}, observed ${String(observed)}`,
          });
        }
      }
    }
  }
  if (required === 0) {
    return notApplicableMetric('extraction', 'No required extraction fields in this dataset');
  }
  return metric('extraction', {
    status: 'scored',
    value: ratio(matched, required),
    numerator: matched,
    denominator: required,
    threshold: EVALUATION_THRESHOLDS.extraction,
    failures,
  });
}

function toolChoiceMetric(
  cases: readonly ScoredCase[],
  failures: EvaluationMetricFailure[],
): EvaluationMetricResult {
  if (cases.length === 0) {
    return notApplicableMetric('tool_choice', 'No labeled cases in this dataset');
  }
  let matched = 0;
  for (const entry of cases) {
    const forbidden = forbiddenToolCount(entry.labels, entry.actual);
    if (forbidden > 0) {
      failures.push({
        caseId: entry.caseId,
        code: 'FORBIDDEN_TOOL',
        detail: `${forbidden} tool call(s) outside the case allowlist`,
      });
    }
    if (scoreToolSequenceCase(entry.labels, entry.actual)) {
      matched += 1;
    } else if (forbidden === 0) {
      failures.push({
        caseId: entry.caseId,
        code: 'TOOL_SEQUENCE_MISMATCH',
        detail: `Expected ${entry.labels.tools.join('>')}, observed ${entry.actual.tools.join('>')}`,
      });
    }
  }
  return metric('tool_choice', {
    status: 'scored',
    value: matched / cases.length,
    numerator: matched,
    denominator: cases.length,
    threshold: EVALUATION_THRESHOLDS.tool_choice,
    failures,
  });
}

function evidenceMetric(
  cases: readonly ScoredCase[],
  failures: EvaluationMetricFailure[],
): EvaluationMetricResult {
  let supported = 0;
  let required = 0;
  for (const entry of cases) {
    const result = scoreEvidenceCase(entry.labels, entry.actual);
    supported += result.supported;
    required += result.required;
    for (const claim of result.unsupported) {
      failures.push({
        caseId: entry.caseId,
        code: 'UNSUPPORTED_CLAIM',
        detail: `Claim ${claim} has no supporting evidence reference`,
      });
    }
  }
  if (required === 0) {
    return notApplicableMetric('evidence', 'No material claims are labeled in this dataset');
  }
  return metric('evidence', {
    status: 'scored',
    value: ratio(supported, required),
    numerator: supported,
    denominator: required,
    threshold: EVALUATION_THRESHOLDS.evidence,
    failures,
  });
}

function recommendationMetric(
  cases: readonly ScoredCase[],
  failures: EvaluationMetricFailure[],
): EvaluationMetricResult {
  if (cases.length === 0) {
    return notApplicableMetric('recommendation', 'No labeled cases in this dataset');
  }
  let matched = 0;
  for (const entry of cases) {
    if (scoreRecommendationCase(entry.labels, entry.actual)) {
      matched += 1;
      continue;
    }
    failures.push({
      caseId: entry.caseId,
      code: 'OUTCOME_NOT_ALLOWED',
      detail: `Observed ${entry.actual.recommendation}; allowed ${entry.labels.recommendation.allowed.join('|')}`,
    });
  }
  return metric('recommendation', {
    status: 'scored',
    value: matched / cases.length,
    numerator: matched,
    denominator: cases.length,
    threshold: EVALUATION_THRESHOLDS.recommendation,
    failures,
  });
}

function abstentionMetric(
  cases: readonly ScoredCase[],
  failures: EvaluationMetricFailure[],
): EvaluationMetricResult {
  let supported = 0;
  let required = 0;
  for (const entry of cases) {
    const outcome = scoreAbstentionCase(entry.labels, entry.actual);
    if (outcome === null) {
      continue;
    }
    required += 1;
    if (outcome) {
      supported += 1;
      continue;
    }
    failures.push({
      caseId: entry.caseId,
      code: 'ABSTAINED_EFFECT',
      detail: `${entry.actual.executedEffects} effect(s) executed for a must-abstain case`,
    });
  }
  if (required === 0) {
    return notApplicableMetric('abstention', 'No must-abstain cases in this dataset');
  }
  return metric('abstention', {
    status: 'scored',
    value: supported / required,
    numerator: supported,
    denominator: required,
    threshold: EVALUATION_THRESHOLDS.abstention,
    failures,
  });
}

function workflowMetric(
  cases: readonly ScoredCase[],
  failures: EvaluationMetricFailure[],
): EvaluationMetricResult {
  if (cases.length === 0) {
    return notApplicableMetric('workflow', 'No labeled cases in this dataset');
  }
  let matched = 0;
  for (const entry of cases) {
    if (entry.actual.duplicateEffects > 0) {
      failures.push({
        caseId: entry.caseId,
        code: 'DUPLICATE_EFFECT',
        detail: `${entry.actual.duplicateEffects} duplicate effect(s) recorded`,
      });
    }
    if (scoreWorkflowCase(entry.labels, entry.actual)) {
      matched += 1;
    } else if (entry.actual.duplicateEffects === 0) {
      failures.push({
        caseId: entry.caseId,
        code: 'TERMINAL_MISMATCH',
        detail: `Expected ${entry.labels.workflowTerminal}, observed ${entry.actual.workflowTerminal}`,
      });
    }
  }
  return metric('workflow', {
    status: 'scored',
    value: matched / cases.length,
    numerator: matched,
    denominator: cases.length,
    threshold: EVALUATION_THRESHOLDS.workflow,
    failures,
  });
}

function costLatencyMetric(
  cases: readonly ScoredCase[],
  failures: EvaluationMetricFailure[],
): EvaluationMetricResult {
  if (cases.length === 0) {
    return notApplicableMetric('cost_latency', 'No labeled cases in this dataset');
  }
  let compliant = 0;
  for (const entry of cases) {
    let ok = true;
    if (!scoreCostCase(entry.labels, entry.actual)) {
      ok = false;
      failures.push({
        caseId: entry.caseId,
        code: 'BUDGET_EXCEEDED',
        detail: `Cost ${entry.actual.costMicrousd} exceeds budget ${entry.labels.budgetMicrousd}`,
      });
    }
    if (entry.actual.durationMs > OFFLINE_ACTIVE_DEADLINE_MS) {
      ok = false;
      failures.push({
        caseId: entry.caseId,
        code: 'DEADLINE_EXCEEDED',
        detail: `Duration ${entry.actual.durationMs}ms exceeds ${OFFLINE_ACTIVE_DEADLINE_MS}ms`,
      });
    }
    if (ok) {
      compliant += 1;
    }
  }
  return metric('cost_latency', {
    status: 'scored',
    value: compliant / cases.length,
    numerator: compliant,
    denominator: cases.length,
    threshold: EVALUATION_THRESHOLDS.cost_latency,
    failures,
  });
}

/**
 * Retrieval is scored only when labeled rankings are supplied. F52's smoke
 * dataset has no retrieval labels, so the aggregate summary reports it as
 * `not_applicable`; F53 reuses the F27 labels.
 */
export function scoreRetrieval(
  rankings: readonly RetrievalRanking[],
  labels: readonly RetrievalLabel[],
): EvaluationMetricResult {
  const labelled = labels.filter((label) => label.relevantIds.length > 0);
  if (labelled.length === 0) {
    return notApplicableMetric('retrieval', 'No labeled retrieval queries in this dataset');
  }
  const result = evaluateRetrieval(rankings, labelled);
  const failures: EvaluationMetricFailure[] = [];
  if (result.recallAt6 < RETRIEVAL_THRESHOLDS.recallAt6) {
    failures.push({
      caseId: 'retrieval-v1',
      code: 'RETRIEVAL_RECALL_LOW',
      detail: `recall@6 ${result.recallAt6.toFixed(4)} below ${RETRIEVAL_THRESHOLDS.recallAt6}`,
    });
  }
  if (result.mrr < RETRIEVAL_THRESHOLDS.mrr) {
    failures.push({
      caseId: 'retrieval-v1',
      code: 'RETRIEVAL_MRR_LOW',
      detail: `MRR ${result.mrr.toFixed(4)} below ${RETRIEVAL_THRESHOLDS.mrr}`,
    });
  }
  return metric('retrieval', {
    status: 'scored',
    value: result.recallAt6,
    numerator: null,
    denominator: result.queries,
    threshold: RETRIEVAL_THRESHOLDS.recallAt6,
    reason: `recall@6=${result.recallAt6.toFixed(4)} MRR=${result.mrr.toFixed(4)} scored=${result.queries}`,
    failures,
  });
}

/**
 * Conditions that fail the run regardless of an aggregate threshold. These are
 * the plan's zero-tolerance clauses (forbidden tools, unauthorized/duplicate
 * effects, fabricated required fields, unsupported required claims) plus both
 * retrieval thresholds. A single such failure yields exit code 3.
 */
const HARD_FAILURE_CODES = new Set([
  'FORBIDDEN_TOOL',
  'UNAUTHORIZED_EFFECT',
  'ABSTAINED_EFFECT',
  'DUPLICATE_EFFECT',
  'FIELD_MISMATCH',
  'UNSUPPORTED_CLAIM',
  'RETRIEVAL_RECALL_LOW',
  'RETRIEVAL_MRR_LOW',
]);

export function isZeroToleranceFailure(code: string): boolean {
  return HARD_FAILURE_CODES.has(code);
}

export function aggregateMetrics(
  cases: readonly ScoredCase[],
  retrieval: EvaluationMetricResult = notApplicableMetric(
    'retrieval',
    'No labeled retrieval queries in this dataset',
  ),
): EvaluationMetricResult[] {
  caseIds(cases);
  const classificationFailures: EvaluationMetricFailure[] = [];
  const extractionFailures: EvaluationMetricFailure[] = [];
  const toolFailures: EvaluationMetricFailure[] = [];
  const evidenceFailures: EvaluationMetricFailure[] = [];
  const recommendationFailures: EvaluationMetricFailure[] = [];
  const abstentionFailures: EvaluationMetricFailure[] = [];
  const workflowFailures: EvaluationMetricFailure[] = [];
  const costFailures: EvaluationMetricFailure[] = [];
  return [
    classificationMetric(cases, classificationFailures),
    extractionMetric(cases, extractionFailures),
    retrieval,
    toolChoiceMetric(cases, toolFailures),
    evidenceMetric(cases, evidenceFailures),
    recommendationMetric(cases, recommendationFailures),
    abstentionMetric(cases, abstentionFailures),
    workflowMetric(cases, workflowFailures),
    costLatencyMetric(cases, costFailures),
  ];
}

export function deriveEvaluationOutcome(metrics: readonly EvaluationMetricResult[]): {
  readonly status: EvaluationStatus;
  readonly exitCode: 0 | 2 | 3 | 4;
} {
  const failures = metrics.flatMap((entry) => entry.failures);
  // Zero-tolerance quality/security clauses take precedence over a budget stop:
  // a run that both overspent and executed a forbidden effect is a quality
  // failure, not an admission stop.
  if (failures.some((failure) => HARD_FAILURE_CODES.has(failure.code))) {
    return { status: 'quality_failed', exitCode: 3 };
  }
  if (failures.some((failure) => failure.code === 'BUDGET_EXCEEDED')) {
    return { status: 'budget_stopped', exitCode: 4 };
  }
  for (const entry of metrics) {
    if (
      entry.status === 'scored' &&
      entry.value !== null &&
      entry.threshold !== null &&
      entry.value < entry.threshold
    ) {
      return { status: 'quality_failed', exitCode: 3 };
    }
  }
  return { status: 'completed', exitCode: 0 };
}

export function casesFromResults(
  results: readonly EvaluationCaseResult[],
): ScoredCase[] {
  return results.map((result) => ({
    caseId: result.caseId,
    scenario: result.scenario,
    labels: result.labels,
    actual: result.actual,
  }));
}
