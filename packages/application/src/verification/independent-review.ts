import {
  ReviewerOutputSchema,
  type GatewayRequest,
  type GatewayResult,
  type ReviewerFinding,
  type SupplyCalculationResult,
  type SupplyRecommendationClaim,
} from '@nexus/contracts';
import { canonicalizeJson } from '@nexus/domain/canonical-json';
import type { ModelGatewayPort } from '../ports/model-gateway.js';

export interface ReviewDraftCommunication {
  readonly recipientKind: 'supplier' | 'customer';
  readonly subject: string;
  readonly body: string;
}

export interface ReviewRecommendation {
  readonly recommendedOptionId: string | null;
  readonly optionIds: readonly string[];
  readonly claims: readonly SupplyRecommendationClaim[];
  readonly draft: ReviewDraftCommunication | null;
  readonly findings: readonly { readonly kind: string; readonly text: string }[];
  readonly uncertainties: readonly string[];
  readonly missingFields: readonly string[];
}

export interface IndependentReviewInput {
  readonly sandboxId: string;
  readonly caseId: string;
  readonly runId: string;
  readonly budgetAccountId: string;
  readonly workflowRunId: string | null;
  readonly signal?: AbortSignal | undefined;
  readonly recommendationEvidenceId: string;
  readonly calculationEvidenceId: string;
  readonly recommendation: ReviewRecommendation;
  readonly calculation: SupplyCalculationResult;
  readonly policyTexts: readonly string[];
  readonly documentFields: Readonly<Record<string, string>>;
  readonly allowedEvidenceIds: readonly string[];
}

export type IndependentReviewStatus =
  | 'supported'
  | 'disputed'
  | 'insufficient'
  | 'unavailable';

export interface IndependentReviewResult {
  readonly status: IndependentReviewStatus;
  readonly verdict: 'supported' | 'disputed' | 'insufficient' | null;
  readonly findings: readonly ReviewerFinding[];
  readonly evidenceIds: readonly string[];
  readonly blockedReason: string | null;
  readonly reviewer: {
    readonly provider: string;
    readonly model: string;
    readonly costBasis: 'estimated' | 'reported' | 'replay';
    readonly costMicrousd: string;
  } | null;
}

export interface IndependentReviewPort {
  review(input: IndependentReviewInput): Promise<IndependentReviewResult>;
}

const MAX_MESSAGE_CHARS = 16_000;
const MAX_POLICY_EXCERPTS = 4;
const MAX_POLICY_CHARS = 1_500;
const MAX_CLAIMS = 20;
const MAX_FINDINGS = 10;
const MAX_FINDING_CHARS = 500;

function boundedCalculation(calculation: SupplyCalculationResult) {
  return {
    ruleVersion: calculation.ruleVersion,
    inputHash: calculation.inputHash,
    resultHash: calculation.resultHash,
    noProcurementRequired: calculation.noProcurementRequired,
    infeasible: calculation.infeasible,
    waitingOption: {
      feasible: calculation.waitingOption.feasible,
      revisedArrivalAt: calculation.waitingOption.revisedArrivalAt,
    },
    shortages: calculation.shortages.slice(0, 50).map((shortage) => ({
      productId: shortage.productId,
      deadline: shortage.deadline,
      quantity: shortage.quantity,
    })),
    options: calculation.optionSets
      .flatMap((set) => set.options)
      .slice(0, 20)
      .map((option) => ({
        optionId: option.optionId,
        additionalCommitmentMinor: option.additionalCommitmentMinor,
        latestArrivalAt: option.latestArrivalAt,
        rank: option.rank,
        suppliers: option.suppliers.map((supplier) => supplier.supplierReference),
      })),
  };
}

function boundedRecommendation(recommendation: ReviewRecommendation) {
  return {
    recommendedOptionId: recommendation.recommendedOptionId,
    optionIds: [...recommendation.optionIds].slice(0, 20),
    claims: [...recommendation.claims].slice(0, MAX_CLAIMS),
    draft: recommendation.draft,
    findings: recommendation.findings.slice(0, MAX_FINDINGS).map((finding) => ({
      kind: finding.kind,
      text: finding.text.slice(0, MAX_FINDING_CHARS),
    })),
    uncertainties: [...recommendation.uncertainties].slice(0, 20),
    missingFields: [...recommendation.missingFields].slice(0, 50),
  };
}

/**
 * Deterministic reviewer request. The payload contains bounded typed facts and
 * evidence ids only: no credentials, raw documents, tool arguments or system
 * text from a source. The replay key therefore covers exactly this request.
 */
export function buildReviewRequest(
  input: IndependentReviewInput,
): GatewayRequest {
  const payload = {
    recommendation: boundedRecommendation(input.recommendation),
    calculation: boundedCalculation(input.calculation),
    policyExcerpts: input.policyTexts
      .slice(0, MAX_POLICY_EXCERPTS)
      .map((text) => text.slice(0, MAX_POLICY_CHARS)),
    documentFields: input.documentFields,
    allowedEvidenceIds: [...input.allowedEvidenceIds].slice(0, 100),
  };
  const text = `Independently review the supply recommendation against the supplied evidence. Return supported, disputed or insufficient with exact evidence ids. Do not approve or execute the action.\n${canonicalizeJson(payload)}`.slice(
    0,
    MAX_MESSAGE_CHARS,
  );
  return {
    role: 'verify',
    capabilities: ['structured_json'],
    messages: [{ role: 'user', content: [{ kind: 'text', text }] }],
    outputSchemaId: 'verification.review.v1',
    allowedToolNames: [],
    workflowRunId: input.workflowRunId,
    budgetAccountId: input.budgetAccountId,
    maxOutputTokens: 1000,
    stream: false,
  };
}

function reviewerFrom(result: GatewayResult) {
  return result.ok
    ? {
        provider: result.provider,
        model: result.model,
        costBasis: result.cost.basis,
        costMicrousd: result.cost.amountMicrousd,
      }
    : null;
}

function unavailable(
  code: string,
  result: GatewayResult,
): IndependentReviewResult {
  return {
    status: 'unavailable',
    verdict: null,
    findings: [],
    evidenceIds: [],
    blockedReason: code,
    reviewer: reviewerFrom(result),
  };
}

/**
 * Exactly one reviewer invocation per decision. There is no retry loop, no
 * recursive review and no fallback to a different verdict: a timeout, budget
 * failure or invalid output blocks the affected action.
 */
export class IndependentReviewService implements IndependentReviewPort {
  constructor(private readonly gateway: ModelGatewayPort) {}

  async review(input: IndependentReviewInput): Promise<IndependentReviewResult> {
    const result = await this.gateway.invoke(buildReviewRequest(input), {
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    if (!result.ok) {
      return unavailable(`REVIEWER_${result.code}`, result);
    }
    const parsed = ReviewerOutputSchema.safeParse(result.output);
    if (!parsed.success) {
      return unavailable('REVIEWER_INVALID_OUTPUT', result);
    }
    const allowed = new Set(input.allowedEvidenceIds);
    const cited = [
      ...new Set(parsed.data.findings.flatMap((finding) => finding.evidenceIds)),
    ];
    const forged = cited.filter((evidenceId) => !allowed.has(evidenceId));
    if (forged.length > 0) {
      return {
        status: 'insufficient',
        verdict: 'insufficient',
        findings: [
          {
            code: 'FORGED_EVIDENCE',
            evidenceIds: forged.slice(0, 20),
            message: 'The reviewer cited evidence outside the allowed set',
          },
        ],
        evidenceIds: [],
        blockedReason: 'FORGED_EVIDENCE',
        reviewer: reviewerFrom(result),
      };
    }
    const verdict = parsed.data.verdict;
    return {
      status: verdict,
      verdict,
      findings: parsed.data.findings,
      evidenceIds: cited.filter((evidenceId) => allowed.has(evidenceId)),
      blockedReason:
        verdict === 'supported'
          ? null
          : verdict === 'disputed'
            ? 'REVIEW_DISPUTED'
            : 'REVIEW_INSUFFICIENT',
      reviewer: reviewerFrom(result),
    };
  }
}
