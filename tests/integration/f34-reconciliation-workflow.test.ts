import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type {
  Actor,
  EnterpriseInvoice,
  EnterpriseInvoiceContextResponse,
  EnterprisePurchaseOrder,
  EnterprisePurchaseOrderResponse,
  ReconciliationReport,
  ReconciliationSnapshot,
  ActionProposalDetail,
} from '@nexus/contracts';
import { EnterpriseInvoiceContextResponseSchema } from '@nexus/contracts';
import type { EnterpriseReadPort } from '@nexus/application/ports/enterprise';
import {
  createReconciliationWorkflowDefinition,
  type ReconciliationCaseContext,
  type ReconciliationReviewPort,
  type ReconciliationWorkflowDependencies,
  type ReconciliationWorkflowStore,
} from '@nexus/application/scenarios/reconciliation/steps';
import type { WorkflowDefinition, WorkflowStepContext } from '@nexus/application/workflows/definitions';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const fixtureDirectory = path.join(root, 'fixtures/scenarios');
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const CASE_ID = '00000000-0000-4000-8000-000000000010';
const RUN_ID = '00000000-0000-4000-8000-000000000020';
const INVOICE_ID = '62000000-0000-4000-8000-000000000001';
const SUPPLIER_ID = '10000000-0000-4000-8000-000000000001';
const PO_ID = '50000000-0000-4000-8000-000000000001';
const ACTOR: Actor = { kind: 'workflow', id: 'reconciliation-v1', roles: [] };
const SUPPLIER_NAME = 'Baltic Components OU';

interface Fixture {
  readonly snapshot: ReconciliationSnapshot;
  readonly expected: {
    readonly report: ReconciliationReport;
    readonly reportHash: string;
    readonly inputHash: string;
  };
}

function fixture(name: string): Fixture {
  return JSON.parse(
    readFileSync(path.join(fixtureDirectory, name), 'utf8'),
  ) as Fixture;
}

interface StoreState {
  context: ReconciliationCaseContext | null;
  humanInput: Record<string, string> | null;
  artifacts: Map<
    string,
    { kind: string; capturedFacts: Record<string, unknown> }
  >;
  proposals: Map<string, { status: string; revisionId: string | null }>;
  executions: string[];
  summaries: Array<Record<string, string>>;
}

function memoryStore(state: StoreState): ReconciliationWorkflowStore {
  return {
    async loadCaseContext() {
      return state.context;
    },
    async ensureBudgetAccount() {
      return randomUUID();
    },
    async loadLatestHumanInput() {
      return state.humanInput;
    },
    async saveArtifact(input) {
      const id = randomUUID();
      state.artifacts.set(id, {
        kind: input.kind,
        capturedFacts: { ...input.capturedFacts },
      });
      return id;
    },
    async loadArtifact(_sandboxId, evidenceId) {
      return state.artifacts.get(evidenceId) ?? null;
    },
    async loadRunArtifact(_sandboxId, _runId, artifact) {
      for (const value of state.artifacts.values()) {
        if (value.capturedFacts['artifact'] === artifact) {
          return value.capturedFacts;
        }
      }
      return null;
    },
    async proposalState(_sandboxId, proposalId) {
      return state.proposals.get(proposalId) ?? null;
    },
    async executionStates() {
      return state.executions;
    },
    async appendSummary(input) {
      state.summaries.push(input.details);
    },
  };
}

function productSummary(productId: string, sku: string) {
  return {
    id: productId,
    sku,
    name: 'Product',
    category: 'components',
    status: 'active' as const,
    version: 1,
    createdAt: '2026-10-25T09:00:00.000Z',
    updatedAt: '2026-10-25T09:00:00.000Z',
  };
}

function supplierSummary() {
  return {
    id: SUPPLIER_ID,
    reference: 'SUP-BALTIC',
    name: SUPPLIER_NAME,
    status: 'active' as const,
    version: 1,
    createdAt: '2026-10-25T09:00:00.000Z',
    updatedAt: '2026-10-25T09:00:00.000Z',
  };
}

function invoiceFromSnapshot(snapshot: ReconciliationSnapshot): EnterpriseInvoice {
  return {
    id: INVOICE_ID,
    reference: snapshot.invoice.invoiceNumber ?? 'INV-UNKNOWN',
    normalizedNumber: 'INVUNKNOWN',
    status: 'staged',
    invoiceDate: snapshot.invoice.invoiceDate ?? '2026-11-02T09:00:00.000Z',
    currency: 'EUR',
    netMinor: snapshot.invoice.netMinor ?? '0',
    taxMinor: snapshot.invoice.taxMinor ?? '0',
    grossMinor: snapshot.invoice.grossMinor ?? '0',
    purchaseOrderId: PO_ID,
    version: 1,
    documentKeys: [],
    lines: snapshot.invoice.lines.map((line) => ({
      id: randomUUID(),
      lineNumber: line.lineNumber,
      product: productSummary(line.productId ?? SUPPLIER_ID, line.sku ?? 'SKU'),
      quantity: line.quantity ?? 0,
      unitPriceMinor: line.unitPriceMinor ?? '0',
      netMinor: line.netMinor ?? '0',
      taxRateBp: line.taxRateBp ?? 0,
      taxMinor: line.taxMinor ?? '0',
      grossMinor: line.grossMinor ?? '0',
      currency: 'EUR' as const,
      version: 1,
    })),
    createdAt: '2026-11-02T09:00:00.000Z',
    updatedAt: '2026-11-02T09:00:00.000Z',
  };
}

function orderFromSnapshot(snapshot: ReconciliationSnapshot): EnterprisePurchaseOrder {
  const po = snapshot.purchaseOrder;
  if (po === null) {
    throw new Error('fixture has no purchase order');
  }
  return {
    id: po.id,
    reference: po.reference,
    supplierReference: null,
    status: po.status,
    version: po.version,
    orderedAt: '2026-10-25T09:00:00.000Z',
    expectedAt: '2026-11-10T17:00:00.000Z',
    sourcePurchaseOrderId: null,
    sourcePurchaseOrderReference: null,
    expediteChargeMinor: '0',
    paymentTerms: 'Net 30',
    deliveryTerms: 'DAP Rotterdam',
    supplier: supplierSummary(),
    createdAt: '2026-10-25T09:00:00.000Z',
    updatedAt: '2026-10-25T09:00:00.000Z',
    lines: po.lines.map((line) => ({
      id: line.lineId,
      lineNumber: line.lineNumber,
      product: productSummary(line.productId, line.sku),
      agreementId: null,
      agreementReference: null,
      agreementVersion: null,
      orderedQuantity: line.orderedQuantity,
      receivedQuantity: line.receivedQuantity,
      unreceivedQuantity: line.orderedQuantity - line.receivedQuantity,
      unitPriceMinor: line.unitPriceMinor,
      currency: 'EUR' as const,
      confirmedArrivalAt: '2026-11-10T17:00:00.000Z',
      version: 1,
      createdAt: '2026-10-25T09:00:00.000Z',
      updatedAt: '2026-10-25T09:00:00.000Z',
    })),
  };
}

function contextPurchaseOrder(
  snapshot: ReconciliationSnapshot,
  receivedQuantity?: number,
) {
  const po = snapshot.purchaseOrder;
  if (po === null) {
    throw new Error('fixture has no purchase order');
  }
  const priorByProduct = new Map(
    snapshot.priorInvoicedQuantities.map((entry) => [
      entry.productId,
      entry.quantity,
    ]),
  );
  const candidateByProduct = new Map<string, number>();
  for (const line of snapshot.invoice.lines) {
    if (line.productId !== null && line.quantity !== null) {
      candidateByProduct.set(
        line.productId,
        (candidateByProduct.get(line.productId) ?? 0) + line.quantity,
      );
    }
  }
  return {
    id: po.id,
    reference: po.reference,
    status: po.status,
    version: po.version,
    expectedAt: '2026-11-10T17:00:00.000Z',
    supplier: supplierSummary(),
    lines: po.lines.map((line) => {
      const received = receivedQuantity ?? line.receivedQuantity;
      const prior = priorByProduct.get(line.productId) ?? 0;
      const candidate = candidateByProduct.get(line.productId) ?? 0;
      return {
        lineId: line.lineId,
        lineNumber: line.lineNumber,
        product: productSummary(line.productId, line.sku),
        orderedQuantity: line.orderedQuantity,
        receivedQuantity: received,
        unreceivedQuantity: line.orderedQuantity - received,
        unitPriceMinor: line.unitPriceMinor,
        currency: 'EUR' as const,
        confirmedArrivalAt: '2026-11-10T17:00:00.000Z',
        version: 1,
        priorInvoicedQuantity: prior,
        candidateInvoicedQuantity: candidate,
        totalInvoicedQuantity: prior + candidate,
      };
    }),
  };
}

function invoiceContext(
  snapshot: ReconciliationSnapshot,
  overrides: {
    receivedQuantity?: number;
    missingInvoice?: boolean;
    identityMatches?: boolean;
    contentHashMatches?: boolean;
  } = {},
): EnterpriseInvoiceContextResponse {
  const po = contextPurchaseOrder(snapshot, overrides.receivedQuantity);
  const invoice = invoiceFromSnapshot(snapshot);
  const summary = {
    id: INVOICE_ID,
    reference: invoice.reference,
    normalizedNumber: invoice.normalizedNumber,
    status: 'staged' as const,
    invoiceDate: invoice.invoiceDate,
    currency: 'EUR' as const,
    netMinor: invoice.netMinor,
    taxMinor: invoice.taxMinor,
    grossMinor: invoice.grossMinor,
    purchaseOrderId: PO_ID,
    version: 1,
  };
  const existingSummaries = snapshot.existingInvoices.map((existing) => ({
    ...summary,
    id: existing.id,
    reference: `INV-EXISTING-${existing.id.slice(-4)}`,
    normalizedNumber: existing.normalizedNumber,
    currency: existing.currency as 'EUR',
  }));
  const contentMatches = snapshot.existingInvoices
    .filter(
      (existing) =>
        existing.contentSha256 !== null &&
        existing.contentSha256 === snapshot.invoice.documentContentSha256,
    )
    .map((existing) => ({
      ...summary,
      id: existing.id,
      reference: `INV-EXISTING-${existing.id.slice(-4)}`,
      normalizedNumber: existing.normalizedNumber,
      currency: existing.currency as 'EUR',
    }));
  return EnterpriseInvoiceContextResponseSchema.parse({
    sandboxId: SANDBOX_ID,
    businessEffectiveAt: '2026-11-02T09:00:00.000Z',
    supplier: supplierSummary(),
    invoice: overrides.missingInvoice ? null : invoice,
    identityMatches:
      overrides.identityMatches === false ? [] : existingSummaries,
    identityMatchesTruncated: false,
    contentHashMatches: contentMatches,
    contentHashMatchesTruncated: false,
    purchaseOrder: po,
    deliveries: [],
    deliveriesTruncated: false,
    priorInvoicedTotalMinor: snapshot.priorInvoicedTotalMinor,
  });
}

function caseContext(
  snapshot: ReconciliationSnapshot,
  overrides: Partial<ReconciliationCaseContext> = {},
): ReconciliationCaseContext {
  const fields: Record<
    string,
    { value: string | null; status: string; evidenceId: string | null }
  > = {
    invoice_number: {
      value: snapshot.invoice.invoiceNumber,
      status: 'extracted',
      evidenceId: null,
    },
    purchase_order_number: {
      value: snapshot.invoice.purchaseOrderReference,
      status: 'extracted',
      evidenceId: null,
    },
    supplier_name: {
      value: SUPPLIER_NAME,
      status: 'extracted',
      evidenceId: null,
    },
    currency: { value: 'EUR', status: 'extracted', evidenceId: null },
    net_amount_minor: {
      value: snapshot.invoice.netMinor,
      status: 'extracted',
      evidenceId: null,
    },
    tax_amount_minor: {
      value: snapshot.invoice.taxMinor,
      status: 'extracted',
      evidenceId: null,
    },
    gross_amount_minor: {
      value: snapshot.invoice.grossMinor,
      status: 'extracted',
      evidenceId: null,
    },
  };
  return {
    documentId: '00000000-0000-4000-8000-000000000040',
    documentVersionId: '00000000-0000-4000-8000-000000000041',
    extractionRevisionId: '00000000-0000-4000-8000-000000000042',
    extractionKind: 'invoice',
    documentContentSha256: snapshot.invoice.documentContentSha256,
    reviewRequired: false,
    reviewReason: null,
    fields,
    ...overrides,
  };
}

function dependencies(
  store: ReconciliationWorkflowStore,
  enterprise: EnterpriseReadPort,
  overrides: Partial<ReconciliationWorkflowDependencies> = {},
): ReconciliationWorkflowDependencies {
  return {
    store,
    enterprise,
    policySource: {
      async load() {
        return {
          bundle: { revision: 'northstar-v1', policyId: 'northstar' },
          contentHash: 'a'.repeat(64),
        };
      },
    },
    reviewer: {
      async review() {
        return { status: 'supported' as const, findings: [], blockedReason: null };
      },
      async reviewReceipt() {
        return { status: 'supported' as const, findings: [], blockedReason: null };
      },
    },
    proposals: {
      async createWorkflow(input): Promise<ActionProposalDetail> {
        const proposalId = randomUUID();
        const revisionId = randomUUID();
        return {
          proposal: {
            id: proposalId,
            caseId: input.caseId,
            sandboxId: SANDBOX_ID,
            currentRevisionId: revisionId,
            status: 'pending_approval',
            createdAt: '2026-11-02T09:00:00.000Z',
            updatedAt: '2026-11-02T09:00:00.000Z',
          },
          revision: {
            id: revisionId,
            proposalId,
            revisionNumber: 1,
            planHash: canonicalJsonSha256(input.items),
            state: 'pending_approval',
            items: [],
            requiredRoles: ['approver_finance'],
            policyRevision: 'northstar-v1',
            policyContentHash: 'a'.repeat(64),
            aggregateImpact: null,
            createdBy: ACTOR,
            createdAt: '2026-11-02T09:00:00.000Z',
            expiresAt: '2026-11-03T09:00:00.000Z',
          },
        };
      },
    },
    ...overrides,
  };
}

function enterprisePort(
  contexts: EnterpriseInvoiceContextResponse[],
  orders: EnterprisePurchaseOrder[],
): EnterpriseReadPort {
  return {
    async getPurchaseOrder(input: { identifier: string }) {
      const order = orders.find(
        (candidate) =>
          candidate.id === input.identifier ||
          candidate.reference === input.identifier,
      );
      return {
        sandboxId: SANDBOX_ID,
        businessEffectiveAt: '2026-11-02T09:00:00.000Z',
        purchaseOrders: order ? [order] : [],
      } as EnterprisePurchaseOrderResponse;
    },
    async getInvoiceContext() {
      const context = contexts.length > 1 ? contexts.shift() : contexts[0];
      if (!context) {
        throw new Error('No scripted invoice context left');
      }
      return context;
    },
  } as unknown as EnterpriseReadPort;
}

function stepContext(
  key: string,
  dependenciesOutput: Record<string, Record<string, string | number | boolean | null>>,
  resumeCause: WorkflowStepContext['resumeCause'] = null,
): WorkflowStepContext {
  return {
    runId: RUN_ID,
    sandboxId: SANDBOX_ID,
    caseId: CASE_ID,
    stepKey: key,
    attempt: 1,
    inputHash: 'input',
    resumeCause,
    ingress: {},
    dependencies: dependenciesOutput,
  };
}

async function runUntil(
  definition: WorkflowDefinition,
  keys: readonly string[],
  outputs: Record<string, Record<string, string | number | boolean | null>>,
  executeContext: (key: string) => WorkflowStepContext,
) {
  for (const key of keys) {
    const step = definition.steps.find((candidate) => candidate.key === key);
    if (!step) {
      throw new Error(`Missing step ${key}`);
    }
    const result = await step.execute(executeContext(key));
    outputs[key] = result.output ?? {};
    if (result.status !== 'succeeded') {
      return { key, result };
    }
  }
  return { key: null, result: null };
}

describe('F34 reconciliation-v1 workflow', () => {
  it('reconciles an exact invoice into a finance proposal, executes once and summarizes', async () => {
    const state: StoreState = {
      context: caseContext(fixture('b-exact.json').snapshot),
      humanInput: null,
      artifacts: new Map(),
      proposals: new Map(),
      executions: [],
      summaries: [],
    };
    const store = memoryStore(state);
    const snapshot = fixture('b-exact.json').snapshot;
    const order = orderFromSnapshot(snapshot);
    const created: Array<Parameters<ReconciliationWorkflowDependencies['proposals']['createWorkflow']>[0]> = [];
    let executed = 0;
    const deps = dependencies(store, enterprisePort([invoiceContext(snapshot)], [order]), {
      proposals: {
        async createWorkflow(input) {
          created.push(input);
          const proposalId = randomUUID();
          const revisionId = randomUUID();
          state.proposals.set(proposalId, {
            status: 'pending_approval',
            revisionId,
          });
          return {
            proposal: {
              id: proposalId,
              caseId: input.caseId,
              sandboxId: SANDBOX_ID,
              currentRevisionId: revisionId,
              status: 'pending_approval',
              createdAt: '2026-11-02T09:00:00.000Z',
              updatedAt: '2026-11-02T09:00:00.000Z',
            },
            revision: {
              id: revisionId,
              proposalId,
              revisionNumber: 1,
              planHash: 'f'.repeat(64),
              state: 'pending_approval',
              items: [],
              requiredRoles: ['approver_finance'],
              policyRevision: 'northstar-v1',
              policyContentHash: 'a'.repeat(64),
              aggregateImpact: null,
              createdBy: ACTOR,
              createdAt: '2026-11-02T09:00:00.000Z',
              expiresAt: '2026-11-03T09:00:00.000Z',
            },
          };
        },
      },
      executor: {
        async processOnce() {
          executed += 1;
          state.executions = ['succeeded'];
          return true;
        },
        async preflight() {
          return null;
        },
      },
    });
    const definition = createReconciliationWorkflowDefinition(deps);
    const outputs: Record<string, Record<string, string | number | boolean | null>> = {};
    const first = await runUntil(
      definition,
      [
        'validate_extract',
        'match_enterprise',
        'reconcile',
        'retrieve_policy',
        'verify',
        'compose_report',
        'propose',
      ],
      outputs,
      (key) => stepContext(key, outputs),
    );
    expect(first.result?.status).toBe('waiting');
    expect(first.key).toBe('propose');
    expect(created).toHaveLength(1);
    expect(created[0]?.items[0]?.payload.kind).toBe(
      'enterprise.mark_invoice_reconciled',
    );
    const reportArtifact = [...state.artifacts.values()].find(
      (artifact) => artifact.kind === 'reconciliation_report',
    );
    expect(reportArtifact?.capturedFacts['reportHash']).toMatch(/^[a-f0-9]{64}$/);

    const proposalId = String(outputs['propose']?.['proposalId'] ?? '');
    state.proposals.set(proposalId, {
      status: 'approved',
      revisionId: String(outputs['propose']?.['actionRevisionId'] ?? ''),
    });
    const resumed = await stepContext('propose', outputs, 'approval_completed');
    const proposeStep = definition.steps.find((step) => step.key === 'propose')!;
    const approved = await proposeStep.execute(resumed);
    expect(approved.status).toBe('succeeded');
    outputs['propose'] = approved.output ?? {};

    const executedStep = await runUntil(
      definition,
      ['execute', 'summarize'],
      outputs,
      (key) => stepContext(key, outputs),
    );
    expect(executedStep.key).toBeNull();
    expect(executed).toBe(1);
    expect(state.summaries.at(-1)?.['outcome']).toBe('succeeded');
    expect(state.summaries.at(-1)?.['status']).toBe('completed');
    // The audit-detail allowlist cannot carry a report hash; the hash stays in
    // the compose_report output and the persisted report evidence instead.
    expect(state.summaries.at(-1)?.['reportHash']).toBeUndefined();
  });

  it('proposes a hold with the duplicate reason and never posts a new invoice', async () => {
    const state: StoreState = {
      context: caseContext(fixture('b-price-mismatch.json').snapshot),
      humanInput: null,
      artifacts: new Map(),
      proposals: new Map(),
      executions: [],
      summaries: [],
    };
    const store = memoryStore(state);
    const snapshot = fixture('b-price-mismatch.json').snapshot;
    const order = orderFromSnapshot(snapshot);
    const created: string[] = [];
    const deps = dependencies(store, enterprisePort([invoiceContext(snapshot)], [order]), {
      proposals: {
        async createWorkflow(input) {
          created.push(input.items[0]!.payload.kind);
          const proposalId = randomUUID();
          const revisionId = randomUUID();
          state.proposals.set(proposalId, { status: 'pending_approval', revisionId });
          return {
            proposal: {
              id: proposalId,
              caseId: input.caseId,
              sandboxId: SANDBOX_ID,
              currentRevisionId: revisionId,
              status: 'pending_approval',
              createdAt: '2026-11-02T09:00:00.000Z',
              updatedAt: '2026-11-02T09:00:00.000Z',
            },
            revision: {
              id: revisionId,
              proposalId,
              revisionNumber: 1,
              planHash: 'f'.repeat(64),
              state: 'pending_approval',
              items: [],
              requiredRoles: ['approver_finance'],
              policyRevision: 'northstar-v1',
              policyContentHash: 'a'.repeat(64),
              aggregateImpact: null,
              createdBy: ACTOR,
              createdAt: '2026-11-02T09:00:00.000Z',
              expiresAt: '2026-11-03T09:00:00.000Z',
            },
          };
        },
      },
    });
    const definition = createReconciliationWorkflowDefinition(deps);
    const outputs: Record<string, Record<string, string | number | boolean | null>> = {};
    const result = await runUntil(
      definition,
      [
        'validate_extract',
        'match_enterprise',
        'reconcile',
        'retrieve_policy',
        'verify',
        'compose_report',
        'propose',
      ],
      outputs,
      (key) => stepContext(key, outputs),
    );
    expect(result.result?.status).toBe('waiting');
    expect(created).toEqual(['enterprise.hold_invoice']);
    const reportArtifact = [...state.artifacts.values()].find(
      (artifact) => artifact.kind === 'reconciliation_report',
    ) as unknown as { capturedFacts: { report: ReconciliationReport } };
    expect(reportArtifact.capturedFacts.report.discrepancies[0]?.ruleId).toBe(
      'B-PRICE-001',
    );
  });

  it('waits for a goods receipt, then re-reads receipts on resume and reconciles', async () => {
    const state: StoreState = {
      context: caseContext(fixture('b-missing-receipt.json').snapshot),
      humanInput: null,
      artifacts: new Map(),
      proposals: new Map(),
      executions: [],
      summaries: [],
    };
    const store = memoryStore(state);
    const snapshot = fixture('b-missing-receipt.json').snapshot;
    const order = orderFromSnapshot(snapshot);
    const contexts = [
      invoiceContext(snapshot),
      invoiceContext(snapshot),
      invoiceContext(snapshot, { receivedQuantity: 100 }),
    ];
    let proposals = 0;
    const deps = dependencies(store, enterprisePort(contexts, [order]), {
      proposals: {
        async createWorkflow(input) {
          proposals += 1;
          const proposalId = randomUUID();
          const revisionId = randomUUID();
          state.proposals.set(proposalId, { status: 'pending_approval', revisionId });
          return {
            proposal: {
              id: proposalId,
              caseId: input.caseId,
              sandboxId: SANDBOX_ID,
              currentRevisionId: revisionId,
              status: 'pending_approval',
              createdAt: '2026-11-02T09:00:00.000Z',
              updatedAt: '2026-11-02T09:00:00.000Z',
            },
            revision: {
              id: revisionId,
              proposalId,
              revisionNumber: 1,
              planHash: 'f'.repeat(64),
              state: 'pending_approval',
              items: [],
              requiredRoles: ['approver_finance'],
              policyRevision: 'northstar-v1',
              policyContentHash: 'a'.repeat(64),
              aggregateImpact: null,
              createdBy: ACTOR,
              createdAt: '2026-11-02T09:00:00.000Z',
              expiresAt: '2026-11-03T09:00:00.000Z',
            },
          };
        },
      },
    });
    const definition = createReconciliationWorkflowDefinition(deps);
    const outputs: Record<string, Record<string, string | number | boolean | null>> = {};
    const waiting = await runUntil(
      definition,
      ['validate_extract', 'match_enterprise', 'reconcile'],
      outputs,
      (key) => stepContext(key, outputs),
    );
    expect(waiting.key).toBe('reconcile');
    expect(waiting.result?.status).toBe('waiting');
    expect(proposals).toBe(0);

    const reconcileStep = definition.steps.find((step) => step.key === 'reconcile')!;
    const resumed = await reconcileStep.execute(
      stepContext('reconcile', outputs, 'human_input'),
    );
    expect(resumed.status).toBe('succeeded');
    outputs['reconcile'] = resumed.output ?? {};
    const afterResume = await runUntil(
      definition,
      ['retrieve_policy', 'verify', 'compose_report', 'propose'],
      outputs,
      (key) => stepContext(key, outputs),
    );
    expect(afterResume.result?.status).toBe('waiting');
    expect(proposals).toBe(1);
  });

  it('waits for missing extraction fields and for a review-required correction, then resumes', async () => {
    const snapshot = fixture('b-exact.json').snapshot;
    const order = orderFromSnapshot(snapshot);
    const state: StoreState = {
      context: caseContext(snapshot, { reviewRequired: true, reviewReason: 'low confidence' }),
      humanInput: null,
      artifacts: new Map(),
      proposals: new Map(),
      executions: [],
      summaries: [],
    };
    const definition = createReconciliationWorkflowDefinition(
      dependencies(memoryStore(state), enterprisePort([invoiceContext(snapshot)], [order])),
    );
    const validate = definition.steps.find((step) => step.key === 'validate_extract')!;
    const reviewWait = await validate.execute(stepContext('validate_extract', {}));
    expect(reviewWait.status).toBe('waiting');
    if (reviewWait.status !== 'waiting') {
      throw new Error('unreachable');
    }
    expect(reviewWait.wait.kind).toBe('human_input');
    expect(reviewWait.output?.['missingFields']).toBe('review_required');

    state.context = caseContext(snapshot);
    state.humanInput = { invoice_number: snapshot.invoice.invoiceNumber ?? '' };
    const resumed = await validate.execute(stepContext('validate_extract', {}));
    expect(resumed.status).toBe('succeeded');
  });

  it('posts a goods receipt from a staged delivery note after approval', async () => {
    const snapshot = fixture('b-missing-receipt.json').snapshot;
    const po = snapshot.purchaseOrder!;
    const deliveryLine = po.lines[0]!;
    const context = caseContext(snapshot, {
      extractionKind: 'delivery_note',
      fields: {
        delivery_note_number: {
          value: 'DN-2026-001',
          status: 'extracted',
          evidenceId: '00000000-0000-4000-8000-000000000061',
        },
        purchase_order_number: {
          value: snapshot.invoice.purchaseOrderReference,
          status: 'extracted',
          evidenceId: '00000000-0000-4000-8000-000000000062',
        },
        supplier_name: {
          value: SUPPLIER_NAME,
          status: 'extracted',
          evidenceId: '00000000-0000-4000-8000-000000000063',
        },
      },
    });
    const state: StoreState = {
      context,
      humanInput: null,
      artifacts: new Map(),
      proposals: new Map(),
      executions: [],
      summaries: [],
    };
    const store = memoryStore(state);
    const order = orderFromSnapshot(snapshot);
    const baseContext = invoiceContext(snapshot);
    const deliveryContext = EnterpriseInvoiceContextResponseSchema.parse({
      ...baseContext,
      invoice: null,
      deliveries: [
        {
          id: '65000000-0000-4000-8000-000000000001',
          reference: 'DN-2026-001',
          status: 'staged',
          deliveryDate: '2026-11-02T09:00:00.000Z',
          documentKeySha256: null,
          purchaseOrderId: po.id,
          version: 1,
          lines: [
            {
              id: '66000000-0000-4000-8000-000000000001',
              lineNumber: 1,
              product: productSummary(deliveryLine.productId, deliveryLine.sku),
              quantity: 60,
              version: 1,
            },
          ],
          createdAt: '2026-11-02T09:00:00.000Z',
          updatedAt: '2026-11-02T09:00:00.000Z',
        },
      ],
      deliveriesTruncated: false,
    });
    const created: Array<
      Parameters<ReconciliationWorkflowDependencies['proposals']['createWorkflow']>[0]
    > = [];
    const definition = createReconciliationWorkflowDefinition(
      dependencies(
        store,
        enterprisePort([deliveryContext], [order]),
        {
          proposals: {
            async createWorkflow(input): Promise<ActionProposalDetail> {
              created.push(input);
              return {
                proposal: {
                  id: randomUUID(),
                  caseId: input.caseId,
                  sandboxId: SANDBOX_ID,
                  currentRevisionId: randomUUID(),
                  status: 'pending_approval',
                  createdAt: '2026-11-02T09:00:00.000Z',
                  updatedAt: '2026-11-02T09:00:00.000Z',
                },
                revision: {
                  id: randomUUID(),
                  proposalId: randomUUID(),
                  revisionNumber: 1,
                  planHash: canonicalJsonSha256(input.items),
                  state: 'pending_approval',
                  items: [],
                  requiredRoles: ['approver_finance'],
                  policyRevision: 'northstar-v1',
                  policyContentHash: 'a'.repeat(64),
                  aggregateImpact: null,
                  createdBy: ACTOR,
                  createdAt: '2026-11-02T09:00:00.000Z',
                  expiresAt: '2026-11-03T09:00:00.000Z',
                },
              };
            },
          },
        },
      ),
    );
    const outputs: Record<
      string,
      Record<string, string | number | boolean | null>
    > = {};
    const run = await runUntil(
      definition,
      [
        'validate_extract',
        'match_enterprise',
        'reconcile',
        'retrieve_policy',
        'verify',
        'compose_report',
        'propose',
      ],
      outputs,
      (key) => stepContext(key, outputs),
    );
    expect(run.key).toBe('propose');
    expect(run.result?.status).toBe('waiting');
    expect(created).toHaveLength(1);
    const item = created[0]!.items[0]!;
    expect(item.payload).toMatchObject({
      kind: 'enterprise.post_goods_receipt',
      purchaseOrderId: po.id,
      deliveryReference: 'DN-2026-001',
      lines: [{ lineId: deliveryLine.lineId, quantity: 60 }],
    });
    expect(item.target).toMatchObject({
      type: 'purchase_order',
      id: po.id,
    });
    expect(item.evidenceIds).toContain(
      '00000000-0000-4000-8000-000000000061',
    );
    expect(item.evidenceIds).toContain(
      String(outputs['match_enterprise']?.['purchaseOrderEvidenceId'] ?? ''),
    );
    expect(outputs['propose']?.['action']).toBe('waiting');
  });

  it('uses extracted document amounts for the financial comparison', async () => {
    const snapshot = fixture('b-exact.json').snapshot;
    const baseContext = caseContext(snapshot);
    const context: ReconciliationCaseContext = {
      ...baseContext,
      fields: {
        ...baseContext.fields,
        net_amount_minor: {
          value: String(Number(snapshot.invoice.netMinor) + 5_000),
          status: 'extracted',
          evidenceId: '00000000-0000-4000-8000-000000000051',
        },
      },
    };
    const state: StoreState = {
      context,
      humanInput: null,
      artifacts: new Map(),
      proposals: new Map(),
      executions: [],
      summaries: [],
    };
    const store = memoryStore(state);
    const order = orderFromSnapshot(snapshot);
    const created: Array<
      Parameters<ReconciliationWorkflowDependencies['proposals']['createWorkflow']>[0]
    > = [];
    const definition = createReconciliationWorkflowDefinition(
      dependencies(store, enterprisePort([invoiceContext(snapshot)], [order]), {
        proposals: {
          async createWorkflow(input): Promise<ActionProposalDetail> {
            created.push(input);
            return {
              proposal: {
                id: randomUUID(),
                caseId: input.caseId,
                sandboxId: SANDBOX_ID,
                currentRevisionId: randomUUID(),
                status: 'pending_approval',
                createdAt: '2026-11-02T09:00:00.000Z',
                updatedAt: '2026-11-02T09:00:00.000Z',
              },
              revision: {
                id: randomUUID(),
                proposalId: randomUUID(),
                revisionNumber: 1,
                planHash: canonicalJsonSha256(input.items),
                state: 'pending_approval',
                items: [],
                requiredRoles: ['approver_finance'],
                policyRevision: 'northstar-v1',
                policyContentHash: 'a'.repeat(64),
                aggregateImpact: null,
                createdBy: ACTOR,
                createdAt: '2026-11-02T09:00:00.000Z',
                expiresAt: '2026-11-03T09:00:00.000Z',
              },
            };
          },
        },
      }),
    );
    const outputs: Record<
      string,
      Record<string, string | number | boolean | null>
    > = {};
    const run = await runUntil(
      definition,
      [
        'validate_extract',
        'match_enterprise',
        'reconcile',
        'retrieve_policy',
        'verify',
        'compose_report',
        'propose',
      ],
      outputs,
      (key) => stepContext(key, outputs),
    );
    expect(run.key).toBe('propose');
    expect(run.result?.status).toBe('waiting');
    const reportId = String(outputs['reconcile']?.['reportEvidenceId'] ?? '');
    const report = state.artifacts.get(reportId)?.capturedFacts as {
      report?: { outcome?: string; discrepancies?: Array<{ ruleId: string }> };
    };
    expect(report.report?.outcome).toBe('hold');
    expect(report.report?.discrepancies?.map((entry) => entry.ruleId)).toContain(
      'B-NET-001',
    );
    const payload = created[0]!.items[0]!.payload as {
      report: { netMinor: string; taxMinor: string; grossMinor: string };
    };
    expect(payload.report).toMatchObject({
      netMinor: snapshot.invoice.netMinor,
      taxMinor: snapshot.invoice.taxMinor,
      grossMinor: snapshot.invoice.grossMinor,
    });
  });

  it('blocks a disputed independent review and never proposes', async () => {
    const snapshot = fixture('b-exact.json').snapshot;
    const order = orderFromSnapshot(snapshot);
    const state: StoreState = {
      context: caseContext(snapshot),
      humanInput: null,
      artifacts: new Map(),
      proposals: new Map(),
      executions: [],
      summaries: [],
    };
    const reviewer: ReconciliationReviewPort = {
      async review() {
        return { status: 'disputed', findings: [{ code: 'DISPUTED_TOTAL' }], blockedReason: 'totals differ' };
      },
    };
    let proposals = 0;
    const definition = createReconciliationWorkflowDefinition(
      dependencies(memoryStore(state), enterprisePort([invoiceContext(snapshot)], [order]), {
        reviewer,
        proposals: {
          async createWorkflow() {
            proposals += 1;
            throw new Error('must not propose');
          },
        },
      }),
    );
    const outputs: Record<string, Record<string, string | number | boolean | null>> = {};
    const result = await runUntil(
      definition,
      ['validate_extract', 'match_enterprise', 'reconcile', 'retrieve_policy', 'verify'],
      outputs,
      (key) => stepContext(key, outputs),
    );
    expect(result.key).toBe('verify');
    expect(result.result?.status).toBe('waiting');
    expect(proposals).toBe(0);
  });

  it('proposes mark for a tolerance-boundary invoice and hold for a duplicate without reposting', async () => {
    const cases: Array<[string, string, string | null]> = [
      ['b-tolerance-boundary.json', 'enterprise.mark_invoice_reconciled', null],
      ['b-duplicate-identity.json', 'enterprise.hold_invoice', 'duplicate'],
    ];
    for (const [name, kind, reason] of cases) {
      const snapshot = fixture(name).snapshot;
      const order = orderFromSnapshot(snapshot);
      const state: StoreState = {
        context: caseContext(snapshot),
        humanInput: null,
        artifacts: new Map(),
        proposals: new Map(),
        executions: [],
        summaries: [],
      };
      const payloads: Array<{ kind: string; reason?: string }> = [];
      const definition = createReconciliationWorkflowDefinition(
        dependencies(memoryStore(state), enterprisePort([invoiceContext(snapshot)], [order]), {
          proposals: {
            async createWorkflow(input) {
              payloads.push(input.items[0]!.payload);
              const proposalId = randomUUID();
              const revisionId = randomUUID();
              state.proposals.set(proposalId, { status: 'pending_approval', revisionId });
              return {
                proposal: {
                  id: proposalId,
                  caseId: input.caseId,
                  sandboxId: SANDBOX_ID,
                  currentRevisionId: revisionId,
                  status: 'pending_approval',
                  createdAt: '2026-11-02T09:00:00.000Z',
                  updatedAt: '2026-11-02T09:00:00.000Z',
                },
                revision: {
                  id: revisionId,
                  proposalId,
                  revisionNumber: 1,
                  planHash: 'f'.repeat(64),
                  state: 'pending_approval',
                  items: [],
                  requiredRoles: ['approver_finance'],
                  policyRevision: 'northstar-v1',
                  policyContentHash: 'a'.repeat(64),
                  aggregateImpact: null,
                  createdBy: ACTOR,
                  createdAt: '2026-11-02T09:00:00.000Z',
                  expiresAt: '2026-11-03T09:00:00.000Z',
                },
              };
            },
          },
        }),
      );
      const outputs: Record<string, Record<string, string | number | boolean | null>> = {};
      const result = await runUntil(
        definition,
        [
          'validate_extract',
          'match_enterprise',
          'reconcile',
          'retrieve_policy',
          'verify',
          'compose_report',
          'propose',
        ],
        outputs,
        (key) => stepContext(key, outputs),
      );
      expect(result.result?.status, name).toBe('waiting');
      expect(payloads.length, name).toBe(1);
      expect(payloads[0]?.kind, name).toBe(kind);
      if (reason !== null) {
        expect(
          (payloads[0] as { reason?: string }).reason,
          name,
        ).toBe(reason);
      }
    }
  });

  it('does not execute after finance rejection and records the rejected outcome', async () => {
    const snapshot = fixture('b-exact.json').snapshot;
    const order = orderFromSnapshot(snapshot);
    const state: StoreState = {
      context: caseContext(snapshot),
      humanInput: null,
      artifacts: new Map(),
      proposals: new Map(),
      executions: [],
      summaries: [],
    };
    let executed = 0;
    const definition = createReconciliationWorkflowDefinition(
      dependencies(memoryStore(state), enterprisePort([invoiceContext(snapshot)], [order]), {
        executor: {
          async processOnce() {
            executed += 1;
            return true;
          },
          async preflight() {
            return null;
          },
        },
      }),
    );
    const outputs: Record<string, Record<string, string | number | boolean | null>> = {};
    await runUntil(
      definition,
      [
        'validate_extract',
        'match_enterprise',
        'reconcile',
        'retrieve_policy',
        'verify',
        'compose_report',
        'propose',
      ],
      outputs,
      (key) => stepContext(key, outputs),
    );
    const proposalId = String(outputs['propose']?.['proposalId'] ?? '');
    const propose = definition.steps.find((step) => step.key === 'propose')!;
    const editedRevisionId = randomUUID();
    state.proposals.set(proposalId, {
      status: 'pending_approval',
      revisionId: editedRevisionId,
    });
    const edited = await propose.execute(
      stepContext('propose', outputs, 'approval_completed'),
    );
    expect(edited.status).toBe('waiting');
    expect(edited.status === 'waiting' ? edited.output?.['actionRevisionId'] : null).toBe(
      editedRevisionId,
    );
    state.proposals.set(proposalId, {
      status: 'rejected',
      revisionId: editedRevisionId,
    });
    const rejected = await propose.execute(
      stepContext('propose', outputs, 'approval_completed'),
    );
    expect(rejected.status).toBe('permanent_failure');
    expect(executed).toBe(0);
  });

  it('surfaces an uncertain execution as unresolved without a second proposal', async () => {
    const snapshot = fixture('b-exact.json').snapshot;
    const order = orderFromSnapshot(snapshot);
    const state: StoreState = {
      context: caseContext(snapshot),
      humanInput: null,
      artifacts: new Map(),
      proposals: new Map(),
      executions: [],
      summaries: [],
    };
    let proposals = 0;
    const definition = createReconciliationWorkflowDefinition(
      dependencies(memoryStore(state), enterprisePort([invoiceContext(snapshot)], [order]), {
        proposals: {
          async createWorkflow(input) {
            proposals += 1;
            const proposalId = randomUUID();
            const revisionId = randomUUID();
            state.proposals.set(proposalId, { status: 'pending_approval', revisionId });
            return {
              proposal: {
                id: proposalId,
                caseId: input.caseId,
                sandboxId: SANDBOX_ID,
                currentRevisionId: revisionId,
                status: 'pending_approval',
                createdAt: '2026-11-02T09:00:00.000Z',
                updatedAt: '2026-11-02T09:00:00.000Z',
              },
              revision: {
                id: revisionId,
                proposalId,
                revisionNumber: 1,
                planHash: 'f'.repeat(64),
                state: 'pending_approval',
                items: [],
                requiredRoles: ['approver_finance'],
                policyRevision: 'northstar-v1',
                policyContentHash: 'a'.repeat(64),
                aggregateImpact: null,
                createdBy: ACTOR,
                createdAt: '2026-11-02T09:00:00.000Z',
                expiresAt: '2026-11-03T09:00:00.000Z',
              },
            };
          },
        },
        executor: {
          async processOnce() {
            state.executions = ['unknown'];
            return true;
          },
          async preflight() {
            return null;
          },
        },
      }),
    );
    const outputs: Record<string, Record<string, string | number | boolean | null>> = {};
    await runUntil(
      definition,
      [
        'validate_extract',
        'match_enterprise',
        'reconcile',
        'retrieve_policy',
        'verify',
        'compose_report',
        'propose',
      ],
      outputs,
      (key) => stepContext(key, outputs),
    );
    const proposalId = String(outputs['propose']?.['proposalId'] ?? '');
    state.proposals.set(proposalId, {
      status: 'approved',
      revisionId: String(outputs['propose']?.['actionRevisionId'] ?? ''),
    });
    const proposed = await definition.steps
      .find((step) => step.key === 'propose')!
      .execute(stepContext('propose', outputs, 'approval_completed'));
    outputs['propose'] = proposed.output ?? {};
    const execute = definition.steps.find((step) => step.key === 'execute')!;
    const unresolved = await execute.execute(stepContext('execute', outputs));
    expect(unresolved.status).toBe('permanent_failure');
    expect(proposals).toBe(1);
  });

  it('resumes a restart during review from the persisted report without duplicating evidence', async () => {
    const snapshot = fixture('b-exact.json').snapshot;
    const order = orderFromSnapshot(snapshot);
    const state: StoreState = {
      context: caseContext(snapshot),
      humanInput: null,
      artifacts: new Map(),
      proposals: new Map(),
      executions: [],
      summaries: [],
    };
    const definition = createReconciliationWorkflowDefinition(
      dependencies(memoryStore(state), enterprisePort([invoiceContext(snapshot)], [order])),
    );
    const outputs: Record<string, Record<string, string | number | boolean | null>> = {};
    await runUntil(
      definition,
      ['validate_extract', 'match_enterprise', 'reconcile', 'retrieve_policy'],
      outputs,
      (key) => stepContext(key, outputs),
    );
    const artifactCount = state.artifacts.size;
    const reportEvidenceId = String(outputs['reconcile']?.['reportEvidenceId'] ?? '');
    const verify = definition.steps.find((step) => step.key === 'verify')!;
    const first = await verify.execute(
      stepContext('verify', {
        reconcile: { reportEvidenceId },
        retrieve_policy: { policyEvidenceIds: '' },
      }),
    );
    const second = await verify.execute(
      stepContext('verify', {
        reconcile: { reportEvidenceId },
        retrieve_policy: { policyEvidenceIds: '' },
      }),
    );
    expect(first.status).toBe('succeeded');
    expect(second.status).toBe('succeeded');
    expect(state.artifacts.size).toBe(artifactCount);
  });

  it('turns a stale proposal version into a controlled failure without execution', async () => {
    const snapshot = fixture('b-exact.json').snapshot;
    const order = orderFromSnapshot(snapshot);
    const state: StoreState = {
      context: caseContext(snapshot),
      humanInput: null,
      artifacts: new Map(),
      proposals: new Map(),
      executions: [],
      summaries: [],
    };
    let executed = 0;
    const definition = createReconciliationWorkflowDefinition(
      dependencies(memoryStore(state), enterprisePort([invoiceContext(snapshot)], [order]), {
        proposals: {
          async createWorkflow() {
            throw new Error('STALE_STATE: purchase order changed');
          },
        },
        executor: {
          async processOnce() {
            executed += 1;
            return true;
          },
          async preflight() {
            return null;
          },
        },
      }),
    );
    const outputs: Record<string, Record<string, string | number | boolean | null>> = {};
    const result = await runUntil(
      definition,
      [
        'validate_extract',
        'match_enterprise',
        'reconcile',
        'retrieve_policy',
        'verify',
        'compose_report',
        'propose',
      ],
      outputs,
      (key) => stepContext(key, outputs),
    );
    expect(result.result?.status).toBe('permanent_failure');
    expect(result.result?.status === 'permanent_failure' ? result.result.errorClass : '').toBe(
      'PROPOSE_FAILED',
    );
    expect(executed).toBe(0);
  });
});
