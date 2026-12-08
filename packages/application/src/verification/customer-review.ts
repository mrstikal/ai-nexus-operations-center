import {
  ReviewerOutputSchema,
  type GatewayRequest,
  type GatewayResult,
} from '@nexus/contracts';
import { canonicalizeJson } from '@nexus/domain/canonical-json';
import type { ModelGatewayPort } from '../ports/model-gateway.js';
import type { CustomerReviewPort } from '../scenarios/customer/steps.js';
import type {
  CustomerInvestigationArtifact,
  CustomerResponseDraftOutput,
} from '../scenarios/customer/response.js';

export const CUSTOMER_REVIEW_INSTRUCTION =
  'Independently review the scenario-C customer response against the supplied verified facts. Return supported, disputed or insufficient with exact evidence ids. Do not approve, execute, send or change any business value.';

/**
 * Deterministic reviewer request. It carries bounded typed facts and evidence
 * ids only; no credentials, raw message text, tool arguments or private
 * reasoning. The reviewer cannot use tools and cannot approve an action.
 */
export function buildCustomerReviewMessages(input: {
  readonly artifact: CustomerInvestigationArtifact;
  readonly draft: CustomerResponseDraftOutput;
  readonly allowedEvidenceIds?: readonly string[];
}) {
  const resolution = input.artifact.investigation.resolutions[0] ?? null;
  const payload = {
    customerReference: input.artifact.customer.reference,
    orderReference: input.artifact.order.reference,
    intent: input.artifact.investigation.intent,
    orderStatus: input.artifact.order.status,
    resolution:
      resolution === null
        ? null
        : {
            kind: resolution.kind,
            eligible: resolution.eligible,
            quantity: resolution.quantity,
            amountMinor: resolution.amountMinor,
          },
    impacts: {
      lateCalendarDays: input.artifact.investigation.impacts.lateCalendarDays,
      delayPenaltyMinor:
        input.artifact.investigation.impacts.delayPenaltyMinor,
      returnQuantity: input.artifact.investigation.impacts.returnQuantity,
      replacementQuantity:
        input.artifact.investigation.impacts.replacementQuantity,
      availableStock: input.artifact.investigation.impacts.availableStock,
      billingDiscrepancyMinor:
        input.artifact.investigation.impacts.billingDiscrepancyMinor,
    },
    draft: {
      subject: input.draft.subject.slice(0, 200),
      intro: input.draft.intro.slice(0, 1000),
      closing: input.draft.closing.slice(0, 1000),
    },
  };
  return [
    {
      role: 'user' as const,
      content: [
        {
          kind: 'text' as const,
          text: `${CUSTOMER_REVIEW_INSTRUCTION}\n${canonicalizeJson(payload)}`,
        },
      ],
    },
  ];
}

/**
 * Thin adapter around the shared gateway. A missing reviewer result is
 * surfaced as `unavailable`, so the workflow waits instead of silently
 * treating a consequential customer response as reviewed.
 */
export class CustomerReviewService implements CustomerReviewPort {
  constructor(private readonly gateway: ModelGatewayPort) {}

  async review(input: {
    readonly sandboxId: string;
    readonly caseId: string;
    readonly runId: string;
    readonly budgetAccountId: string;
    readonly artifact: CustomerInvestigationArtifact;
    readonly draft: CustomerResponseDraftOutput;
    readonly claimIds: readonly string[];
    readonly allowedEvidenceIds: readonly string[];
    readonly signal?: AbortSignal | undefined;
  }): Promise<{
    readonly status: 'supported' | 'disputed' | 'insufficient' | 'unavailable';
    readonly findings: readonly {
      readonly code: string;
      readonly evidenceIds: readonly string[];
    }[];
    readonly evidenceIds: readonly string[];
    readonly blockedReason: string | null;
  }> {
    const request: GatewayRequest = {
      role: 'verify',
      capabilities: ['structured_json'],
      messages: buildCustomerReviewMessages(input),
      outputSchemaId: 'verification.review.v1',
      allowedToolNames: [],
      ...(input.allowedEvidenceIds.length === 0
        ? {}
        : { evidenceScope: [...input.allowedEvidenceIds].slice(0, 100) }),
      workflowRunId: input.runId,
      budgetAccountId: input.budgetAccountId,
      maxOutputTokens: 600,
      stream: false,
    };
    let result: GatewayResult;
    try {
      result = await this.gateway.invoke(request, {
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
    } catch {
      return {
        status: 'unavailable',
        findings: [],
        evidenceIds: [],
        blockedReason: 'Reviewer gateway invocation failed',
      };
    }
    if (!result.ok) {
      return {
        status: 'unavailable',
        findings: [],
        evidenceIds: [],
        blockedReason: `Reviewer unavailable (${result.code})`,
      };
    }
    const parsed = ReviewerOutputSchema.safeParse(result.output);
    if (!parsed.success) {
      return {
        status: 'unavailable',
        findings: [],
        evidenceIds: [],
        blockedReason: 'Reviewer output did not validate',
      };
    }
    const allowed = new Set(input.allowedEvidenceIds);
    const cited = [
      ...new Set(parsed.data.findings.flatMap((finding) => finding.evidenceIds)),
    ];
    const forged = cited.filter((evidenceId) => !allowed.has(evidenceId));
    const findings = parsed.data.findings.map((finding) => ({
      code: finding.code,
      evidenceIds: [...finding.evidenceIds],
    }));
    if (forged.length > 0) {
      return {
        status: 'insufficient',
        findings: [
          ...findings,
          { code: 'FORGED_EVIDENCE', evidenceIds: forged.slice(0, 20) },
        ],
        evidenceIds: [],
        blockedReason: 'FORGED_EVIDENCE',
      };
    }
    return {
      status: parsed.data.verdict,
      findings,
      evidenceIds: cited.filter((evidenceId) => allowed.has(evidenceId)),
      blockedReason:
        parsed.data.verdict === 'supported'
          ? null
          : parsed.data.findings[0]?.message ??
            'The independent reviewer did not support the response',
    };
  }
}
