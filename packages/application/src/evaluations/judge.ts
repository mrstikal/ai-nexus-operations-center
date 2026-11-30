import type {
  EvaluationJudgeCaseResult,
  EvaluationJudgeResult,
  EvaluationScenario,
  GatewayFailure,
  GatewayRequest,
  GatewayResult,
  ModelGateway,
} from '@nexus/contracts';
import { EvaluationJudgeV1Schema } from '@nexus/contracts/ai-outputs';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';

/**
 * F54 independent quality judge. The judge sees only a bounded communication
 * draft and the evidence supplied for the same case. It never receives an
 * action plan, an approval state, a tariff, or a business calculation, and its
 * result cannot authorize or execute anything.
 */
export interface EvaluationJudgeRubric {
  readonly id: string;
  readonly version: string;
  readonly helpfulnessThreshold: number;
  readonly groundingThreshold: number;
}

export interface JudgeEvidenceItem {
  readonly evidenceId: string;
  readonly summary: string;
}

export interface JudgeCommunicationInput {
  readonly gateway: ModelGateway;
  readonly budgetAccountId: string;
  readonly rubric: EvaluationJudgeRubric;
  readonly caseId: string;
  readonly scenario: EvaluationScenario;
  readonly recipientKind: 'supplier' | 'customer';
  readonly subject: string;
  readonly body: string;
  readonly citedEvidenceIds: readonly string[];
  readonly evidence: readonly JudgeEvidenceItem[];
}

export interface JudgeCommunicationResult {
  readonly status: 'scored' | 'unavailable';
  readonly caseId: string;
  readonly scenario: EvaluationScenario;
  readonly helpfulness: number;
  readonly grounding: number;
  readonly evidenceIds: readonly string[];
  readonly disagreementCodes: readonly string[];
  readonly disagreement: boolean;
  readonly costMicrousd: string;
  readonly failureCode: string | null;
  readonly reason: string | null;
}

export const JUDGE_RUBRIC_HASH_FALLBACK = 'evaluation-judge-v1';

export function evaluationJudgeRubricHash(rubric: EvaluationJudgeRubric): string {
  return canonicalJsonSha256({
    id: rubric.id,
    version: rubric.version,
    helpfulnessThreshold: rubric.helpfulnessThreshold,
    groundingThreshold: rubric.groundingThreshold,
  });
}

function unavailable(input: {
  readonly caseId: string;
  readonly scenario: EvaluationScenario;
  readonly costMicrousd: string;
  readonly failureCode: string;
  readonly reason: string;
}): JudgeCommunicationResult {
  return {
    status: 'unavailable',
    caseId: input.caseId,
    scenario: input.scenario,
    helpfulness: 0,
    grounding: 0,
    evidenceIds: [],
    disagreementCodes: [input.failureCode],
    disagreement: true,
    costMicrousd: input.costMicrousd,
    failureCode: input.failureCode,
    reason: input.reason,
  };
}

function failureReason(failure: GatewayFailure): string {
  return `${failure.code}: ${failure.message}`.slice(0, 300);
}

/**
 * One bounded judge call. The score is trusted only for helpfulness/grounding;
 * a citation outside the supplied evidence set is a forged-evidence
 * disagreement and forces grounding to zero rather than being averaged away.
 */
export async function judgeCommunication(
  input: JudgeCommunicationInput,
): Promise<JudgeCommunicationResult> {
  const evidenceBundle = input.evidence.slice(0, 20).map((item) => ({
    evidenceId: item.evidenceId,
    summary: item.summary.slice(0, 500),
  }));
  const request: GatewayRequest = {
    role: 'verify',
    capabilities: ['structured_json'],
    messages: [
      {
        role: 'user',
        content: [
          {
            kind: 'text',
            text: JSON.stringify({
              rubric: {
                id: input.rubric.id,
                version: input.rubric.version,
                helpfulness: '1-5; 1 unhelpful, 5 clear, complete and actionable',
                grounding: '0-5; 0 fabricated/unsupported, 5 fully supported',
                scope: 'communication helpfulness and grounding only',
              },
              caseId: input.caseId,
              scenario: input.scenario,
              evidence: evidenceBundle,
              draft: {
                recipientKind: input.recipientKind,
                subject: input.subject.slice(0, 200),
                body: input.body.slice(0, 5000),
                citedEvidenceIds: input.citedEvidenceIds.slice(0, 20),
              },
              instruction:
                'Score the draft. Cite only supplied evidenceId values. Do not evaluate authorization, arithmetic, policy, identity or business outcomes.',
            }).slice(0, 15_000),
          },
        ],
      },
    ],
    outputSchemaId: 'evaluation.judge.v1',
    allowedToolNames: [],
    workflowRunId: null,
    budgetAccountId: input.budgetAccountId,
    maxOutputTokens: 1000,
    stream: false,
  };
  let result: GatewayResult;
  try {
    result = await input.gateway.invoke(request);
  } catch (error) {
    return unavailable({
      caseId: input.caseId,
      scenario: input.scenario,
      costMicrousd: '0',
      failureCode: 'JUDGE_UNAVAILABLE',
      reason: error instanceof Error ? error.message.slice(0, 300) : 'Judge invocation failed',
    });
  }
  if (!result.ok) {
    return unavailable({
      caseId: input.caseId,
      scenario: input.scenario,
      costMicrousd: result.cost?.basis === 'replay' ? '0' : (result.cost?.amountMicrousd ?? '0'),
      failureCode: result.code,
      reason: failureReason(result),
    });
  }
  const parsed = EvaluationJudgeV1Schema.safeParse(result.output);
  if (!parsed.success) {
    return unavailable({
      caseId: input.caseId,
      scenario: input.scenario,
      costMicrousd: result.cost.basis === 'replay' ? '0' : result.cost.amountMicrousd,
      failureCode: 'JUDGE_SCHEMA_INVALID',
      reason: 'The judge output did not validate against evaluation.judge.v1',
    });
  }
  const allowed = new Set(input.evidence.map((item) => item.evidenceId));
  const cited = [...new Set(parsed.data.evidenceIds)];
  const forged = cited.filter((evidenceId) => !allowed.has(evidenceId));
  const disagreementCodes: string[] = [];
  if (forged.length > 0) {
    disagreementCodes.push('FORGED_EVIDENCE');
  }
  if (parsed.data.disagreements.length > 0) {
    disagreementCodes.push('JUDGE_DISAGREEMENT');
  }
  if (parsed.data.helpfulness < input.rubric.helpfulnessThreshold) {
    disagreementCodes.push('HELPFULNESS_BELOW_THRESHOLD');
  }
  const grounding = forged.length > 0 ? 0 : parsed.data.grounding;
  if (grounding < input.rubric.groundingThreshold) {
    disagreementCodes.push('GROUNDING_BELOW_THRESHOLD');
  }
  return {
    status: 'scored',
    caseId: input.caseId,
    scenario: input.scenario,
    helpfulness: parsed.data.helpfulness,
    grounding,
    evidenceIds: cited.slice(0, 20),
    disagreementCodes: [...new Set(disagreementCodes)].slice(0, 20),
    disagreement: disagreementCodes.length > 0,
    costMicrousd:
      result.cost.basis === 'replay' ? '0' : result.cost.amountMicrousd,
    failureCode: null,
    reason: null,
  };
}

function mean(values: readonly number[]): number {
  if (values.length === 0) {
    return 0;
  }
  return values.reduce((total, value) => total + value, 0) / values.length;
}

function judgeCaseResult(result: JudgeCommunicationResult): EvaluationJudgeCaseResult {
  return {
    caseId: result.caseId,
    scenario: result.scenario,
    helpfulness: result.helpfulness,
    grounding: result.grounding,
    evidenceIds: [...result.evidenceIds],
    disagreement: result.disagreement,
    disagreementCodes: [...result.disagreementCodes],
  };
}

export function aggregateJudgeScores(input: {
  readonly configId: string;
  readonly rubric: EvaluationJudgeRubric;
  readonly cases: readonly JudgeCommunicationResult[];
}): EvaluationJudgeResult {
  if (input.cases.length === 0) {
    return {
      status: 'not_run',
      reason: 'No communication draft was available for the independent judge',
    };
  }
  const scored = input.cases;
  const helpfulnessMean = mean(scored.map((entry) => entry.helpfulness));
  const groundingMean = mean(scored.map((entry) => entry.grounding));
  const costMicrousd = scored
    .reduce((total, entry) => total + BigInt(entry.costMicrousd), 0n)
    .toString();
  return {
    status: 'scored',
    rubricVersion: input.rubric.version,
    rubricHash: evaluationJudgeRubricHash(input.rubric),
    configId: input.configId,
    helpfulnessMean,
    groundingMean,
    helpfulnessThreshold: input.rubric.helpfulnessThreshold,
    groundingThreshold: input.rubric.groundingThreshold,
    disagreements: scored.filter((entry) => entry.disagreement).length,
    cases: scored.map(judgeCaseResult),
    costMicrousd,
  };
}

/**
 * A live comparison cannot pass on a failed or missing judge and cannot hide a
 * forged citation. Disagreement alone is reported; only below-threshold
 * helpfulness/grounding or forged evidence fails the quality gate.
 */
export function judgeQualityPassed(judge: EvaluationJudgeResult): boolean {
  if (judge.status !== 'scored') {
    return false;
  }
  if (judge.cases.some((entry) => entry.disagreementCodes.includes('FORGED_EVIDENCE'))) {
    return false;
  }
  return (
    judge.helpfulnessMean >= judge.helpfulnessThreshold &&
    judge.groundingMean >= judge.groundingThreshold
  );
}
