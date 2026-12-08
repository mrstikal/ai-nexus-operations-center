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

export interface ReconciliationReceiptReviewFacts {
  readonly receiptHash: string;
  readonly deliveryNoteNumber: string;
  readonly purchaseOrderId: string;
  readonly purchaseOrderVersion: number;
  readonly receiptLines: ReadonlyArray<{
    readonly lineId: string;
    readonly quantity: number;
  }>;
}

export function buildReceiptReviewMessages(input: {
  readonly receipt: ReconciliationReceiptReviewFacts;
  readonly allowedEvidenceIds: readonly string[];
}) {
  const payload = {
    artifact: 'delivery_note_receipt',
    receiptHash: input.receipt.receiptHash,
    deliveryNoteNumber: input.receipt.deliveryNoteNumber,
    purchaseOrderId: input.receipt.purchaseOrderId,
    purchaseOrderVersion: input.receipt.purchaseOrderVersion,
    receiptLines: input.receipt.receiptLines.slice(0, 100),
    allowedEvidenceIds: [...input.allowedEvidenceIds].slice(0, 100),
  };
  return [
    {
      role: 'user' as const,
      content: [
        {
          kind: 'text' as const,
          text: `${RECONCILIATION_REVIEW_INSTRUCTION}\n${canonicalizeJson(payload as unknown as Record<string, unknown>)}`,
        },
      ],
    },
  ];
}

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

export interface ReviewVerdict {
  readonly status:
    | 'supported'
    | 'disputed'
    | 'insufficient'
    | 'unavailable'
    | 'not_required';
  readonly findings: readonly { readonly code: string }[];
  readonly blockedReason: string | null;
}

/**
 * Live-only independent reviewer for a financial reconciliation disposition.
 * Replay compositions keep the deterministic report as authority and record a
 * truthful `not_required` review state instead of spending a model call.
 */
export class ReconciliationReviewService {
  constructor(
    private readonly gateway: ModelGatewayPort,
    private readonly isLive: (
      workflowRunId: string | null,
    ) => Promise<boolean> = async () => true,
  ) {}

  async review(input: {
    readonly report: ReconciliationReport;
    readonly reportEvidenceId: string;
    readonly allowedEvidenceIds: readonly string[];
    readonly workflowRunId: string | null;
    readonly budgetAccountId: string;
    readonly signal?: AbortSignal | undefined;
  }): Promise<ReviewVerdict> {
    return this.#reviewMessages({
      messages: buildReconciliationReviewMessages(input),
      allowedEvidenceIds: input.allowedEvidenceIds,
      workflowRunId: input.workflowRunId,
      budgetAccountId: input.budgetAccountId,
      signal: input.signal,
    });
  }

  /** A delivery-note receipt is a consequential Live branch of the same policy. */
  async reviewReceipt(input: {
    readonly receipt: ReconciliationReceiptReviewFacts;
    readonly allowedEvidenceIds: readonly string[];
    readonly workflowRunId: string | null;
    readonly budgetAccountId: string;
    readonly signal?: AbortSignal | undefined;
  }): Promise<ReviewVerdict> {
    return this.#reviewMessages({
      messages: buildReceiptReviewMessages(input),
      allowedEvidenceIds: input.allowedEvidenceIds,
      workflowRunId: input.workflowRunId,
      budgetAccountId: input.budgetAccountId,
      signal: input.signal,
    });
  }

  async #reviewMessages(input: {
    readonly messages: ReturnType<typeof buildReconciliationReviewMessages>;
    readonly allowedEvidenceIds: readonly string[];
    readonly workflowRunId: string | null;
    readonly budgetAccountId: string;
    readonly signal?: AbortSignal | undefined;
  }): Promise<ReviewVerdict> {
    if (!(await this.isLive(input.workflowRunId))) {
      return { status: 'not_required', findings: [], blockedReason: null };
    }
    const request: GatewayRequest = {
      role: 'verify',
      capabilities: ['structured_json'],
      messages: input.messages,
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
      result = await this.gateway.invoke(request, {
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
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
