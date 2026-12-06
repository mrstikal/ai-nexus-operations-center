import type {
  HoldInvoicePayload,
  InvoiceReportSnapshot,
  MarkInvoiceReconciledPayload,
  ReconciliationReport,
} from '@nexus/contracts';

export const RECONCILIATION_WORKFLOW_NAME = 'reconciliation-v1';
export const RECONCILIATION_WORKFLOW_VERSION = 'v1';
export const RECONCILIATION_TRIGGER_EVENT = 'nexus.case.created.v1';

export interface ReconciliationDraftArtifact {
  readonly artifact: 'reconciliation_draft';
  readonly reportEvidenceId: string;
  readonly reportHash: string;
  readonly inputHash: string;
  readonly invoiceEvidenceId: string;
  readonly invoiceVersion: number;
  readonly extractionRevisionId: string | null;
  readonly extractionEvidenceIds: string[];
  readonly policyEvidenceIds: string[];
  readonly outcome: 'reconciled' | 'hold';
  readonly recommendedAction: 'mark_reconciled' | 'hold_invoice';
  readonly holdReason: HoldInvoicePayload['reason'] | null;
  readonly missingReceipt: boolean;
  readonly reviewStatus: 'supported' | 'disputed' | 'insufficient' | 'unavailable' | 'not_required';
  readonly discrepancyCount: number;
  readonly missingFields: readonly string[];
}

export interface GoodsReceiptDraftArtifact {
  readonly artifact: 'goods_receipt_draft';
  readonly receiptEvidenceId: string;
  readonly receiptHash: string;
  readonly purchaseOrderId: string;
  readonly purchaseOrderVersion: number;
  readonly deliveryNoteNumber: string;
  readonly purchaseOrderEvidenceId: string | null;
  readonly documentVersionId: string;
  readonly evidenceIds: string[];
  readonly lines: ReadonlyArray<{ readonly lineId: string; readonly quantity: number }>;
}

export interface ReconciliationProposalArtifact {
  readonly artifact: 'reconciliation_proposal';
  readonly proposalId: string;
  readonly actionRevisionId: string;
  readonly planHash: string;
  readonly actionKind: string;
  readonly itemCount: number;
}

const HOLD_REASON_BY_RULE: Readonly<Record<string, HoldInvoicePayload['reason']>> = {
  'B-IDENT-001': 'duplicate',
  'B-IDENT-002': 'duplicate',
  'B-PRICE-001': 'price_mismatch',
  'B-NET-001': 'price_mismatch',
  'B-TAX-001': 'tax_mismatch',
  'B-QTY-001': 'quantity_mismatch',
  'B-QTY-002': 'missing_receipt',
};

export function holdReasonFor(
  report: ReconciliationReport,
): HoldInvoicePayload['reason'] {
  for (const discrepancy of report.discrepancies) {
    const reason = HOLD_REASON_BY_RULE[discrepancy.ruleId];
    if (reason !== undefined) {
      return reason;
    }
  }
  return 'other';
}

export function missingReceiptOnly(report: ReconciliationReport): boolean {
  const blocking = report.discrepancies.filter(
    (entry) => entry.severity === 'blocking',
  );
  return (
    blocking.length > 0 &&
    blocking.every((entry) => entry.ruleId === 'B-QTY-002')
  );
}

export interface InvoiceMoneyAuthority {
  readonly currency: string;
  readonly netMinor: string;
  readonly taxMinor: string;
  readonly grossMinor: string;
}

export function invoiceReportSnapshot(
  report: ReconciliationReport,
  invoiceVersion: number,
  authority: InvoiceMoneyAuthority | null = null,
): InvoiceReportSnapshot | null {
  const currency = authority?.currency ?? report.currency;
  const netMinor = authority?.netMinor ?? report.totals.observedNetMinor;
  const taxMinor = authority?.taxMinor ?? report.totals.observedTaxMinor;
  const grossMinor = authority?.grossMinor ?? report.totals.observedGrossMinor;
  if (
    report.supplierId === null ||
    currency !== 'EUR' ||
    netMinor === null ||
    taxMinor === null ||
    grossMinor === null
  ) {
    return null;
  }
  return {
    supplierId: report.supplierId,
    purchaseOrderId: report.purchaseOrderId,
    invoiceVersion,
    currency: 'EUR',
    netMinor,
    taxMinor,
    grossMinor,
    lineCount: report.lines.length,
  };
}

export function reconciliationPayload(input: {
  readonly report: ReconciliationReport;
  readonly reportId: string;
  readonly reportHash: string;
  readonly invoiceId: string;
  readonly invoiceVersion: number;
  readonly authority?: InvoiceMoneyAuthority | null;
}): MarkInvoiceReconciledPayload | HoldInvoicePayload | null {
  const snapshot = invoiceReportSnapshot(
    input.report,
    input.invoiceVersion,
    input.authority ?? null,
  );
  if (snapshot === null) {
    return null;
  }
  if (input.report.outcome === 'reconciled') {
    return {
      kind: 'enterprise.mark_invoice_reconciled',
      invoiceId: input.invoiceId,
      reportId: input.reportId,
      reportHash: input.reportHash,
      report: snapshot,
    };
  }
  return {
    kind: 'enterprise.hold_invoice',
    invoiceId: input.invoiceId,
    reason: holdReasonFor(input.report),
    reportId: input.reportId,
    reportHash: input.reportHash,
    report: snapshot,
  };
}
