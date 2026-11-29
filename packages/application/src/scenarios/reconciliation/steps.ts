import type {
  Actor,
  EnterpriseInvoice,
  EnterpriseInvoiceContextPurchaseOrder,
  EnterpriseInvoiceContextResponse,
  EnterprisePurchaseOrder,
  KnowledgeChunk,
  ReconciliationReport,
  ReconciliationSnapshot,
} from '@nexus/contracts';
import { EnterpriseInvoiceContextResponseSchema } from '@nexus/contracts';
import type { EnterpriseReadPort } from '../../ports/enterprise.js';
import type { KnowledgeRetriever } from '../../ports/knowledge.js';
import type { ProposalService } from '../../actions/proposals.js';
import type { ActionExecutor } from '../../actions/executor.js';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import { reconcileInvoice } from '@nexus/domain/reconciliation/three-way';
import type {
  StepExecution,
  WorkflowDefinition,
  WorkflowStepContext,
  WorkflowTrigger,
} from '../../workflows/definitions.js';
import {
  RECONCILIATION_TRIGGER_EVENT,
  RECONCILIATION_WORKFLOW_NAME,
  RECONCILIATION_WORKFLOW_VERSION,
  missingReceiptOnly,
  reconciliationPayload,
  type ReconciliationDraftArtifact,
  type ReconciliationProposalArtifact,
} from './report.js';

const REQUIRED_EXTRACTION_FIELDS = [
  'invoice_number',
  'purchase_order_number',
  'supplier_name',
  'currency',
  'net_amount_minor',
  'tax_amount_minor',
  'gross_amount_minor',
] as const;
const MAX_EXECUTION_POLLS = 120;
const EXTRACTION_WAIT_MS = 8_000;
const EXTRACTION_POLL_MS = 250;

export interface ReconciliationExtractionField {
  readonly value: string | null;
  readonly status: string;
  readonly evidenceId: string | null;
}

export interface ReconciliationCaseContext {
  readonly documentId: string | null;
  readonly documentVersionId: string | null;
  readonly extractionRevisionId: string | null;
  readonly extractionKind: string | null;
  readonly documentContentSha256?: string | null;
  readonly reviewRequired: boolean;
  readonly reviewReason: string | null;
  readonly fields: Readonly<Record<string, ReconciliationExtractionField>>;
}

export interface ReconciliationWorkflowStore {
  loadCaseContext(
    sandboxId: string,
    caseId: string,
  ): Promise<ReconciliationCaseContext | null>;
  ensureBudgetAccount(sandboxId: string, runId: string): Promise<string>;
  loadLatestHumanInput(
    sandboxId: string,
    caseId: string,
  ): Promise<Record<string, string> | null>;
  saveArtifact(input: {
    readonly sandboxId: string;
    readonly caseId: string;
    readonly runId: string;
    readonly kind:
      | 'enterprise_snapshot'
      | 'reconciliation_report'
      | 'policy_version'
      | 'ai_recommendation';
    readonly capturedFacts: Record<string, unknown>;
    readonly sourceRef?: {
      readonly system: 'enterprise' | 'nexus';
      readonly type: string;
      readonly id: string;
      readonly version: number;
    } | null;
    readonly requestId: string;
    readonly correlationId: string;
    readonly actor: Actor;
  }): Promise<string>;
  loadArtifact(
    sandboxId: string,
    evidenceId: string,
  ): Promise<{ readonly kind: string; readonly capturedFacts: Record<string, unknown> } | null>;
  loadRunArtifact(
    sandboxId: string,
    runId: string,
    artifact: string,
  ): Promise<Record<string, unknown> | null>;
  proposalState(
    sandboxId: string,
    proposalId: string,
  ): Promise<{ readonly status: string; readonly revisionId: string | null } | null>;
  executionStates(
    sandboxId: string,
    actionRevisionId: string,
  ): Promise<readonly string[]>;
  appendSummary(input: {
    readonly sandboxId: string;
    readonly caseId: string;
    readonly runId: string;
    readonly requestId: string;
    readonly correlationId: string;
    readonly details: Record<string, string>;
  }): Promise<void>;
}

export interface ReconciliationExtractionPort {
  extract(input: {
    readonly sandboxId: string;
    readonly documentId: string;
    readonly budgetAccountId: string;
    readonly workflowRunId: string | null;
    readonly requestId: string;
    readonly correlationId: string;
  }): Promise<unknown>;
}

export interface ReconciliationReviewPort {
  review(input: {
    readonly report: ReconciliationReport;
    readonly reportEvidenceId: string;
    readonly allowedEvidenceIds: readonly string[];
  }): Promise<{
    readonly status: 'supported' | 'disputed' | 'insufficient' | 'unavailable';
    readonly findings: readonly { readonly code: string }[];
    readonly blockedReason: string | null;
  }>;
}

export interface ReconciliationWorkflowDependencies {
  readonly store: ReconciliationWorkflowStore;
  readonly enterprise: EnterpriseReadPort;
  readonly policySource: {
    load(): Promise<{
      readonly bundle: { readonly revision: string; readonly policyId: string };
      readonly contentHash: string;
    }>;
  };
  readonly proposals: Pick<ProposalService, 'createWorkflow'>;
  readonly retriever?: KnowledgeRetriever;
  readonly reviewer?: ReconciliationReviewPort;
  readonly executor?: Pick<ActionExecutor, 'processOnce' | 'preflight'>;
  readonly extraction?: ReconciliationExtractionPort | null;
}

function output(
  value: Record<string, string | number | boolean | null>,
  evidenceRefs: readonly string[] = [],
): StepExecution {
  return { status: 'succeeded', output: value, evidenceRefs: [...evidenceRefs] };
}

function wait(
  prompt: string,
  value: Record<string, string | number | boolean | null> = {},
): StepExecution {
  return {
    status: 'waiting',
    wait: { kind: 'human_input', prompt: prompt.slice(0, 2000) },
    output: value,
    evidenceRefs: [],
  };
}

function failure(errorClass: string): StepExecution {
  return { status: 'permanent_failure', errorClass, evidenceRefs: [] };
}

function retry(errorClass: string): StepExecution {
  return { status: 'retryable_failure', errorClass, evidenceRefs: [] };
}

function deterministicUuid(value: string): string {
  const hex = canonicalJsonSha256(value);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function fieldValue(
  context: ReconciliationCaseContext,
  humanInput: Readonly<Record<string, string>>,
  field: string,
): string | null {
  const override = humanInput[field];
  if (typeof override === 'string' && override.trim() !== '') {
    return override.trim();
  }
  const extracted = context.fields[field]?.value;
  return typeof extracted === 'string' && extracted.trim() !== ''
    ? extracted.trim()
    : null;
}

function reviewBlockedPrompt(review: {
  readonly status: string;
  readonly findings: readonly { readonly code: string }[];
  readonly blockedReason: string | null;
}): string {
  const codes = review.findings
    .slice(0, 3)
    .map((finding) => finding.code)
    .join(', ');
  const reason =
    review.blockedReason === null ? '' : `: ${review.blockedReason}`;
  const detail = codes === '' ? '' : ` Findings: ${codes}.`;
  return `Independent review ${review.status}${reason}.${detail} Correct the input or request reanalysis; a failed financial check cannot be overruled.`.slice(
    0,
    2000,
  );
}

function enterpriseOptions(context: WorkflowStepContext) {
  return {
    sandboxId: context.sandboxId,
    correlationId: context.runId,
    timeoutMs: 5_000,
  };
}

function existingInvoiceSummaries(
  context: EnterpriseInvoiceContextResponse,
  documentContentSha256: string | null,
) {
  const byId = new Map<
    string,
    {
      id: string;
      supplierId: string;
      normalizedNumber: string;
      currency: string;
      contentSha256: string | null;
    }
  >();
  for (const invoice of context.identityMatches) {
    byId.set(invoice.id, {
      id: invoice.id,
      supplierId: context.supplier.id,
      normalizedNumber: invoice.normalizedNumber,
      currency: invoice.currency,
      contentSha256: null,
    });
  }
  for (const invoice of context.contentHashMatches) {
    byId.set(invoice.id, {
      id: invoice.id,
      supplierId: context.supplier.id,
      normalizedNumber: invoice.normalizedNumber,
      currency: invoice.currency,
      contentSha256: documentContentSha256,
    });
  }
  return [...byId.values()];
}

function snapshotFromContext(input: {
  readonly context: EnterpriseInvoiceContextResponse;
  readonly invoice: EnterpriseInvoice;
  readonly purchaseOrder: EnterpriseInvoiceContextPurchaseOrder;
  readonly invoiceNumber: string;
  readonly documentContentSha256: string | null;
}): ReconciliationSnapshot {
  const order = input.purchaseOrder;
  return {
    invoice: {
      supplierId: input.context.supplier.id,
      supplierReference: input.context.supplier.reference,
      invoiceNumber: input.invoiceNumber,
      currency: input.invoice.currency,
      purchaseOrderId: order.id,
      purchaseOrderReference: order.reference,
      invoiceDate: input.invoice.invoiceDate,
      documentContentSha256: input.documentContentSha256,
      netMinor: input.invoice.netMinor,
      taxMinor: input.invoice.taxMinor,
      grossMinor: input.invoice.grossMinor,
      lines: input.invoice.lines.map((line) => ({
        lineNumber: line.lineNumber,
        productId: line.product.id,
        sku: line.product.sku,
        quantity: line.quantity,
        unitPriceMinor: line.unitPriceMinor,
        netMinor: line.netMinor,
        taxRateBp: line.taxRateBp,
        taxMinor: line.taxMinor,
        grossMinor: line.grossMinor,
      })),
    },
    purchaseOrder: {
      id: order.id,
      reference: order.reference,
      version: order.version,
      supplierId: order.supplier.id,
      status: order.status,
      lines: order.lines.map((line) => ({
        lineId: line.lineId,
        lineNumber: line.lineNumber,
        productId: line.product.id,
        sku: line.product.sku,
        orderedQuantity: line.orderedQuantity,
        receivedQuantity: line.receivedQuantity,
        unitPriceMinor: line.unitPriceMinor,
        currency: 'EUR',
      })),
    },
    existingInvoices: existingInvoiceSummaries(
      input.context,
      input.documentContentSha256,
    ),
    priorInvoicedQuantities: order.lines.map((line) => ({
      productId: line.product.id,
      quantity: line.priorInvoicedQuantity,
    })),
    priorInvoicedTotalMinor: input.context.priorInvoicedTotalMinor,
  };
}

export function createReconciliationWorkflowDefinition(
  dependencies: ReconciliationWorkflowDependencies,
): WorkflowDefinition {
  const { store, enterprise, proposals } = dependencies;
  const extraction = dependencies.extraction ?? null;
  const extractionFields = REQUIRED_EXTRACTION_FIELDS;
  const validateStep: WorkflowDefinition['steps'][number] = {
    key: 'validate_extract',
    kind: 'read',
    dependsOn: [],
    maxAttempts: 2,
    timeoutMs: 20_000,
    execute: async (context) => {
      let caseContext = await store.loadCaseContext(
        context.sandboxId,
        context.caseId,
      );
      if (!caseContext || caseContext.documentId === null) {
        return wait('Attach an invoice document to this case.');
      }
      if (caseContext.extractionRevisionId === null && extraction !== null) {
        // The reconciliation workflow owns its first extraction, exactly like
        // supply-v1. Without it a launched B case would wait forever for a
        // revision that no other service creates.
        const budgetAccountId = await store.ensureBudgetAccount(
          context.sandboxId,
          context.runId,
        );
        const documentId = caseContext.documentId;
        const deadline = Date.now() + EXTRACTION_WAIT_MS;
        while (Date.now() < deadline) {
          const refreshed = await store.loadCaseContext(
            context.sandboxId,
            context.caseId,
          );
          if (refreshed !== null) {
            caseContext = refreshed;
          }
          if (caseContext.extractionRevisionId !== null) {
            break;
          }
          try {
            await extraction.extract({
              sandboxId: context.sandboxId,
              documentId,
              budgetAccountId,
              workflowRunId: context.runId,
              requestId: `${context.runId}:${context.stepKey}`,
              correlationId: context.runId,
            });
          } catch (error) {
            if (
              !(
                error instanceof Error &&
                error.name === 'DocumentExtractionNotFoundError'
              )
            ) {
              return failure('DOCUMENT_EXTRACTION_FAILED');
            }
          }
          await new Promise((resolve) => setTimeout(resolve, EXTRACTION_POLL_MS));
        }
      }
      if (caseContext.extractionRevisionId === null) {
        return wait('Wait for the invoice document extraction to produce fields.');
      }
      if (caseContext.reviewRequired) {
        return wait(
          `Review and correct the extraction before reconciliation (${caseContext.reviewReason ?? 'review required'}).`,
          { missingFields: 'review_required' },
        );
      }
      const humanInput =
        (await store.loadLatestHumanInput(context.sandboxId, context.caseId)) ??
        {};
      const values = Object.fromEntries(
        extractionFields.map((field) => [
          field,
          fieldValue(caseContext, humanInput, field),
        ]),
      );
      const missing = extractionFields.filter(
        (field) => values[field] === null,
      );
      if (missing.length > 0) {
        return wait(`Provide the extracted field(s): ${missing.join(', ')}.`, {
          missingFields: missing.join(','),
        });
      }
      return output({
        invoiceNumber: values['invoice_number'] ?? null,
        purchaseOrderReference: values['purchase_order_number'] ?? null,
        supplierName: values['supplier_name'] ?? null,
        currency: values['currency'] ?? null,
        netMinor: values['net_amount_minor'] ?? null,
        taxMinor: values['tax_amount_minor'] ?? null,
        grossMinor: values['gross_amount_minor'] ?? null,
        documentContentSha256: caseContext.documentContentSha256 ?? null,
        documentVersionId: caseContext.documentVersionId,
        extractionRevisionId: caseContext.extractionRevisionId,
      });
    },
  };

  const matchStep: WorkflowDefinition['steps'][number] = {
    key: 'match_enterprise',
    kind: 'read',
    dependsOn: ['validate_extract'],
    maxAttempts: 2,
    timeoutMs: 20_000,
    execute: async (context) => {
      const purchaseOrderReference = String(
        context.dependencies['validate_extract']?.['purchaseOrderReference'] ?? '',
      );
      const invoiceNumber = String(
        context.dependencies['validate_extract']?.['invoiceNumber'] ?? '',
      );
      const supplierName = String(
        context.dependencies['validate_extract']?.['supplierName'] ?? '',
      );
      if (purchaseOrderReference === '' || invoiceNumber === '') {
        return wait(
          'Provide an exact invoice number and purchase order reference.',
          { missingFields: 'invoice_number,purchase_order_number' },
        );
      }
      let order: EnterprisePurchaseOrder | null;
      try {
        const response = await enterprise.getPurchaseOrder(
          { identifier: purchaseOrderReference },
          enterpriseOptions(context),
        );
        order = response.purchaseOrders[0] ?? null;
      } catch {
        return retry('ENTERPRISE_READ_FAILED');
      }
      if (order === null) {
        return wait(
          `Register or correct the exact purchase order ${purchaseOrderReference}.`,
          { missingFields: 'purchase_order_number' },
        );
      }
      if (
        supplierName !== '' &&
        supplierName.trim().toLowerCase() !==
          order.supplier.name.trim().toLowerCase()
      ) {
        return wait(
          `Correct the supplier identity: the purchase order belongs to ${order.supplier.name}.`,
          { missingFields: 'supplier_name' },
        );
      }
      const documentContentSha256 =
        String(
          context.dependencies['validate_extract']?.['documentContentSha256'] ??
            '',
        ) || null;
      let invoiceContext: EnterpriseInvoiceContextResponse;
      try {
        const response = await enterprise.getInvoiceContext(
          {
            supplierId: order.supplier.id,
            invoiceNumber,
            purchaseOrderId: order.id,
            ...(documentContentSha256 === null
              ? {}
              : { documentContentSha256 }),
          },
          enterpriseOptions(context),
        );
        invoiceContext = EnterpriseInvoiceContextResponseSchema.parse(response);
      } catch {
        return retry('ENTERPRISE_READ_FAILED');
      }
      if (invoiceContext.invoice === null) {
        return wait(
          'The invoice is not registered in the enterprise system. Register the exact invoice before reconciliation.',
          { missingFields: 'invoice_registration' },
        );
      }
      const invoice = invoiceContext.invoice;
      const invoiceEvidenceId = await store.saveArtifact({
        sandboxId: context.sandboxId,
        caseId: context.caseId,
        runId: context.runId,
        kind: 'enterprise_snapshot',
        capturedFacts: {
          artifact: 'enterprise_invoice',
          invoiceId: invoice.id,
          invoiceVersion: invoice.version,
          invoiceNumber: invoice.reference,
          purchaseOrderId: order.id,
          purchaseOrderVersion: order.version,
          supplierId: order.supplier.id,
          invoice,
        },
        sourceRef: {
          system: 'enterprise',
          type: 'invoice',
          id: invoice.id,
          version: invoice.version,
        },
        requestId: context.runId,
        correlationId: context.runId,
        actor: { kind: 'workflow', id: RECONCILIATION_WORKFLOW_NAME, roles: [] },
      });
      return output(
        {
          invoiceId: invoice.id,
          invoiceVersion: invoice.version,
          purchaseOrderId: order.id,
          purchaseOrderVersion: order.version,
          supplierId: order.supplier.id,
          invoiceEvidenceId,
          invoiceNumber,
          documentContentSha256,
        },
        [invoiceEvidenceId],
      );
    },
  };

  const reconcileStep: WorkflowDefinition['steps'][number] = {
    key: 'reconcile',
    kind: 'pure',
    dependsOn: ['match_enterprise'],
    maxAttempts: 1,
    execute: async (context) => {
      const invoiceEvidenceId = String(
        context.dependencies['match_enterprise']?.['invoiceEvidenceId'] ?? '',
      );
      const invoiceId = String(
        context.dependencies['match_enterprise']?.['invoiceId'] ?? '',
      );
      const invoiceVersion = Number(
        context.dependencies['match_enterprise']?.['invoiceVersion'] ?? 0,
      );
      const purchaseOrderId = String(
        context.dependencies['match_enterprise']?.['purchaseOrderId'] ?? '',
      );
      const invoiceNumber = String(
        context.dependencies['match_enterprise']?.['invoiceNumber'] ?? '',
      );
      const documentContentSha256 =
        String(
          context.dependencies['match_enterprise']?.['documentContentSha256'] ??
            '',
        ) || null;
      const evidence = await store.loadArtifact(
        context.sandboxId,
        invoiceEvidenceId,
      );
      if (!evidence) {
        return failure('INVOICE_EVIDENCE_MISSING');
      }
      const facts = evidence.capturedFacts as {
        readonly invoice: EnterpriseInvoice;
      };
      const invoice = facts.invoice;
      let order: EnterprisePurchaseOrder | null;
      try {
        const response = await enterprise.getPurchaseOrder(
          { identifier: purchaseOrderId },
          enterpriseOptions(context),
        );
        order = response.purchaseOrders[0] ?? null;
      } catch {
        return retry('ENTERPRISE_READ_FAILED');
      }
      if (order === null) {
        return wait('The purchase order is no longer available.', {
          missingFields: 'purchase_order',
        });
      }
      let invoiceContext: EnterpriseInvoiceContextResponse;
      try {
        invoiceContext = EnterpriseInvoiceContextResponseSchema.parse(
          await enterprise.getInvoiceContext(
            {
              supplierId: order.supplier.id,
              invoiceNumber,
              purchaseOrderId: order.id,
              ...(documentContentSha256 === null
                ? {}
                : { documentContentSha256 }),
            },
            enterpriseOptions(context),
          ),
        );
      } catch {
        return retry('ENTERPRISE_READ_FAILED');
      }
      if (invoiceContext.purchaseOrder === null) {
        return wait('The purchase order context is not available.', {
          missingFields: 'purchase_order',
        });
      }
      const snapshot = snapshotFromContext({
        context: invoiceContext,
        invoice,
        purchaseOrder: invoiceContext.purchaseOrder,
        invoiceNumber,
        documentContentSha256,
      });
      const result = reconcileInvoice(snapshot);
      if (
        missingReceiptOnly(result.report) &&
        context.resumeCause !== 'human_input'
      ) {
        return wait(
          'Goods for this invoice have not been received. Post and approve the goods receipt, then resume so the invoice is reconciled against the new receipt versions.',
          { missingFields: 'goods_receipt' },
        );
      }
      const reportEvidenceId = await store.saveArtifact({
        sandboxId: context.sandboxId,
        caseId: context.caseId,
        runId: context.runId,
        kind: 'reconciliation_report',
        capturedFacts: {
          artifact: 'reconciliation_report',
          ruleVersion: result.ruleVersion,
          inputHash: result.inputHash,
          reportHash: result.reportHash,
          report: result.report,
          snapshot,
          invoiceId,
          invoiceVersion,
          purchaseOrderId: invoiceContext.purchaseOrder.id,
          purchaseOrderVersion: invoiceContext.purchaseOrder.version,
        },
        sourceRef: null,
        requestId: context.runId,
        correlationId: context.runId,
        actor: { kind: 'workflow', id: RECONCILIATION_WORKFLOW_NAME, roles: [] },
      });
      return output(
        {
          reportEvidenceId,
          reportHash: result.reportHash,
          inputHash: result.inputHash,
          outcome: result.report.outcome,
          discrepancyCount: result.report.discrepancies.length,
          invoiceId,
          invoiceVersion,
        },
        [reportEvidenceId],
      );
    },
  };

  const policyStep: WorkflowDefinition['steps'][number] = {
    key: 'retrieve_policy',
    kind: 'read',
    dependsOn: ['reconcile'],
    maxAttempts: 1,
    timeoutMs: 10_000,
    execute: async (context) => {
      const policy = await dependencies.policySource.load();
      let chunks: readonly KnowledgeChunk[] = [];
      if (dependencies.retriever) {
        try {
          const search = await dependencies.retriever.search({
            sandboxId: context.sandboxId,
            query:
              'invoice reconciliation duplicate tolerance finance approval hold no payment',
            limit: 6,
            policyId: policy.bundle.policyId,
          });
          chunks = search.chunks;
        } catch {
          chunks = [];
        }
      }
      const ids = [...new Set(chunks.map((chunk) => chunk.evidenceId))];
      return output({
        policyRevision: policy.bundle.revision,
        policyContentHash: policy.contentHash,
        policyEvidenceIds: ids.join(','),
      });
    },
  };

  const verifyStep: WorkflowDefinition['steps'][number] = {
    key: 'verify',
    kind: 'pure',
    dependsOn: ['reconcile', 'retrieve_policy'],
    maxAttempts: 1,
    execute: async (context) => {
      const reportEvidenceId = String(
        context.dependencies['reconcile']?.['reportEvidenceId'] ?? '',
      );
      const evidence = await store.loadArtifact(
        context.sandboxId,
        reportEvidenceId,
      );
      if (!evidence) {
        return failure('REPORT_EVIDENCE_MISSING');
      }
      const facts = evidence.capturedFacts as {
        readonly snapshot: ReconciliationSnapshot;
        readonly reportHash: string;
        readonly report: ReconciliationReport;
      };
      const recomputed = reconcileInvoice(facts.snapshot);
      if (
        recomputed.reportHash !== facts.reportHash ||
        recomputed.report.outcome !== facts.report.outcome
      ) {
        return failure('RECONCILIATION_CHANGED');
      }
      let reviewStatus: ReconciliationDraftArtifact['reviewStatus'] =
        'not_required';
      if (dependencies.reviewer) {
        const review = await dependencies.reviewer.review({
          report: recomputed.report,
          reportEvidenceId,
          allowedEvidenceIds: [reportEvidenceId],
        });
        reviewStatus = review.status;
        if (review.status !== 'supported') {
          return wait(reviewBlockedPrompt(review));
        }
      }
      return output({
        verified: true,
        reportHash: recomputed.reportHash,
        outcome: recomputed.report.outcome,
        reviewStatus,
      });
    },
  };

  const draftStep: WorkflowDefinition['steps'][number] = {
    key: 'compose_report',
    kind: 'pure',
    // Reads the report, invoice match and policy outputs directly; every one
    // must be a declared dependency so the runner supplies it after a resume.
    dependsOn: ['verify', 'reconcile', 'match_enterprise', 'retrieve_policy'],
    maxAttempts: 1,
    execute: async (context) => {
      try {
        const reportEvidenceId = String(
          context.dependencies['reconcile']?.['reportEvidenceId'] ?? '',
        );
        const evidence = await store.loadArtifact(
          context.sandboxId,
          reportEvidenceId,
        );
        if (!evidence) {
          return failure('REPORT_EVIDENCE_MISSING');
        }
        const facts = evidence.capturedFacts as {
          readonly report: ReconciliationReport;
          readonly reportHash: string;
          readonly inputHash: string;
          readonly invoiceId: string;
          readonly invoiceVersion: number;
        };
        const invoiceEvidenceId = String(
          context.dependencies['match_enterprise']?.['invoiceEvidenceId'] ?? '',
        );
        const policyIds = String(
          context.dependencies['retrieve_policy']?.['policyEvidenceIds'] ?? '',
        )
          .split(',')
          .filter((value) => value !== '');
        const report = facts.report;
        const recommendedAction =
          report.outcome === 'reconciled' ? 'mark_reconciled' : 'hold_invoice';
        const payload = reconciliationPayload({
          report,
          reportId: reportEvidenceId,
          reportHash: facts.reportHash,
          invoiceId: facts.invoiceId,
          invoiceVersion: facts.invoiceVersion,
        });
        const draft: ReconciliationDraftArtifact = {
          artifact: 'reconciliation_draft',
          reportEvidenceId,
          reportHash: facts.reportHash,
          inputHash: facts.inputHash,
          invoiceEvidenceId,
          invoiceVersion: facts.invoiceVersion,
          policyEvidenceIds: policyIds,
          outcome: report.outcome,
          recommendedAction,
          holdReason:
            payload?.kind === 'enterprise.hold_invoice' ? payload.reason : null,
          missingReceipt: missingReceiptOnly(report),
          reviewStatus: 'supported',
          discrepancyCount: report.discrepancies.length,
          missingFields: report.missingFields,
        };
        const draftEvidenceId = await store.saveArtifact({
          sandboxId: context.sandboxId,
          caseId: context.caseId,
          runId: context.runId,
          kind: 'ai_recommendation',
          capturedFacts: { ...draft },
          sourceRef: null,
          requestId: context.runId,
          correlationId: context.runId,
          actor: { kind: 'workflow', id: RECONCILIATION_WORKFLOW_NAME, roles: [] },
        });
        return output(
          {
            draftEvidenceId,
            reportEvidenceId,
            outcome: report.outcome,
            recommendedAction,
            reportHash: facts.reportHash,
          },
          [draftEvidenceId],
        );
      } catch {
        return failure('COMPOSE_REPORT_FAILED');
      }
    },
  };

  const proposeStep: WorkflowDefinition['steps'][number] = {
    key: 'propose',
    kind: 'external',
    dependsOn: ['compose_report'],
    maxAttempts: 1,
    execute: async (context) => {
      const proposalArtifact = await store.loadRunArtifact(
        context.sandboxId,
        context.runId,
        'reconciliation_proposal',
      );
      if (
        proposalArtifact &&
        (context.resumeCause === 'approval_completed' ||
          context.resumeCause === 'human_input')
      ) {
        const proposalId = String(proposalArtifact['proposalId'] ?? '');
        const state = await store.proposalState(context.sandboxId, proposalId);
        const revisionId =
          state?.revisionId ??
          String(proposalArtifact['actionRevisionId'] ?? '');
        if (state?.status === 'approved') {
          return output({
            proposalId,
            actionRevisionId: revisionId,
            action: 'approved',
            itemCount: 1,
          });
        }
        if (
          state?.status === 'rejected' ||
          state?.status === 'expired' ||
          state?.status === 'superseded'
        ) {
          return failure('PROPOSAL_NOT_APPROVED');
        }
        return {
          status: 'waiting',
          wait: {
            kind: 'approval',
            proposalId,
            actionRevisionId: revisionId,
          },
          output: {
            proposalId,
            actionRevisionId: revisionId,
            action: 'waiting',
            itemCount: 1,
          },
          evidenceRefs: [],
        };
      }

      const draftEvidenceId = String(
        context.dependencies['compose_report']?.['draftEvidenceId'] ?? '',
      );
      const draftArtifact = await store.loadArtifact(
        context.sandboxId,
        draftEvidenceId,
      );
      if (!draftArtifact) {
        return failure('DRAFT_MISSING');
      }
      const draft = draftArtifact.capturedFacts as unknown as ReconciliationDraftArtifact;
      const reportArtifact = await store.loadArtifact(
        context.sandboxId,
        draft.reportEvidenceId,
      );
      if (!reportArtifact) {
        return failure('REPORT_EVIDENCE_MISSING');
      }
      const reportFacts = reportArtifact.capturedFacts as {
        readonly report: ReconciliationReport;
        readonly invoiceId: string;
        readonly invoiceVersion: number;
      };
      const payload = reconciliationPayload({
        report: reportFacts.report,
        reportId: draft.reportEvidenceId,
        reportHash: draft.reportHash,
        invoiceId: reportFacts.invoiceId,
        invoiceVersion: reportFacts.invoiceVersion,
      });
      if (payload === null) {
        return wait(
          'The reconciliation report lacks bounded money facts for a finance proposal.',
          { missingFields: 'report_snapshot' },
        );
      }
      let detail;
      try {
        detail = await proposals.createWorkflow({
          caseId: context.caseId,
          items: [
            {
              target: {
                system: 'enterprise',
                type: 'invoice',
                id: reportFacts.invoiceId,
                version: reportFacts.invoiceVersion,
              },
              evidenceIds: [draft.reportEvidenceId, draft.invoiceEvidenceId],
              payload,
              dependsOn: [],
            },
          ],
          rationale:
            payload.kind === 'enterprise.mark_invoice_reconciled'
              ? `Reconcile invoice ${reportFacts.invoiceId} from deterministic report ${draft.reportHash}`
              : `Hold invoice ${reportFacts.invoiceId} from deterministic report ${draft.reportHash}`,
          idempotencyKey: deterministicUuid(
            `${context.runId}:${context.stepKey}:${draft.reportHash}`,
          ),
          actor: {
            kind: 'workflow',
            id: RECONCILIATION_WORKFLOW_NAME,
            roles: ['operator'],
          },
          requestId: context.runId,
          correlationId: context.runId,
        });
      } catch {
        return failure('PROPOSE_FAILED');
      }
      const proposal: ReconciliationProposalArtifact = {
        artifact: 'reconciliation_proposal',
        proposalId: detail.proposal.id,
        actionRevisionId: detail.revision.id,
        planHash: detail.revision.planHash,
        actionKind: payload.kind,
        itemCount: 1,
      };
      const proposalEvidenceId = await store.saveArtifact({
        sandboxId: context.sandboxId,
        caseId: context.caseId,
        runId: context.runId,
        kind: 'ai_recommendation',
        capturedFacts: { ...proposal },
        sourceRef: null,
        requestId: context.runId,
        correlationId: context.runId,
        actor: { kind: 'workflow', id: RECONCILIATION_WORKFLOW_NAME, roles: [] },
      });
      return {
        status: 'waiting',
        wait: {
          kind: 'approval',
          proposalId: detail.proposal.id,
          actionRevisionId: detail.revision.id,
        },
        output: {
          proposalId: detail.proposal.id,
          actionRevisionId: detail.revision.id,
          action: 'waiting',
          itemCount: 1,
          proposalEvidenceId,
        },
        evidenceRefs: [proposalEvidenceId],
      };
    },
  };

  const executeStep: WorkflowDefinition['steps'][number] = {
    key: 'execute',
    kind: 'read',
    dependsOn: ['propose'],
    maxAttempts: 2,
    timeoutMs: 120_000,
    execute: async (context) => {
      const proposalId = String(
        context.dependencies['propose']?.['proposalId'] ?? '',
      );
      const actionRevisionId = String(
        context.dependencies['propose']?.['actionRevisionId'] ?? '',
      );
      if (
        proposalId === '' ||
        actionRevisionId === '' ||
        dependencies.executor === undefined
      ) {
        return output({ execution: 'not_required' });
      }
      let stalled = 0;
      for (let poll = 0; poll < MAX_EXECUTION_POLLS; poll += 1) {
        const progressed = await dependencies.executor.processOnce();
        const states = await store.executionStates(
          context.sandboxId,
          actionRevisionId,
        );
        if (states.length >= 1 && states.every((state) => state === 'succeeded')) {
          return output({ execution: 'succeeded' });
        }
        if (
          states.some(
            (state) =>
              state === 'unknown' ||
              state === 'permanent_failure' ||
              state === 'cancelled' ||
              state === 'retryable_failure',
          )
        ) {
          return failure('EXECUTION_UNRESOLVED');
        }
        if (!progressed) {
          stalled += 1;
          const preflight = await dependencies.executor.preflight();
          if (preflight && !preflight.preflight.allowed) {
            return failure(`EXECUTION_BLOCKED_${preflight.preflight.reason}`);
          }
          if (stalled >= 10) {
            return retry('EXECUTION_STALLED');
          }
        } else {
          stalled = 0;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return retry('EXECUTION_PENDING');
    },
  };

  const summarizeStep: WorkflowDefinition['steps'][number] = {
    key: 'summarize',
    kind: 'pure',
    dependsOn: ['execute', 'compose_report'],
    maxAttempts: 1,
    execute: async (context) => {
      try {
        const execution = String(
          context.dependencies['execute']?.['execution'] ?? 'unknown',
        );
        const reportHash = String(
          context.dependencies['compose_report']?.['reportHash'] ?? '',
        );
        await store.appendSummary({
          sandboxId: context.sandboxId,
          caseId: context.caseId,
          runId: context.runId,
          requestId: context.runId,
          correlationId: context.runId,
          details: {
            outcome: execution,
            status: 'completed',
            action: 'reconciliation.workflow_summarized',
          },
        });
        return output({
          outcome: execution,
          status: 'completed',
          reportHash,
        });
      } catch {
        return failure('RECONCILIATION_SUMMARY_FAILED');
      }
    },
  };

  return {
    name: RECONCILIATION_WORKFLOW_NAME,
    version: RECONCILIATION_WORKFLOW_VERSION,
    activeMsLimit: 5 * 60 * 1000,
    deadlineMs: 48 * 60 * 60 * 1000,
    steps: [
      validateStep,
      matchStep,
      reconcileStep,
      policyStep,
      verifyStep,
      draftStep,
      proposeStep,
      executeStep,
      summarizeStep,
    ],
  };
}

export function createReconciliationTriggerMap(): Record<
  string,
  readonly WorkflowTrigger[]
> {
  return {
    [RECONCILIATION_TRIGGER_EVENT]: [
      {
        name: RECONCILIATION_WORKFLOW_NAME,
        version: RECONCILIATION_WORKFLOW_VERSION,
        match: (payload) => payload['scenario'] === 'reconciliation',
      },
    ],
  };
}
