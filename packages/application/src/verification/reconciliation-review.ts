import {
  ReviewerOutputSchema,
  type GatewayRequest,
  type GatewayResult,
  type ReconciliationReport,
} from '@nexus/contracts';
import { canonicalizeJson } from '@nexus/domain/canonical-json';
import type { ModelGatewayPort } from '../ports/model-gateway.js';

export const RECONCILIATION_REVIEW_INSTRUCTION =
  'Independently review the reconciliation report disposition against the supplied bounded facts. Return supported, disputed or insufficient with exact evidence ids. Do not approve, execute or change any financial value.';

export function buildReconciliationReviewMessages(input: {
  readonly report: ReconciliationReport;
  readonly allowedEvidenceIds: readonly string[];
}) {
  const payload = {
    ruleVersion: input.report.ruleVersion,
    outcome: input.report.outcome,
    supplierId: input.report.supplierId,
    purchaseOrderId: input.report.purchaseOrderId,
    totals: input.report.totals,
    discrepancies: input.report.discrepancies.slice(0, 20).map((entry) => ({
      ruleId: entry.ruleId,
      severity: entry.severity,
      message: entry.message.slice(0, 300),
    })),
    missingFields: input.report.missingFields.slice(0, 50),
    allowedEvidenceIds: [...input.allowedEvidenceIds].slice(0, 100),
  };
  return [
    {
      role: 'user' as const,
      content: [
        {
          kind: 'text' as const,
          text: `${RECONCILIATION_REVIEW_INSTRUCTION}\n${canonicalizeJson(payload)}`,
        },
      ],
    },
  ];
}

/**
 * Live-only independent reviewer for a financial reconciliation disposition.
 * Replay compositions keep the deterministic report as authority and record a
 * truthful `not_required` review state instead of spending a model call.
 */
export class ReconciliationReviewService {
  constructor(
    private readonly gateway: ModelGatewayPort,
    private readonly isLive: (workflowRunId: string | null) => boolean = () => true,
  ) {}

  async review(input: {
    readonly report: ReconciliationReport;
    readonly reportEvidenceId: string;
    readonly allowedEvidenceIds: readonly string[];
    readonly workflowRunId: string | null;
    readonly budgetAccountId: string;
  }): Promise<{
    readonly status:
      | 'supported'
      | 'disputed'
      | 'insufficient'
      | 'unavailable'
      | 'not_required';
    readonly findings: readonly { readonly code: string }[];
    readonly blockedReason: string | null;
  }> {
    if (!this.isLive(input.workflowRunId)) {
      return { status: 'not_required', findings: [], blockedReason: null };
    }
    const request: GatewayRequest = {
      role: 'verify',
      capabilities: ['structured_json'],
      messages: buildReconciliationReviewMessages(input),
      outputSchemaId: 'verification.review.v1',
      allowedToolNames: [],
      evidenceScope: [...input.allowedEvidenceIds].slice(0, 100),
      workflowRunId: input.workflowRunId,
      budgetAccountId: input.budgetAccountId,
      maxOutputTokens: 1000,
      stream: false,
    };
    let result: GatewayResult;
    try {
      result = await this.gateway.invoke(request);
    } catch {
      return {
        status: 'unavailable',
        findings: [],
        blockedReason: 'Reviewer gateway invocation failed',
      };
    }
    if (!result.ok) {
      return {
        status: 'unavailable',
        findings: [],
        blockedReason: `Reviewer unavailable (${result.code})`,
      };
    }
    const parsed = ReviewerOutputSchema.safeParse(result.output);
    if (!parsed.success) {
      return {
        status: 'unavailable',
        findings: [],
        blockedReason: 'Reviewer output did not validate',
      };
    }
    const allowed = new Set(input.allowedEvidenceIds);
    const forged = [
      ...new Set(parsed.data.findings.flatMap((finding) => finding.evidenceIds)),
    ].filter((evidenceId) => !allowed.has(evidenceId));
    if (forged.length > 0) {
      return {
        status: 'insufficient',
        findings: [
          ...parsed.data.findings.map((finding) => ({ code: finding.code })),
          { code: 'FORGED_EVIDENCE' },
        ],
        blockedReason: 'FORGED_EVIDENCE',
      };
    }
    return {
      status: parsed.data.verdict,
      findings: parsed.data.findings.map((finding) => ({ code: finding.code })),
      blockedReason:
        parsed.data.verdict === 'supported'
          ? null
          : parsed.data.findings[0]?.message ??
            'The independent reviewer did not support the disposition',
    };
  }
}
