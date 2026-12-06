import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import pg from 'pg';
import type {
  ActionPlanItem,
  CustomerClaim,
  CustomerContextResponse,
  EnterpriseInventoryResponse,
} from '@nexus/contracts';
import {
  CustomerContextResponseSchema,
  CaseHumanInputRequestSchema,
} from '@nexus/contracts';
import type { EnterpriseReadPort } from '@nexus/application/ports/enterprise';
import {
  CUSTOMER_WORKFLOW_NAME,
  createCustomerWorkflowDefinition,
  type CustomerWorkflowDependencies,
} from '@nexus/application/scenarios/customer/steps';
import {
  buildCustomerClaims,
  buildCustomerResponseMessages,
  type CustomerInvestigationArtifact,
  type CustomerResponseDraftOutput,
} from '@nexus/application/scenarios/customer/response';
import type { CustomerBillingEvidence } from '@nexus/application/scenarios/customer/investigation';
import {
  CustomerReviewService,
  buildCustomerReviewMessages,
} from '@nexus/application/verification/customer-review';
import type {
  WorkflowDefinition,
  WorkflowStepContext,
} from '@nexus/application/workflows/definitions';
import { loadReplayManifest } from '@nexus/ai/replay';
import { createCustomerWorkflowStore } from '@nexus/db/repositories/customer-workflow';
import { createNexusDb } from '@nexus/db/connection';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import type { GatewayResult } from '@nexus/contracts';

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const customerDirectory = path.join(root, 'fixtures/replay/v1/customer');
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const CASE_ID = '00000000-0000-4000-8000-000000000010';
const RUN_ID = '00000000-0000-4000-8000-000000000020';
const CUSTOMER_ID = '30000000-0000-4000-8000-000000000005';
const ORDER_ID = '60000000-0000-4000-8000-000000000005';
const LINE_ID = '61000000-0000-4000-8000-000000000009';
const PRODUCT_ID = '20000000-0000-4000-8000-000000000002';
const ADDRESS_ID = '63000000-0000-4000-8000-000000000009';
const BUSINESS_DATE = '2026-11-02T09:00:00.000Z';

interface ScenarioFixture {
  readonly scenarioId: string;
  readonly artifact: CustomerInvestigationArtifact;
  readonly draft: CustomerResponseDraftOutput;
}

function scenario(id: string): ScenarioFixture {
  const parsed = JSON.parse(
    readFileSync(path.join(customerDirectory, 'scenarios.json'), 'utf8'),
  ) as { scenarios: ScenarioFixture[] };
  const found = parsed.scenarios.find((entry) => entry.scenarioId === id);
  if (!found) {
    throw new Error(`Missing customer scenario ${id}`);
  }
  return found;
}

function policyExcerpts(): string[] {
  const parsed = JSON.parse(
    readFileSync(path.join(customerDirectory, 'scenarios.json'), 'utf8'),
  ) as { policyExcerpts?: string[] };
  return parsed.policyExcerpts ?? [];
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:integration F42`);
  }
  return value;
}

function productSummary() {
  return {
    id: PRODUCT_ID,
    sku: 'SKU-MON-24',
    name: 'Monitor 24',
    category: 'electronics',
    status: 'active' as const,
    version: 1,
    createdAt: '2026-10-25T09:00:00.000Z',
    updatedAt: '2026-10-25T09:00:00.000Z',
  };
}

function contextFor(id: string): CustomerContextResponse {
  const artifact = scenario(id).artifact;
  const addressScenario = id === 'address';
  const orderStatus = addressScenario ? 'confirmed' : 'delivered';
  const lines = artifact.order.lines.map((line) => ({
    lineId: line.lineId,
    lineNumber: line.lineNumber,
    product: productSummary(),
    quantity: line.quantity,
    unitPriceMinor: '15000',
    currency: 'EUR' as const,
    version: 1,
  }));
  const damaged =
    id === 'replacement'
      ? [
          {
            id: '65000000-0000-4000-8000-000000000009',
            salesOrderId: ORDER_ID,
            deliveryId: ORDER_ID,
            status: 'authorized' as const,
            version: 1,
            createdAt: '2026-11-01T12:00:00.000Z',
            lines: [
              {
                salesOrderLineId: LINE_ID,
                product: productSummary(),
                quantity: 4,
                reason: 'damaged' as const,
                version: 1,
              },
            ],
          },
        ]
      : [];
  return CustomerContextResponseSchema.parse({
    sandboxId: SANDBOX_ID,
    businessEffectiveAt: BUSINESS_DATE,
    customer: {
      id: CUSTOMER_ID,
      reference: 'CUS-HARBORVIEW',
      name: 'Harborview Retail',
      status: 'active',
      version: 2,
      createdAt: '2026-09-01T09:00:00.000Z',
      updatedAt: '2026-10-01T09:00:00.000Z',
    },
    terms: {
      id: '64000000-0000-4000-8000-000000000009',
      customerId: CUSTOMER_ID,
      returnWindowDays: 30,
      replacementWindowDays: 30,
      addressChangeAllowedBeforeDispatch: true,
      paymentTerms: 'Net 30',
      currency: 'EUR',
      version: 1,
      createdAt: '2026-09-01T09:00:00.000Z',
      updatedAt: '2026-09-01T09:00:00.000Z',
    },
    orderMatch: 'exact',
    salesOrder: {
      id: ORDER_ID,
      reference: 'SO-2026-2005',
      status: orderStatus,
      currency: 'EUR',
      orderedAt: '2026-10-20T09:00:00.000Z',
      promisedDeliveryAt: addressScenario
        ? '2026-11-06T17:00:00.000Z'
        : '2026-10-30T17:00:00.000Z',
      shippedAt: addressScenario ? null : '2026-10-31T08:00:00.000Z',
      deliveredAt: addressScenario ? null : '2026-11-01T10:00:00.000Z',
      contractualPenaltyDailyMinor: '2500',
      contractualPenaltyCapMinor: '20000',
      version: 3,
      lines,
    },
    delivery: {
      salesOrderId: ORDER_ID,
      status: orderStatus,
      shippedAt: addressScenario ? null : '2026-10-31T08:00:00.000Z',
      deliveredAt: addressScenario ? null : '2026-11-01T10:00:00.000Z',
      lines,
    },
    deliveryAddress: addressScenario
      ? null
      : {
          id: ADDRESS_ID,
          salesOrderId: ORDER_ID,
          line1: 'Harbor Road 1',
          line2: null,
          city: 'Rotterdam',
          postalCode: '3011 AA',
          countryCode: 'NL',
          version: 1,
          createdAt: '2026-10-20T09:00:00.000Z',
        },
    candidateOrders: [],
    candidateOrdersTruncated: false,
    communications: [],
    communicationNextCursor: null,
    priorCommunicationCount: 0,
    returnAuthorizations: damaged,
    returnAuthorizationsTruncated: false,
    replacementShipments: [],
    replacementShipmentsTruncated: false,
  });
}

function enterpriseFor(id: string, availableStock = 15): EnterpriseReadPort {
  return {
    async getCustomerContext() {
      return contextFor(id);
    },
    async getInventory() {
      return {
        sandboxId: SANDBOX_ID,
        businessEffectiveAt: BUSINESS_DATE,
        items: [
          {
            product: productSummary(),
            onHandQuantity: availableStock,
            activeReservations: 0,
            availableForAllocation: availableStock,
            reservations: [],
            reservationsTruncated: false,
            confirmedInboundQuantity: 0,
            confirmedInbound: [],
            confirmedInboundTruncated: false,
            version: 1,
            createdAt: '2026-10-25T09:00:00.000Z',
            updatedAt: '2026-10-25T09:00:00.000Z',
          },
        ],
      } as unknown as EnterpriseInventoryResponse;
    },
    async getPurchaseOrder() {
      throw new Error('not used');
    },
    async getAffectedOrders() {
      throw new Error('not used');
    },
    async listAlternatives() {
      throw new Error('not used');
    },
    async getInvoiceContext() {
      throw new Error('not used');
    },
  } as unknown as EnterpriseReadPort & { artifact: CustomerInvestigationArtifact };
}

interface StoreState {
  claim: CustomerClaim | null;
  billing: CustomerBillingEvidence | null;
  artifacts: Map<string, { kind: string; capturedFacts: Record<string, unknown> }>;
  proposals: Map<string, { status: string; revisionId: string | null }>;
  executions: string[];
  summaries: Array<Record<string, string>>;
}

function memoryStore(state: StoreState) {
  return {
    async loadClaim() {
      return state.claim;
    },
    async findBillingEvidence() {
      return state.billing;
    },
    async ensureBudgetAccount() {
      return randomUUID();
    },
    async saveArtifact(input: {
      kind: string;
      capturedFacts: Record<string, unknown>;
    }) {
      const id = randomUUID();
      state.artifacts.set(id, {
        kind: input.kind,
        capturedFacts: { ...input.capturedFacts },
      });
      return id;
    },
    async loadArtifact(_sandboxId: string, evidenceId: string) {
      return state.artifacts.get(evidenceId) ?? null;
    },
    async loadRunArtifact(_sandboxId: string, _runId: string, artifact: string) {
      for (const value of state.artifacts.values()) {
        if (value.capturedFacts['artifact'] === artifact) {
          return value.capturedFacts;
        }
      }
      return null;
    },
    async proposalState(_sandboxId: string, proposalId: string) {
      return state.proposals.get(proposalId) ?? null;
    },
    async executionStates() {
      return state.executions;
    },
    async appendSummary(input: { details: Record<string, string> }) {
      state.summaries.push(input.details);
    },
  };
}

function createdProposalState(
  state: StoreState,
  captured: Array<Record<string, unknown>>,
) {
  return {
    async createWorkflow(input: Record<string, unknown>) {
      captured.push(input as Record<string, unknown>);
      const proposalId = randomUUID();
      const revisionId = randomUUID();
      state.proposals.set(proposalId, { status: 'pending_approval', revisionId });
      return {
        proposal: {
          id: proposalId,
          caseId: CASE_ID,
          sandboxId: SANDBOX_ID,
          currentRevisionId: revisionId,
          status: 'pending_approval',
          createdAt: BUSINESS_DATE,
          updatedAt: BUSINESS_DATE,
        },
        revision: {
          id: revisionId,
          proposalId,
          revisionNumber: 1,
          planHash: 'f'.repeat(64),
          state: 'pending_approval',
          items: [],
          requiredRoles: ['approver_ops'],
          policyRevision: 'northstar-v1',
          policyContentHash: 'a'.repeat(64),
          aggregateImpact: null,
          createdBy: { kind: 'workflow', id: CUSTOMER_WORKFLOW_NAME, roles: [] },
          createdAt: BUSINESS_DATE,
          expiresAt: '2026-11-03T09:00:00.000Z',
        },
      };
    },
  };
}

function scriptedGateway(draft: CustomerResponseDraftOutput) {
  return {
    calls: 0,
    async invoke() {
      this.calls += 1;
      return {
        ok: true,
        output: draft as never,
        provider: 'replay',
        model: 'replay-v1',
        attemptIds: [randomUUID()],
        usage: { inputTokens: 100, outputTokens: 20 },
        cost: { amountMicrousd: '0', basis: 'replay' },
        promptVersion: 'v1',
        configRevision: 'models-default-2026-11-26',
        diagnostics: [],
      } satisfies GatewayResult;
    },
  };
}

function stepContext(
  key: string,
  dependencies: Record<string, Record<string, string | number | boolean | null>>,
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
    dependencies,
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

function setup(
  id: string,
  options: {
    availableStock?: number;
    reviewerStatus?: 'supported' | 'disputed';
    customerNotFound?: boolean;
  } = {},
) {
  const fixture = scenario(id);
  const state: StoreState = {
    claim: fixture.artifact.claim,
    billing: fixture.artifact.billing,
    artifacts: new Map(),
    proposals: new Map(),
    executions: [],
    summaries: [],
  };
  const store = memoryStore(state);
  const created: Array<Record<string, unknown>> = [];
  const gateway = scriptedGateway(fixture.draft);
  const enterprise = enterpriseFor(id, options.availableStock ?? 15);
  if (options.customerNotFound) {
    enterprise.getCustomerContext = async () => {
      throw Object.assign(new Error('Customer not found'), { code: 'NOT_FOUND' });
    };
  }
  const deps: CustomerWorkflowDependencies = {
    store,
    enterprise: enterprise as unknown as Pick<EnterpriseReadPort, 'getCustomerContext' | 'getInventory'>,
    gateway: gateway as never,
    policySource: {
      async load() {
        return {
          bundle: { revision: 'northstar-v1', policyId: 'northstar' },
          contentHash: 'a'.repeat(64),
        };
      },
    },
    proposals: createdProposalState(state, created) as never,
    executor: {
      async processOnce() {
        return true;
      },
      async preflight() {
        return null;
      },
    } as never,
    ...(options.reviewerStatus === undefined
      ? {}
      : {
          reviewer: {
            async review() {
              return {
                status: options.reviewerStatus as 'supported' | 'disputed',
                findings: [
                  { code: 'CUSTOMER_REVIEW_DISPUTED', evidenceIds: [] },
                ],
                evidenceIds: [],
                blockedReason: 'The proposed customer response is disputed',
              };
            },
          },
        }),
  };
  const definition = createCustomerWorkflowDefinition(deps);
  return { definition, state, created, gateway, fixture, enterprise };
}

const UP_TO_PROPOSE = [
  'classify_request',
  'investigate',
  'retrieve_policy',
  'compose_response',
  'verify_response',
  'propose',
] as const;

function proposalItems(
  created: Array<Record<string, unknown>>,
): Array<{ payload: ActionPlanItem['payload']; dependsOn: number[] }> {
  const input = created[0];
  return (input?.['items'] ?? []) as Array<{
    payload: ActionPlanItem['payload'];
    dependsOn: number[];
  }>;
}

describe('F42 customer-v1 workflow', () => {
  it('proposes the exact action and a dependent cited message for every intent', async () => {
    const expected: Record<string, { kind: string | null; quantity?: number; amount?: string }> = {
      'delivery-status': { kind: null },
      return: { kind: 'enterprise.create_return_authorization', quantity: 6 },
      replacement: { kind: 'enterprise.create_replacement_shipment', quantity: 2 },
      billing: { kind: 'enterprise.create_credit_note_draft', amount: '500' },
      address: { kind: 'enterprise.change_delivery_address' },
    };
    for (const [id, want] of Object.entries(expected)) {
      const { definition, state, created, fixture } = setup(id);
      const outputs: Record<string, Record<string, string | number | boolean | null>> = {};
      const first = await runUntil(
        definition,
        UP_TO_PROPOSE,
        outputs,
        (key) => stepContext(key, outputs),
      );
      expect(first.key).toBe('propose');
      expect(first.result?.status).toBe('waiting');
      const items = proposalItems(created);
      expect(items).toHaveLength(want.kind === null ? 1 : 2);
      const message = items.at(-1)!;
      expect(message.payload.kind).toBe('enterprise.send_message');
      if (want.kind === null) {
        expect(message.dependsOn).toEqual([]);
      } else {
        expect(items[0]!.payload.kind).toBe(want.kind);
        expect(message.dependsOn).toEqual([0]);
        if (want.quantity !== undefined) {
          expect(items[0]!.payload).toMatchObject({ lines: [{ quantity: want.quantity }] });
        }
        if (want.amount !== undefined) {
          expect(items[0]!.payload).toMatchObject({ amountMinor: want.amount, reason: 'overcharge' });
        }
      }
      const parts = (message.payload as { parts: Array<{ kind: string; text?: string }> }).parts;
      expect(parts.some((part) => part.kind === 'verified_claim')).toBe(true);
      const rendered = parts.map((part) => part.text ?? '').join(' ');
      expect(rendered).toContain(fixture.artifact.order.reference);
      if (id === 'billing') {
        expect(rendered).toContain('5.00 EUR');
      }
      if (id === 'replacement') {
        expect((items[0]!.payload as { verifiedAddressRef: string }).verifiedAddressRef).toBe(
          ADDRESS_ID,
        );
      }

      const proposalId = String(outputs['propose']?.['proposalId'] ?? '');
      state.proposals.set(proposalId, {
        status: 'approved',
        revisionId: String(outputs['propose']?.['actionRevisionId'] ?? ''),
      });
      const approveStep = definition.steps.find((step) => step.key === 'propose')!;
      const approved = await approveStep.execute(
        stepContext('propose', outputs, 'approval_completed'),
      );
      expect(approved.status).toBe('succeeded');
      outputs['propose'] = approved.output ?? {};
      state.executions = items.map(() => 'succeeded');
      const executed = await runUntil(
        definition,
        ['execute', 'summarize'],
        outputs,
        (key) => stepContext(key, outputs),
      );
      expect(executed.key).toBeNull();
      expect(outputs['execute']?.['execution']).toBe('succeeded');
      expect(state.summaries.at(-1)?.['outcome']).toBe('succeeded');
      expect(state.summaries.at(-1)?.['action']).toBe('customer.workflow_summarized');
      expect(state.summaries.at(-1)?.['reasonCode']).toBe(
        fixture.artifact.investigation.resolutions[0]!.kind,
      );
    }
  });

  it('escalates unknown identity, insufficient stock and missing linked evidence without a proposal', async () => {
    const unknown = setup('delivery-status', { customerNotFound: true });
    const unknownOutputs: Record<string, Record<string, string | number | boolean | null>> = {};
    const unknownResult = await runUntil(
      unknown.definition,
      ['classify_request', 'investigate'],
      unknownOutputs,
      (key) => stepContext(key, unknownOutputs),
    );
    expect(unknownResult.key).toBe('investigate');
    expect(unknownResult.result?.status).toBe('waiting');
    expect(unknownOutputs['investigate']?.['status']).toBe('needs_input');
    expect(unknown.created).toHaveLength(0);

    const shortage = setup('replacement', { availableStock: 0 });
    const shortageOutputs: Record<string, Record<string, string | number | boolean | null>> = {};
    const shortageResult = await runUntil(
      shortage.definition,
      ['classify_request', 'investigate'],
      shortageOutputs,
      (key) => stepContext(key, shortageOutputs),
    );
    expect(shortageResult.key).toBe('investigate');
    expect(shortageResult.result?.status).toBe('waiting');
    expect(shortageOutputs['investigate']?.['status']).toBe('escalate');
    expect(shortage.created).toHaveLength(0);

    const billing = setup('billing');
    billing.state.billing = null;
    const billingOutputs: Record<string, Record<string, string | number | boolean | null>> = {};
    const billingResult = await runUntil(
      billing.definition,
      ['classify_request', 'investigate'],
      billingOutputs,
      (key) => stepContext(key, billingOutputs),
    );
    expect(billingResult.result?.status).toBe('waiting');
    expect(billingOutputs['investigate']?.['status']).toBe('dependency_required');
    expect(String(billingResult.result?.output?.['reason'])).toBe('billing_evidence_required');
    expect(billing.created).toHaveLength(0);
  });

  it('re-reads corrected operator intake after a clarification wait', async () => {
    const { definition, state, created, enterprise } = setup('return', {
      customerNotFound: true,
    });
    const outputs: Record<string, Record<string, string | number | boolean | null>> = {};
    const first = await runUntil(
      definition,
      ['classify_request', 'investigate'],
      outputs,
      (key) => stepContext(key, outputs),
    );
    expect(first.key).toBe('investigate');
    expect(first.result?.status).toBe('waiting');
    expect(outputs['investigate']?.['status']).toBe('needs_input');
    expect(created).toHaveLength(0);

    // The operator supplies the corrected exact identity through the shared
    // input path while classify_request stays succeeded.
    state.claim = scenario('return').artifact.claim;
    enterprise.getCustomerContext = async () => contextFor('return');
    const investigateStep = definition.steps.find(
      (step) => step.key === 'investigate',
    )!;
    const resumed = await investigateStep.execute(
      stepContext('investigate', outputs),
    );
    expect(resumed.status).toBe('succeeded');
    outputs['investigate'] = resumed.output ?? {};

    const rest = await runUntil(
      definition,
      ['retrieve_policy', 'compose_response', 'verify_response', 'propose'],
      outputs,
      (key) => stepContext(key, outputs),
    );
    expect(rest.key).toBe('propose');
    expect(rest.result?.status).toBe('waiting');
    const items = proposalItems(created);
    expect(items[0]!.payload.kind).toBe('enterprise.create_return_authorization');
    const message = items.at(-1)!;
    expect(message.payload.kind).toBe('enterprise.send_message');
  });

  it('blocks a disputed independent review and creates no proposal', async () => {
    const { definition, created } = setup('return', { reviewerStatus: 'disputed' });
    const outputs: Record<string, Record<string, string | number | boolean | null>> = {};
    const result = await runUntil(
      definition,
      ['classify_request', 'investigate', 'retrieve_policy', 'compose_response', 'verify_response'],
      outputs,
      (key) => stepContext(key, outputs),
    );
    expect(result.key).toBe('verify_response');
    expect(result.result?.status).toBe('waiting');
    expect(outputs['verify_response']?.['status']).toBe('review_blocked');
    expect(created).toHaveLength(0);
  });

  it('refuses a stale whole-plan approval without executing anything', async () => {
    const { definition, state, created } = setup('return');
    const outputs: Record<string, Record<string, string | number | boolean | null>> = {};
    await runUntil(definition, UP_TO_PROPOSE, outputs, (key) => stepContext(key, outputs));
    expect(created).toHaveLength(1);
    const proposalId = String(outputs['propose']?.['proposalId'] ?? '');
    state.proposals.set(proposalId, { status: 'expired', revisionId: null });
    const approveStep = definition.steps.find((step) => step.key === 'propose')!;
    const stale = await approveStep.execute(
      stepContext('propose', outputs, 'approval_completed'),
    );
    expect(stale.status).toBe('permanent_failure');
    expect(stale.status === 'permanent_failure' ? stale.errorClass : '').toBe(
      'PROPOSAL_NOT_APPROVED',
    );
    expect(state.executions).toEqual([]);
  });

  it('preserves a committed reservation and never reports the dependent message when it fails or is cancelled', async () => {
    for (const dependentState of ['permanent_failure', 'cancelled'] as const) {
      const { definition, state, created } = setup('replacement');
      const outputs: Record<string, Record<string, string | number | boolean | null>> = {};
      await runUntil(definition, UP_TO_PROPOSE, outputs, (key) => stepContext(key, outputs));
      const proposalId = String(outputs['propose']?.['proposalId'] ?? '');
      state.proposals.set(proposalId, {
        status: 'approved',
        revisionId: String(outputs['propose']?.['actionRevisionId'] ?? ''),
      });
      const proposeStep = definition.steps.find((step) => step.key === 'propose')!;
      outputs['propose'] = (await proposeStep.execute(
        stepContext('propose', outputs, 'approval_completed'),
      )).output ?? {};
      expect(created).toHaveLength(1);
      state.executions = ['succeeded', dependentState];
      const executeStep = definition.steps.find((step) => step.key === 'execute')!;
      const result = await executeStep.execute(stepContext('execute', outputs));
      expect(result.status).toBe('permanent_failure');
      expect(result.status === 'permanent_failure' ? result.errorClass : '').toBe(
        'EXECUTION_PARTIAL_EFFECTS',
      );
      expect(result.output?.['resolutionSucceeded']).toBe(true);
      expect(result.output?.['execution']).toBe('partial');
      expect(result.output?.['succeededItems']).toBe(1);
    }
  });

  it('replays every checked-in customer record from its exact built request', async () => {
    const loaded = loadReplayManifest(
      path.join(root, 'fixtures/replay/v1/manifest.json'),
    );
    for (const id of [
      'delivery-status',
      'late-delivery',
      'return',
      'replacement',
      'billing',
      'address',
    ]) {
      const fixture = scenario(id);
      const claims = buildCustomerClaims(fixture.artifact);
      const request = {
        role: 'write' as const,
        capabilities: ['structured_json' as const],
        messages: buildCustomerResponseMessages({
          artifact: fixture.artifact,
          claims,
          policyTexts: policyExcerpts(),
        }),
        outputSchemaId: 'customer.response_draft.v1',
        allowedToolNames: [],
        workflowRunId: null,
        budgetAccountId: null,
        maxOutputTokens: 800,
        stream: false,
      };
      const record = JSON.parse(
        readFileSync(path.join(customerDirectory, `response-${id}.json`), 'utf8'),
      ) as { promptVersion: string; configRevision: string; schemaVersion: number; route: { provider: string; model: string } };
      const lookup = loaded.adapter.lookup(request, {
        promptVersion: record.promptVersion,
        configRevision: record.configRevision,
        schemaVersion: record.schemaVersion,
        route: record.route,
      });
      expect(lookup).not.toBeNull();
      expect(lookup?.record.recordId).toBe(`customer-${id}`);
      const reviewRequest = {
        role: 'verify' as const,
        capabilities: ['structured_json' as const],
        messages: buildCustomerReviewMessages({
          artifact: fixture.artifact,
          draft: fixture.draft,
        }),
        outputSchemaId: 'verification.review.v1',
        allowedToolNames: [],
        workflowRunId: null,
        budgetAccountId: null,
        maxOutputTokens: 600,
        stream: false,
      };
      const reviewRecord = JSON.parse(
        readFileSync(path.join(customerDirectory, `review-${id}.json`), 'utf8'),
      ) as { promptVersion: string; configRevision: string; schemaVersion: number; route: { provider: string; model: string } };
      const reviewLookup = loaded.adapter.lookup(reviewRequest, {
        promptVersion: reviewRecord.promptVersion,
        configRevision: reviewRecord.configRevision,
        schemaVersion: reviewRecord.schemaVersion,
        route: reviewRecord.route,
      });
      expect(reviewLookup?.record.recordId).toBe(`customer-review-${id}`);
    }
    expect(loaded.records.length).toBeGreaterThan(0);
  });

  it('maps the shared reviewer verdict and surfaces an unavailable reviewer', async () => {
    const fixture = scenario('return');
    const reviewed = new CustomerReviewService({
      async invoke() {
        return {
          ok: true,
          output: {
            verdict: 'disputed',
            findings: [
              {
                code: 'CUSTOMER_REVIEW_DISPUTED',
                evidenceIds: [],
                message: 'The response is not supported',
              },
            ],
            missingFields: [],
          },
          provider: 'replay',
          model: 'replay-v1',
          attemptIds: [randomUUID()],
          usage: null,
          cost: { amountMicrousd: '0', basis: 'replay' },
          promptVersion: 'v1',
          configRevision: 'models-default-2026-11-26',
          diagnostics: [],
        } as never;
      },
    } as never);
    const disputed = await reviewed.review({
      sandboxId: SANDBOX_ID,
      caseId: CASE_ID,
      runId: RUN_ID,
      budgetAccountId: randomUUID(),
      artifact: fixture.artifact,
      draft: fixture.draft,
      claimIds: [],
      allowedEvidenceIds: [],
    });
    expect(disputed.status).toBe('disputed');
    expect(disputed.findings[0]?.code).toBe('CUSTOMER_REVIEW_DISPUTED');

    const allowed = randomUUID();
    const forged = new CustomerReviewService({
      async invoke() {
        return {
          ok: true,
          output: {
            verdict: 'supported',
            findings: [
              {
                code: 'SUPPORTED',
                evidenceIds: [randomUUID()],
                message: 'Unsupported citation',
              },
            ],
            missingFields: [],
          },
          provider: 'replay',
          model: 'replay-v1',
          attemptIds: [randomUUID()],
          usage: null,
          cost: { amountMicrousd: '0', basis: 'replay' },
          promptVersion: 'v1',
          configRevision: 'models-default-2026-11-26',
          diagnostics: [],
        } as never;
      },
    } as never);
    const forgedResult = await forged.review({
      sandboxId: SANDBOX_ID,
      caseId: CASE_ID,
      runId: RUN_ID,
      budgetAccountId: randomUUID(),
      artifact: fixture.artifact,
      draft: fixture.draft,
      claimIds: [],
      allowedEvidenceIds: [allowed],
    });
    expect(forgedResult.status).toBe('insufficient');
    expect(forgedResult.blockedReason).toBe('FORGED_EVIDENCE');
    expect(forgedResult.evidenceIds).toEqual([]);

    const supported = new CustomerReviewService({
      async invoke() {
        return {
          ok: true,
          output: {
            verdict: 'supported',
            findings: [
              {
                code: 'SUPPORTED',
                evidenceIds: [allowed],
                message: 'Supported by the linked evidence',
              },
            ],
            missingFields: [],
          },
          provider: 'replay',
          model: 'replay-v1',
          attemptIds: [randomUUID()],
          usage: null,
          cost: { amountMicrousd: '0', basis: 'replay' },
          promptVersion: 'v1',
          configRevision: 'models-default-2026-11-26',
          diagnostics: [],
        } as never;
      },
    } as never);
    const supportedResult = await supported.review({
      sandboxId: SANDBOX_ID,
      caseId: CASE_ID,
      runId: RUN_ID,
      budgetAccountId: randomUUID(),
      artifact: fixture.artifact,
      draft: fixture.draft,
      claimIds: [],
      allowedEvidenceIds: [allowed],
    });
    expect(supportedResult.status).toBe('supported');
    expect(supportedResult.evidenceIds).toEqual([allowed]);

    const unavailable = new CustomerReviewService({
      async invoke() {
        return {
          ok: false,
          code: 'UNAVAILABLE',
          message: 'No replay record',
          provider: null,
          model: null,
          attemptIds: [],
          retryable: false,
          cost: null,
          promptVersion: null,
          configRevision: null,
          diagnostics: [],
        } as never;
      },
    } as never);
    const missing = await unavailable.review({
      sandboxId: SANDBOX_ID,
      caseId: CASE_ID,
      runId: RUN_ID,
      budgetAccountId: randomUUID(),
      artifact: fixture.artifact,
      draft: fixture.draft,
      claimIds: [],
      allowedEvidenceIds: [],
    });
    expect(missing.status).toBe('unavailable');
    expect(missing.blockedReason).toContain('UNAVAILABLE');
  });

  it('accepts the customer claim fields through the shipped case input contract', () => {
    const parsed = CaseHumanInputRequestSchema.safeParse({
      fields: [
        { field: 'intent', value: 'return' },
        { field: 'message', value: 'I would like to return six units of SO-2026-2005.' },
        { field: 'customer_reference', value: 'CUS-HARBORVIEW' },
        { field: 'order_reference', value: 'SO-2026-2005' },
        { field: 'requested_quantity', value: '6' },
        { field: 'address_line1', value: 'Harbor Road 12' },
        { field: 'address_city', value: 'Rotterdam' },
        { field: 'address_postal_code', value: '3011 AB' },
        { field: 'address_country_code', value: 'NL' },
      ],
      reason: 'Customer intake',
    });
    expect(parsed.success).toBe(true);
    const rejected = CaseHumanInputRequestSchema.safeParse({
      fields: [{ field: 'autonomous_contact', value: 'yes' }],
      reason: 'unsupported',
    });
    expect(rejected.success).toBe(false);
  });

  it('loads the claim and linked billing evidence through the real Nexus store', async () => {
    const migrator = new pg.Client({
      host: requiredEnv('NEXUS_TEST_PG_HOST'),
      port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
      database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
      user: requiredEnv('NEXUS_TEST_NEXUS_MIGRATOR_USER'),
      password: requiredEnv('NEXUS_TEST_NEXUS_MIGRATOR_PASSWORD'),
      connectionTimeoutMillis: 5000,
    });
    await migrator.connect();
    try {
      await applyMigrations(migrator, {
        schema: 'nexus',
        migrations: loadMigrations(path.join(root, 'packages/db/migrations')),
      });
    } finally {
      await migrator.end();
    }
    const pool = new pg.Pool({
      host: requiredEnv('NEXUS_TEST_PG_HOST'),
      port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
      database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
      user: requiredEnv('NEXUS_TEST_SUPERUSER_USER'),
      password: requiredEnv('NEXUS_TEST_SUPERUSER_PASSWORD'),
      max: 2,
    });
    const sandboxId = randomUUID();
    const caseId = randomUUID();
    const linkCaseId = randomUUID();
    const claimEvidenceId = randomUUID();
    const reportEvidenceId = randomUUID();
    const claim = {
      requestId: 'f42-store',
      intent: 'billing_discrepancy',
      message: 'Invoice looks wrong for SO-2026-2005.',
      customerReference: 'CUS-HARBORVIEW',
      orderReference: 'SO-2026-2005',
    };
    try {
      await pool.query(
        `INSERT INTO nexus.sandboxes (id, name, status, business_effective_at, version, created_at, updated_at)
         VALUES ($1, 'F42 store', 'active', $2, 1, clock_timestamp(), clock_timestamp())`,
        [sandboxId, BUSINESS_DATE],
      );
      for (const id of [caseId, linkCaseId]) {
        await pool.query(
          `INSERT INTO nexus.cases (id, sandbox_id, title, summary, status, version, terminal_reason, created_at, updated_at)
           VALUES ($1, $2, 'F42 store case', NULL, 'investigating', 1, NULL, clock_timestamp(), clock_timestamp())`,
          [id, sandboxId],
        );
      }
      await pool.query(
        `INSERT INTO nexus.evidence (
           id, sandbox_id, case_id, kind, source_status, source_system, source_type,
           source_id, source_version, source_sandbox_id, content_hash, locator,
           captured_facts, missing_reason, captured_at
         ) VALUES ($1, $2, $3, 'human_input', 'available', NULL, NULL, NULL, NULL, NULL,
                   $4, NULL, $5::jsonb, NULL, clock_timestamp())`,
        [
          claimEvidenceId,
          sandboxId,
          caseId,
          'b'.repeat(64),
          JSON.stringify({
            fields: {
              request_id: 'f42-store',
              intent: 'billing_discrepancy',
              message: 'Invoice looks wrong for SO-2026-2005.',
              customer_reference: 'CUS-HARBORVIEW',
              order_reference: 'SO-2026-2005',
            },
          }),
        ],
      );
      await pool.query(
        `INSERT INTO nexus.evidence (
           id, sandbox_id, case_id, kind, source_status, source_system, source_type,
           source_id, source_version, source_sandbox_id, content_hash, locator,
           captured_facts, missing_reason, captured_at
         ) VALUES ($1, $2, $3, 'human_input', 'available', NULL, NULL, NULL, NULL, NULL,
                   $4, NULL, $5::jsonb, NULL, clock_timestamp() - interval '1 hour')`,
        [
          randomUUID(),
          sandboxId,
          caseId,
          'e'.repeat(64),
          JSON.stringify({
            artifact: 'customer_claim',
            claim: {
              requestId: 'f42-stale',
              intent: 'delivery_status',
              message: 'Stale explicit claim',
              customerReference: 'CUS-STALE',
            },
          }),
        ],
      );
      await pool.query(
        `INSERT INTO nexus.evidence (
           id, sandbox_id, case_id, kind, source_status, source_system, source_type,
           source_id, source_version, source_sandbox_id, content_hash, locator,
           captured_facts, missing_reason, captured_at
         ) VALUES ($1, $2, $3, 'reconciliation_report', 'available', NULL, NULL, NULL, NULL, NULL,
                   $4, NULL, $5::jsonb, NULL, clock_timestamp())`,
        [
          reportEvidenceId,
          sandboxId,
          linkCaseId,
          'c'.repeat(64),
          JSON.stringify({
            report: { totals: { netDifferenceMinor: '500' } },
            reportHash: 'd'.repeat(64),
            invoiceId: '62000000-0000-4000-8000-000000000009',
            invoiceVersion: 2,
          }),
        ],
      );
      await pool.query(
        `INSERT INTO nexus.case_entity_links (
           id, sandbox_id, case_id, system, entity_type, entity_id, entity_version, created_at
         ) VALUES ($1, $2, $3, 'enterprise', 'sales_order', $4, 3, clock_timestamp())`,
        [randomUUID(), sandboxId, linkCaseId, ORDER_ID],
      );

      const store = createCustomerWorkflowStore(createNexusDb(pool));
      const loadedClaim = await store.loadClaim(sandboxId, caseId);
      // The older explicit claim artifact must not shadow the newer operator
      // fields, and a newer explicit artifact must win over older fields.
      expect(loadedClaim).toEqual(claim);
      const newerArtifact = {
        requestId: 'f42-newer',
        intent: 'delivery_status',
        message: 'Newer explicit claim',
        customerReference: 'CUS-NEWER',
      };
      await pool.query(
        `INSERT INTO nexus.evidence (
           id, sandbox_id, case_id, kind, source_status, source_system, source_type,
           source_id, source_version, source_sandbox_id, content_hash, locator,
           captured_facts, missing_reason, captured_at
         ) VALUES ($1, $2, $3, 'human_input', 'available', NULL, NULL, NULL, NULL, NULL,
                   $4, NULL, $5::jsonb, NULL, clock_timestamp() + interval '1 minute')`,
        [
          randomUUID(),
          sandboxId,
          caseId,
          'f'.repeat(64),
          JSON.stringify({ artifact: 'customer_claim', claim: newerArtifact }),
        ],
      );
      expect(await store.loadClaim(sandboxId, caseId)).toEqual(newerArtifact);
      const billing = await store.findBillingEvidence({
        sandboxId,
        customerId: CUSTOMER_ID,
        salesOrderId: ORDER_ID,
      });
      expect(billing).toMatchObject({
        reportId: reportEvidenceId,
        amountMinor: '500',
        invoiceVersion: 2,
      });
    } finally {
      await pool.query(`DELETE FROM nexus.case_entity_links WHERE sandbox_id = $1`, [sandboxId]);
      await pool.query(`DELETE FROM nexus.evidence WHERE sandbox_id = $1`, [sandboxId]);
      await pool.query(`DELETE FROM nexus.cases WHERE sandbox_id = $1`, [sandboxId]);
      await pool.query(`DELETE FROM nexus.sandboxes WHERE id = $1`, [sandboxId]);
      await pool.end();
    }
  });
});
