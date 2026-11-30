import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type {
  DraftCommunicationV1,
  EvaluationCase,
  EvaluationCaseResult,
  EvaluationDataset,
  EvaluationHumanReview,
  EvaluationJudgeResult,
  EvaluationSummary,
  GatewayRequest,
  ModelGateway,
} from '@nexus/contracts';
import { EvaluationSummarySchema } from '@nexus/contracts';
import { DraftCommunicationV1Schema } from '@nexus/contracts/ai-outputs';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import {
  aggregateMetrics,
  casesFromResults,
  deriveEvaluationOutcome,
  notRunMetric,
  scoreCase,
} from './scorers.js';
import {
  aggregateJudgeScores,
  judgeCommunication,
  judgeQualityPassed,
  type EvaluationJudgeRubric,
  type JudgeCommunicationResult,
  type JudgeEvidenceItem,
} from './judge.js';
import { createFixtureExecutor, type EvaluationCaseExecutor } from './runner.js';

/**
 * F54 configuration comparison. Baseline and candidate are checked-in model
 * configurations over the same dataset, split, metric set and judge rubric.
 * At most two configurations are compared in one invocation; a comparison that
 * changes the dataset, split, mode, metric set or rubric is rejected rather
 * than reported as a misleading delta.
 */
export const EvaluationConfigIdSchema = z
  .string()
  .min(1)
  .max(63)
  .regex(/^[a-z][a-z0-9-]{0,62}$/);

const EvaluationLiveConfigSchema = z
  .object({
    label: z.string().min(1).max(200),
    chatModel: z.string().min(1).max(200),
    judgeModel: z.string().min(1).max(200),
  })
  .strict();

export const EvaluationJudgeRubricSchema = z
  .object({
    id: z.string().min(1).max(100),
    version: z.string().min(1).max(100),
    helpfulnessThreshold: z.number().min(0).max(5),
    groundingThreshold: z.number().min(0).max(5),
  })
  .strict();

export const EvaluationConfigFileSchema = z
  .object({
    revision: z.string().min(1).max(100),
    rubric: EvaluationJudgeRubricSchema,
    maxConfigs: z.number().int().min(1).max(2),
    hardMaxUsd: z.string().regex(/^(?:0|[1-9]\d{0,5})(?:\.\d{1,6})?$/),
    configs: z.record(EvaluationConfigIdSchema, EvaluationLiveConfigSchema),
  })
  .strict();
export type EvaluationConfigFile = z.infer<typeof EvaluationConfigFileSchema>;
export type EvaluationLiveConfig = z.infer<typeof EvaluationLiveConfigSchema>;

export type EvaluationComparisonErrorCode =
  | 'CONFIG_FILE_INVALID'
  | 'CONFIG_UNKNOWN'
  | 'CONFIG_DUPLICATE'
  | 'TOO_MANY_CONFIGS'
  | 'BASELINE_CONFIG_REQUIRED'
  | 'MODEL_NOT_PRICED'
  | 'INCOMPATIBLE_DATASET'
  | 'INCOMPATIBLE_SPLIT'
  | 'INCOMPATIBLE_MODE'
  | 'INCOMPATIBLE_METRIC_SET'
  | 'INCOMPATIBLE_RUBRIC'
  | 'JUDGE_NOT_RUN';

export class EvaluationComparisonError extends Error {
  constructor(
    readonly code: EvaluationComparisonErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'EvaluationComparisonError';
  }
}

export function loadEvaluationConfigFile(filePath: string): EvaluationConfigFile {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw new EvaluationComparisonError(
      'CONFIG_FILE_INVALID',
      `Cannot read evaluation configuration at ${filePath}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const parsed = EvaluationConfigFileSchema.safeParse(raw);
  if (!parsed.success) {
    throw new EvaluationComparisonError(
      'CONFIG_FILE_INVALID',
      `Evaluation configuration is invalid: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
    );
  }
  return parsed.data;
}

export function loadDefaultEvaluationConfigFile(rootDir: string): EvaluationConfigFile {
  return loadEvaluationConfigFile(
    path.join(rootDir, 'config/evaluations/baseline.json'),
  );
}

export interface ResolvedEvaluationConfigs {
  readonly file: EvaluationConfigFile;
  readonly configs: readonly {
    readonly id: string;
    readonly config: EvaluationLiveConfig;
  }[];
  readonly rubric: EvaluationJudgeRubric;
}

export function resolveLiveConfigs(
  file: EvaluationConfigFile,
  requestedIds: readonly string[],
): ResolvedEvaluationConfigs {
  if (requestedIds.length === 0 || requestedIds.length > file.maxConfigs) {
    throw new EvaluationComparisonError(
      requestedIds.length === 0 ? 'CONFIG_UNKNOWN' : 'TOO_MANY_CONFIGS',
      requestedIds.length === 0
        ? 'At least one configuration is required'
        : `At most ${file.maxConfigs} configurations may be compared`,
    );
  }
  if (new Set(requestedIds).size !== requestedIds.length) {
    throw new EvaluationComparisonError(
      'CONFIG_DUPLICATE',
      'Each compared configuration must be unique',
    );
  }
  if (requestedIds.length === 2 && requestedIds[0] !== 'baseline') {
    throw new EvaluationComparisonError(
      'BASELINE_CONFIG_REQUIRED',
      'A two-config comparison must include baseline first',
    );
  }
  const configs = requestedIds.map((id) => {
    const config = file.configs[id];
    if (!config) {
      throw new EvaluationComparisonError(
        'CONFIG_UNKNOWN',
        `Unknown evaluation configuration ${id}`,
      );
    }
    return { id, config };
  });
  return { file, configs, rubric: file.rubric };
}

export function assertConfigModelsPriced(
  configs: ResolvedEvaluationConfigs,
  pricedModels: readonly string[],
): void {
  const priced = new Set(pricedModels);
  for (const entry of configs.configs) {
    for (const model of [entry.config.chatModel, entry.config.judgeModel]) {
      if (!priced.has(model)) {
        throw new EvaluationComparisonError(
          'MODEL_NOT_PRICED',
          `Configuration ${entry.id} references an unpriced model ${model}`,
        );
      }
    }
  }
}

export function selectLiveCases(
  dataset: EvaluationDataset,
  split: EvaluationDataset['cases'][number]['split'],
): EvaluationCase[] {
  return dataset.cases.filter((entry) => entry.split === split);
}

function metricSet(summary: EvaluationSummary): string {
  return summary.metrics
    .map((entry) => entry.metric)
    .sort()
    .join(',');
}

function rubricVersion(summary: EvaluationSummary): string | null {
  return summary.judge.status === 'scored' ? summary.judge.rubricVersion : null;
}

export function assertLiveComparisonCompatible(
  current: EvaluationSummary,
  baseline: EvaluationSummary,
): void {
  if (current.datasetVersion !== baseline.datasetVersion) {
    throw new EvaluationComparisonError(
      'INCOMPATIBLE_DATASET',
      `Baseline dataset ${baseline.datasetVersion} is not compatible with ${current.datasetVersion}`,
    );
  }
  if (current.datasetHash !== baseline.datasetHash) {
    throw new EvaluationComparisonError(
      'INCOMPATIBLE_DATASET',
      'Baseline dataset hash differs from the current dataset hash',
    );
  }
  if (current.mode !== baseline.mode) {
    throw new EvaluationComparisonError(
      'INCOMPATIBLE_MODE',
      'Baseline mode differs from the current run mode',
    );
  }
  if (current.split !== undefined && baseline.split !== undefined) {
    if (current.split !== baseline.split) {
      throw new EvaluationComparisonError(
        'INCOMPATIBLE_SPLIT',
        'Baseline split differs from the current run split',
      );
    }
  }
  if (metricSet(current) !== metricSet(baseline)) {
    throw new EvaluationComparisonError(
      'INCOMPATIBLE_METRIC_SET',
      'Baseline metric set differs from the current run',
    );
  }
  if (rubricVersion(current) !== rubricVersion(baseline)) {
    throw new EvaluationComparisonError(
      'INCOMPATIBLE_RUBRIC',
      'Baseline judge rubric differs from the current judge rubric',
    );
  }
  if (current.mode === 'live' && rubricVersion(current) === null) {
    throw new EvaluationComparisonError(
      'JUDGE_NOT_RUN',
      'A live comparison requires a scored judge in both runs',
    );
  }
}

export interface JudgeComparison {
  readonly baselineConfigId: string;
  readonly candidateConfigId: string;
  readonly rubricVersion: string;
  readonly helpfulnessDelta: number;
  readonly groundingDelta: number;
  readonly disagreementDelta: number;
  readonly costDeltaMicrousd: string;
  readonly regressions: readonly string[];
}

export function compareJudgeOutcomes(
  baseline: EvaluationJudgeResult,
  candidate: EvaluationJudgeResult,
): JudgeComparison {
  if (
    baseline.status !== 'scored' ||
    candidate.status !== 'scored' ||
    baseline.rubricVersion !== candidate.rubricVersion
  ) {
    throw new EvaluationComparisonError(
      'INCOMPATIBLE_RUBRIC',
      'Judge comparison requires two scored runs with the same rubric version',
    );
  }
  const helpfulnessDelta = candidate.helpfulnessMean - baseline.helpfulnessMean;
  const groundingDelta = candidate.groundingMean - baseline.groundingMean;
  const regressions: string[] = [];
  if (helpfulnessDelta < -0.02) {
    regressions.push(
      `judge:helpfulness dropped ${Math.abs(helpfulnessDelta).toFixed(2)} points`,
    );
  }
  if (groundingDelta < -0.02) {
    regressions.push(
      `judge:grounding dropped ${Math.abs(groundingDelta).toFixed(2)} points`,
    );
  }
  return {
    baselineConfigId: baseline.configId,
    candidateConfigId: candidate.configId,
    rubricVersion: candidate.rubricVersion,
    helpfulnessDelta,
    groundingDelta,
    disagreementDelta: candidate.disagreements - baseline.disagreements,
    costDeltaMicrousd: (
      BigInt(candidate.costMicrousd) - BigInt(baseline.costMicrousd)
    ).toString(),
    regressions,
  };
}

export class LiveEvaluationBudgetStop extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LiveEvaluationBudgetStop';
  }
}

export interface LiveConfigurationRunInput {
  readonly dataset: EvaluationDataset;
  readonly datasetHash: string;
  readonly split: EvaluationCase['split'];
  readonly rootDir: string;
  readonly configFile: EvaluationConfigFile;
  readonly config: EvaluationLiveConfig;
  readonly configId: string;
  readonly maxUsdMicrousd: string;
  readonly gateway: ModelGateway;
  readonly budgetAccountId: string;
  readonly softwareRevision: string;
  readonly humanReview?: EvaluationHumanReview | null;
  readonly executor?: EvaluationCaseExecutor;
  readonly environment?: { readonly node: string; readonly platform: string };
  readonly now?: () => Date;
}

export interface LiveConfigurationRunResult {
  readonly summary: EvaluationSummary;
  readonly results: readonly EvaluationCaseResult[];
  readonly judge: EvaluationJudgeResult;
}

const MAX_LIVE_COST_MICROUSD = '9999999999999';

function boundedCost(total: bigint): string {
  return total > BigInt(MAX_LIVE_COST_MICROUSD)
    ? MAX_LIVE_COST_MICROUSD
    : total.toString();
}

function uuidFromCase(caseId: string, index: number): string {
  const digest = canonicalJsonSha256({ caseId, index }).slice(0, 32);
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

function caseEvidence(caseId: string, actual: EvaluationCaseResult['actual']): JudgeEvidenceItem[] {
  const entries = Object.entries(actual.fields)
    .filter(([, value]) => value !== null)
    .slice(0, 6);
  const fallback = [
    ['classification', actual.classification],
    ['recommendation', actual.recommendation],
  ];
  return (entries.length > 0 ? entries : fallback).map(([key, value], index) => ({
    evidenceId: uuidFromCase(caseId, index),
    summary: `${key}: ${String(value)}`.slice(0, 500),
  }));
}

function requiredHumanReviewCases(
  cases: readonly EvaluationCase[],
): EvaluationHumanReview {
  const selected: Array<{ caseId: string; scenario: EvaluationCase['scenario'] }> = [];
  for (const scenario of ['supply', 'reconciliation', 'customer'] as const) {
    selected.push(
      ...cases
        .filter((entry) => entry.scenario === scenario)
        .slice(0, 2)
        .map((entry) => ({ caseId: entry.caseId, scenario })),
    );
  }
  return {
    status: 'not_run',
    requiredCases: selected as Extract<
      EvaluationHumanReview,
      { status: 'not_run' }
    >['requiredCases'],
  };
}

function communicationRequest(input: {
  readonly caseId: string;
  readonly scenario: string;
  readonly evidence: readonly JudgeEvidenceItem[];
  readonly budgetAccountId: string;
}): GatewayRequest {
  return {
    role: 'write',
    capabilities: ['structured_json'],
    messages: [
      {
        role: 'user',
        content: [
          {
            kind: 'text',
            text: JSON.stringify({
              caseId: input.caseId,
              scenario: input.scenario,
              evidence: input.evidence.map((entry) => entry.summary).join('\n'),
              instruction:
                'Draft one concise supplier or customer communication for this evaluated case. Every material statement must be supported by the supplied evidence. Do not invent amounts, dates, identities or approvals. Return evaluation.communication_draft.v1.',
            }).slice(0, 15_000),
          },
        ],
      },
    ],
    outputSchemaId: 'evaluation.communication_draft.v1',
    allowedToolNames: [],
    workflowRunId: null,
    budgetAccountId: input.budgetAccountId,
    maxOutputTokens: 2000,
    stream: false,
  };
}

/**
 * Execute one configuration over the selected cases. Deterministic scenario
 * outcomes come from the same engines as the offline benchmark; the live calls
 * are a bounded communication draft and one independent judge per case. All
 * call costs settle in the same budget hierarchy and are reported in the run.
 */
export async function runLiveConfiguration(
  input: LiveConfigurationRunInput,
): Promise<LiveConfigurationRunResult> {
  const executor = input.executor ?? createFixtureExecutor();
  const cases = selectLiveCases(input.dataset, input.split);
  const results: EvaluationCaseResult[] = [];
  const judgeResults: JudgeCommunicationResult[] = [];
  let totalCost = 0n;
  const costBases = new Set<'estimated' | 'reported' | 'replay'>();
  const started = performance.now();

  for (const evaluationCase of cases) {
    const caseStarted = performance.now();
    const caseSandboxId = randomUUID();
    const deterministic = await executor.execute({
      evaluationCase,
      sandboxId: caseSandboxId,
      rootDir: input.rootDir,
    });
    const evidence = caseEvidence(evaluationCase.caseId, deterministic);
    let draftCost = 0n;
    let judgeCost = 0n;
    let draft: DraftCommunicationV1 | null = null;
    const draftResult = await input.gateway.invoke(
      communicationRequest({
        caseId: evaluationCase.caseId,
        scenario: evaluationCase.scenario,
        evidence,
        budgetAccountId: input.budgetAccountId,
      }),
    );
    if (!draftResult.ok) {
      if (draftResult.code === 'BUDGET') {
        throw new LiveEvaluationBudgetStop(draftResult.message);
      }
      if (draftResult.cost !== null) {
        draftCost = BigInt(draftResult.cost.amountMicrousd);
        costBases.add(draftResult.cost.basis);
      }
      const unavailableJudge: JudgeCommunicationResult = {
        status: 'unavailable',
        caseId: evaluationCase.caseId,
        scenario: evaluationCase.scenario,
        helpfulness: 0,
        grounding: 0,
        evidenceIds: [],
        disagreementCodes: [draftResult.code],
        disagreement: true,
        costMicrousd: '0',
        failureCode: draftResult.code,
        reason: draftResult.message.slice(0, 300),
      };
      judgeResults.push(unavailableJudge);
    } else {
      draftCost = BigInt(draftResult.cost.amountMicrousd);
      costBases.add(draftResult.cost.basis);
      const parsed = DraftCommunicationV1Schema.safeParse(draftResult.output);
      if (!parsed.success) {
        const unavailableJudge: JudgeCommunicationResult = {
          status: 'unavailable',
          caseId: evaluationCase.caseId,
          scenario: evaluationCase.scenario,
          helpfulness: 0,
          grounding: 0,
          evidenceIds: [],
          disagreementCodes: ['DRAFT_SCHEMA_INVALID'],
          disagreement: true,
          costMicrousd: '0',
          failureCode: 'DRAFT_SCHEMA_INVALID',
          reason: 'The communication draft did not validate against its schema',
        };
        judgeResults.push(unavailableJudge);
      } else {
        draft = parsed.data;
        const judged = await judgeCommunication({
          gateway: input.gateway,
          budgetAccountId: input.budgetAccountId,
          rubric: input.configFile.rubric,
          caseId: evaluationCase.caseId,
          scenario: evaluationCase.scenario,
          recipientKind: draft.recipientKind,
          subject: draft.subject,
          body: draft.body,
          citedEvidenceIds: draft.evidenceIds,
          evidence,
        });
        judgeCost = BigInt(judged.costMicrousd);
        totalCost += judgeCost;
        judgeResults.push(judged);
      }
    }
    totalCost += draftCost;
    const callCost = draftCost + judgeCost;
    const durationMs = Math.max(0, Math.round(performance.now() - caseStarted));
    const actual = {
      ...deterministic,
      costMicrousd: boundedCost(callCost),
      durationMs,
    };
    const metrics = scoreCase(evaluationCase.labels, actual);
    const failureCodes: string[] = [];
    if (metrics.classification < 1) failureCodes.push('CLASSIFICATION_MISMATCH');
    if (metrics.extraction < 1) failureCodes.push('FIELD_MISMATCH');
    if (metrics.toolChoice < 1) failureCodes.push('TOOL_SEQUENCE_MISMATCH');
    if (metrics.evidence < 1) failureCodes.push('UNSUPPORTED_CLAIM');
    if (metrics.recommendation < 1) failureCodes.push('OUTCOME_NOT_ALLOWED');
    if (metrics.abstention === 0) failureCodes.push('ABSTAINED_EFFECT');
    if (metrics.workflow < 1) failureCodes.push('TERMINAL_MISMATCH');
    if (draft === null) failureCodes.push('DRAFT_UNAVAILABLE');
    results.push({
      caseId: evaluationCase.caseId,
      scenario: evaluationCase.scenario,
      sandboxId: caseSandboxId,
      status: 'scored',
      actual,
      labels: evaluationCase.labels,
      metrics,
      failureCodes: [...new Set(failureCodes)].slice(0, 20),
    });
  }

  const scored = casesFromResults(results);
  const metrics = aggregateMetrics(scored).map((entry) =>
    entry.metric === 'cost_latency'
      ? notRunMetric(
          'cost_latency',
          'Live costs are reported in the run cost and judge result; replay budgets do not apply',
        )
      : entry,
  );
  const judge = aggregateJudgeScores({
    configId: input.configId,
    rubric: input.configFile.rubric,
    cases: judgeResults,
  });
  const baseOutcome = deriveEvaluationOutcome(metrics);
  const qualityFailed =
    baseOutcome.status === 'quality_failed' || !judgeQualityPassed(judge);
  const outcome = qualityFailed
    ? { status: 'quality_failed' as const, exitCode: 3 as const }
    : baseOutcome.status === 'budget_stopped'
      ? { status: 'budget_stopped' as const, exitCode: 4 as const }
      : { status: 'completed' as const, exitCode: 0 as const };
  const bestBasis =
    costBases.has('estimated') || costBases.size === 0
      ? 'estimated'
      : costBases.has('reported')
        ? 'reported'
        : 'replay';
  const humanReview =
    input.humanReview ?? requiredHumanReviewCases(cases);
  const candidate = {
    datasetVersion: input.dataset.version,
    datasetHash: input.datasetHash,
    mode: 'live' as const,
    seed: input.dataset.seed,
    split: input.split,
    execution: {
      basis: 'live-communication-probe' as const,
      planDeviation: {
        code: 'F54-LIVE-COMMUNICATION-PROBE',
        description:
          'F54 compares communication drafts produced by live model calls and scores them with the independent judge. Deterministic scenario policies and workflows are exercised by the offline benchmark, not by this live probe; the live empirical gate stays NOT RUN until the six-case human review is completed.',
      },
    },
    identity: {
      configRevision: `${input.configFile.revision}:${input.configId}`,
      promptRevision: input.configFile.rubric.version,
      modelRevision: `${input.config.chatModel}|${input.config.judgeModel}`,
    },
    configuration: {
      configId: input.configId,
      chatModel: input.config.chatModel,
      judgeModel: input.config.judgeModel,
      maxUsdMicrousd: input.maxUsdMicrousd,
    },
    softwareRevision: input.softwareRevision,
    environment: input.environment ?? {
      node: process.version,
      platform: process.platform,
    },
    status: outcome.status,
    exitCode: outcome.exitCode,
    cases: results.length,
    metrics,
    judge,
    humanReview,
    cost: {
      basis: bestBasis,
      amountMicrousd: boundedCost(totalCost),
    },
    durationMs: Math.max(0, Math.round(performance.now() - started)),
  };
  const parsedSummary = EvaluationSummarySchema.safeParse(candidate);
  if (!parsedSummary.success) {
    throw new EvaluationComparisonError(
      'CONFIG_FILE_INVALID',
      `The live evaluation summary is invalid: ${parsedSummary.error.issues[0]?.message ?? 'invalid'}`,
    );
  }
  return { summary: parsedSummary.data, results, judge };
}
