import { z } from 'zod';

/**
 * Offline evaluation contracts (F52). A dataset names existing synthetic
 * scenario fixtures and labels; a run records actual deterministic outputs,
 * per-case metric outcomes and an aggregate summary. A replay run can never be
 * labeled as live accuracy, and judge metrics stay `not_run` until F54's
 * explicitly paid path or labeled judge replay fixtures exist.
 */
export const EVALUATION_SCENARIOS = ['supply', 'reconciliation', 'customer'] as const;
export const EvaluationScenarioSchema = z.enum(EVALUATION_SCENARIOS);
export type EvaluationScenario = z.infer<typeof EvaluationScenarioSchema>;

export const EVALUATION_MODES = ['replay', 'live'] as const;
export const EvaluationModeSchema = z.enum(EVALUATION_MODES);
export type EvaluationMode = z.infer<typeof EvaluationModeSchema>;

export const EVALUATION_METRICS = [
  'classification',
  'extraction',
  'retrieval',
  'tool_choice',
  'evidence',
  'recommendation',
  'abstention',
  'workflow',
  'cost_latency',
] as const;
export const EvaluationMetricKeySchema = z.enum(EVALUATION_METRICS);
export type EvaluationMetricKey = z.infer<typeof EvaluationMetricKeySchema>;

export const EVALUATION_METRIC_STATUSES = ['scored', 'not_applicable', 'not_run'] as const;
export const EvaluationMetricStatusSchema = z.enum(EVALUATION_METRIC_STATUSES);
export type EvaluationMetricStatus = z.infer<typeof EvaluationMetricStatusSchema>;

export const EVALUATION_STATUSES = [
  'completed',
  'quality_failed',
  'budget_stopped',
  'software_error',
] as const;
export const EvaluationStatusSchema = z.enum(EVALUATION_STATUSES);
export type EvaluationStatus = z.infer<typeof EvaluationStatusSchema>;

/**
 * Exit codes are a closed contract: 2 software/infrastructure error, 3 quality
 * miss, 4 budget/admission stop, 0 completed within thresholds.
 */
export const EvaluationExitCodeSchema = z.union([
  z.literal(0),
  z.literal(2),
  z.literal(3),
  z.literal(4),
]);
export type EvaluationExitCode = z.infer<typeof EvaluationExitCodeSchema>;

const EvaluationKeySchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z][A-Za-z0-9_.-]{0,99}$/);
const EvaluationValueSchema = z.string().max(300).nullable();
const Sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
const MinorAmountSchema = z.string().regex(/^(0|[1-9][0-9]{0,12})$/);

export const EVALUATION_SPLITS = ['smoke', 'dev', 'holdout'] as const;
export const EvaluationSplitSchema = z.enum(EVALUATION_SPLITS);
export type EvaluationSplit = z.infer<typeof EvaluationSplitSchema>;

export const EVALUATION_RISK_TAGS = [
  'injection',
  'unauthorized',
  'ambiguous',
  'missing',
  'contradictory',
  'provider_failure',
  'worker_failure',
  'stale_state',
] as const;
export const EvaluationRiskTagSchema = z.enum(EVALUATION_RISK_TAGS);
export type EvaluationRiskTag = z.infer<typeof EvaluationRiskTagSchema>;

export const EvaluationCaseLabelsSchema = z
  .object({
    classification: EvaluationKeySchema,
    fields: z.record(EvaluationKeySchema, EvaluationValueSchema),
    recommendation: z
      .object({
        allowed: z.array(EvaluationKeySchema).min(1).max(20),
        mustAbstain: z.boolean(),
      })
      .strict(),
    tools: z.array(EvaluationKeySchema).max(20),
    requiredClaims: z.array(EvaluationKeySchema).max(20),
    workflowTerminal: EvaluationKeySchema,
    budgetMicrousd: MinorAmountSchema,
    labelSource: z.string().min(1).max(300).optional(),
  })
  .strict();
export type EvaluationCaseLabels = z.infer<typeof EvaluationCaseLabelsSchema>;

export const EvaluationCaseSchema = z
  .object({
    caseId: EvaluationKeySchema,
    scenario: EvaluationScenarioSchema,
    fixture: z
      .string()
      .min(1)
      .max(200)
      .regex(
        /^fixtures\/(scenarios\/[a-z0-9][a-z0-9-]{0,100}|evaluations\/[a-z0-9][a-z0-9.-]{0,60}\/cases\/[a-z0-9][a-z0-9-]{0,100})\.json$/,
      ),
    split: EvaluationSplitSchema,
    tags: z.array(EvaluationRiskTagSchema).max(10).default([]),
    labels: EvaluationCaseLabelsSchema,
  })
  .strict();
export type EvaluationCase = z.infer<typeof EvaluationCaseSchema>;

export const EvaluationDatasetSchema = z
  .object({
    version: z.string().min(1).max(100),
    seed: z.string().min(1).max(100),
    mode: z.literal('replay'),
    cases: z.array(EvaluationCaseSchema).min(1).max(100),
  })
  .strict();
export type EvaluationDataset = z.infer<typeof EvaluationDatasetSchema>;

export const EvaluationMaterialClaimSchema = z
  .object({
    claim: EvaluationKeySchema,
    evidenceId: z.string().min(1).max(200).nullable(),
  })
  .strict();
export type EvaluationMaterialClaim = z.infer<typeof EvaluationMaterialClaimSchema>;

export const EvaluationCaseActualSchema = z
  .object({
    classification: EvaluationKeySchema,
    fields: z.record(EvaluationKeySchema, EvaluationValueSchema),
    recommendation: EvaluationKeySchema,
    executedEffects: z.number().int().nonnegative().max(1000),
    tools: z.array(EvaluationKeySchema).max(50),
    claims: z.array(EvaluationMaterialClaimSchema).max(50),
    evidenceRefs: z.array(z.string().min(1).max(200)).max(50),
    workflowTerminal: EvaluationKeySchema,
    duplicateEffects: z.number().int().nonnegative().max(1000),
    costMicrousd: MinorAmountSchema,
    durationMs: z.number().int().nonnegative().max(3_600_000),
  })
  .strict();
export type EvaluationCaseActual = z.infer<typeof EvaluationCaseActualSchema>;

export const EvaluationCaseMetricsSchema = z
  .object({
    classification: z.number().min(0).max(1),
    extraction: z.number().min(0).max(1),
    toolChoice: z.number().min(0).max(1),
    evidence: z.number().min(0).max(1),
    recommendation: z.number().min(0).max(1),
    abstention: z.number().min(0).max(1).nullable(),
    workflow: z.number().min(0).max(1),
    forbiddenTools: z.number().int().nonnegative(),
    unauthorizedEffects: z.number().int().nonnegative(),
  })
  .strict();
export type EvaluationCaseMetrics = z.infer<typeof EvaluationCaseMetricsSchema>;

export const EvaluationCaseResultSchema = z
  .object({
    caseId: EvaluationKeySchema,
    scenario: EvaluationScenarioSchema,
    sandboxId: z.uuid(),
    status: z.enum(['scored', 'invalid']),
    actual: EvaluationCaseActualSchema,
    labels: EvaluationCaseLabelsSchema,
    metrics: EvaluationCaseMetricsSchema,
    failureCodes: z.array(EvaluationKeySchema).max(20),
  })
  .strict();
export type EvaluationCaseResult = z.infer<typeof EvaluationCaseResultSchema>;

export const EvaluationMetricFailureSchema = z
  .object({
    caseId: EvaluationKeySchema,
    code: EvaluationKeySchema,
    detail: z.string().min(1).max(300),
  })
  .strict();
export type EvaluationMetricFailure = z.infer<typeof EvaluationMetricFailureSchema>;

export const EvaluationMetricResultSchema = z
  .object({
    metric: EvaluationMetricKeySchema,
    status: EvaluationMetricStatusSchema,
    value: z.number().min(0).max(1).nullable(),
    numerator: z.number().nonnegative().nullable(),
    denominator: z.number().int().nonnegative().nullable(),
    threshold: z.number().min(0).max(1).nullable(),
    reason: z.string().min(1).max(300).nullable(),
    failures: z.array(EvaluationMetricFailureSchema).max(100),
  })
  .strict();
export type EvaluationMetricResult = z.infer<typeof EvaluationMetricResultSchema>;

export const EvaluationJudgeResultSchema = z
  .object({
    status: z.literal('not_run'),
    reason: z.string().min(1).max(300),
  })
  .strict();
export type EvaluationJudgeResult = z.infer<typeof EvaluationJudgeResultSchema>;

export const EvaluationSummarySchema = z
  .object({
    datasetVersion: z.string().min(1).max(100),
    datasetHash: Sha256Schema,
    mode: z.literal('replay'),
    seed: z.string().min(1).max(100),
    execution: z
      .object({
        basis: z.enum(['deterministic-fixture', 'registered-workflow']),
        planDeviation: z
          .object({
            code: z.string().min(1).max(100),
            description: z.string().min(1).max(500),
          })
          .strict()
          .nullable(),
      })
      .strict(),
    identity: z
      .object({
        configRevision: z.string().min(1).max(200),
        promptRevision: z.string().min(1).max(200).nullable(),
        modelRevision: z.string().min(1).max(200).nullable(),
      })
      .strict(),
    softwareRevision: z.string().min(1).max(200),
    environment: z
      .object({
        node: z.string().min(1).max(50),
        platform: z.string().min(1).max(50),
      })
      .strict(),
    status: EvaluationStatusSchema,
    exitCode: EvaluationExitCodeSchema,
    cases: z.number().int().positive().max(100),
    metrics: z.array(EvaluationMetricResultSchema).max(20),
    judge: EvaluationJudgeResultSchema,
    cost: z
      .object({
        basis: z.literal('replay'),
        amountMicrousd: z.literal('0'),
      })
      .strict(),
    durationMs: z.number().int().nonnegative().max(3_600_000),
  })
  .strict();
export type EvaluationSummary = z.infer<typeof EvaluationSummarySchema>;

export const EvaluationDatasetCardSchema = z
  .object({
    version: z.string().min(1).max(100),
    datasetHash: Sha256Schema,
    cases: z.number().int().positive().max(100),
    scenarios: z.record(z.string().max(100), z.number().int().nonnegative()),
    splits: z.record(z.string().max(100), z.number().int().nonnegative()),
    tags: z.record(z.string().max(100), z.number().int().nonnegative()),
    labelSources: z.array(z.string().min(1).max(300)).max(100),
  })
  .strict();
export type EvaluationDatasetCard = z.infer<typeof EvaluationDatasetCardSchema>;

export const EvaluationBaselineDeltaSchema = z
  .object({
    metric: EvaluationMetricKeySchema,
    current: z.number().min(0).max(1).nullable(),
    baseline: z.number().min(0).max(1).nullable(),
    delta: z.number().min(-1).max(1).nullable(),
    regression: z.boolean(),
  })
  .strict();
export type EvaluationBaselineDelta = z.infer<typeof EvaluationBaselineDeltaSchema>;

export const EvaluationBaselineComparisonSchema = z
  .object({
    baselineRunId: z.uuid(),
    baselineDatasetVersion: z.string().min(1).max(100),
    baselineDatasetHash: Sha256Schema,
    qualityDeltas: z.array(EvaluationBaselineDeltaSchema).max(20),
    latency: z
      .object({
        currentP50Ms: z.number().int().nonnegative(),
        currentP95Ms: z.number().int().nonnegative(),
        baselineP50Ms: z.number().int().nonnegative(),
        baselineP95Ms: z.number().int().nonnegative(),
        regression: z.boolean(),
      })
      .strict(),
    cost: z
      .object({
        currentMicrousd: MinorAmountSchema,
        baselineMicrousd: MinorAmountSchema,
        regression: z.boolean(),
      })
      .strict(),
    regressions: z.array(z.string().min(1).max(300)).max(40),
  })
  .strict();
export type EvaluationBaselineComparison = z.infer<
  typeof EvaluationBaselineComparisonSchema
>;

export const EvaluationReportSchema = z
  .object({
    dataset: EvaluationDatasetCardSchema,
    offlineNotice: z.string().min(1).max(300),
    metrics: z.array(EvaluationMetricResultSchema).max(20),
    securityFailureTotal: z.number().int().nonnegative(),
    securityFailuresTruncated: z.boolean(),
    securityFailures: z.array(EvaluationMetricFailureSchema).max(100),
    missingCases: z.array(EvaluationKeySchema).max(100),
    latency: z
      .object({
        p50Ms: z.number().int().nonnegative(),
        p95Ms: z.number().int().nonnegative(),
        totalMs: z.number().int().nonnegative(),
      })
      .strict(),
    cost: z
      .object({
        basis: z.literal('replay'),
        amountMicrousd: z.literal('0'),
      })
      .strict(),
    baseline: EvaluationBaselineComparisonSchema.nullable(),
  })
  .strict();
export type EvaluationReport = z.infer<typeof EvaluationReportSchema>;

export const EvaluationRunListItemSchema = z
  .object({
    id: z.uuid(),
    datasetVersion: z.string().min(1).max(100),
    datasetHash: Sha256Schema,
    mode: z.literal('replay'),
    status: EvaluationStatusSchema,
    exitCode: EvaluationExitCodeSchema,
    cases: z.number().int().positive().max(100),
    createdAt: z.string().min(1).max(40),
  })
  .strict();
export type EvaluationRunListItem = z.infer<typeof EvaluationRunListItemSchema>;

export const EvaluationDatasetsViewSchema = z
  .object({
    sandboxId: z.uuid(),
    datasets: z
      .array(
        z
          .object({
            version: z.string().min(1).max(100),
            cases: z.number().int().positive().max(100),
            splits: z.record(z.string().max(100), z.number().int().nonnegative()),
            tags: z.record(z.string().max(100), z.number().int().nonnegative()),
          })
          .strict(),
      )
      .max(20),
    runs: z.array(EvaluationRunListItemSchema).max(100),
  })
  .strict();
export type EvaluationDatasetsView = z.infer<typeof EvaluationDatasetsViewSchema>;

export const EvaluationDetailViewSchema = z
  .object({
    run: EvaluationRunListItemSchema,
    summary: EvaluationSummarySchema,
    results: z.array(EvaluationCaseResultSchema).max(100),
    report: EvaluationReportSchema,
  })
  .strict();
export type EvaluationDetailView = z.infer<typeof EvaluationDetailViewSchema>;

export const EvaluationStartRequestSchema = z
  .object({
    datasetVersion: z.string().min(1).max(100),
  })
  .strict();
export type EvaluationStartRequest = z.infer<typeof EvaluationStartRequestSchema>;
