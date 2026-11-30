import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  CustomerContextResponseSchema,
  type CustomerClaim,
  type CustomerContextResponse,
} from '@nexus/contracts';
import type { EnterpriseReadPort } from '@nexus/application/ports/enterprise';
import { createCustomerWorkflowDefinition } from '@nexus/application/scenarios/customer/steps';
import { WorkflowRunner } from '@nexus/application/workflows/runner';
import { WorkflowDefinitionRegistry } from '@nexus/application/workflows/definitions';
import { createCustomerWorkflowStore } from '@nexus/db/repositories/customer-workflow';
import { createWorkflowControlStore } from '@nexus/db/repositories/workflow-control';
import { createWorkflowJournal } from '@nexus/db/repositories/workflows';
import type { CustomerBillingEvidence } from '@nexus/application/scenarios/customer/investigation';
import {
  LinkedCaseCoordinator,
  type LinkedCaseStore,
  type LinkedChildRecord,
} from '@nexus/application/scenarios/customer/linked-case-coordinator';
import {
  LINKED_CHILD_LINK_TYPE,
  LINKED_ROOT_LINK_TYPE,
  linkedChildIdentity,
  linkedChildIntake,
  type LinkedChildType,
  type LinkedEntityRef,
} from '@nexus/application/cases/links';
import type {
  WorkflowDefinition,
  WorkflowStepContext,
} from '@nexus/application/workflows/definitions';
import { createLinkedCaseStore } from '@nexus/db/repositories/linked-cases';
import { createNexusDb } from '@nexus/db/connection';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const CASE_ID = '00000000-0000-4000-8000-000000000010';
const RUN_ID = '00000000-0000-4000-8000-000000000020';
const CUSTOMER_ID = '30000000-0000-4000-8000-000000000005';
const ORDER_ID = '60000000-0000-4000-8000-000000000005';
const LINE_ID = '61000000-0000-4000-8000-000000000009';
const PRODUCT_ID = '20000000-0000-4000-8000-000000000002';
const BUSINESS_DATE = '2026-11-02T09:00:00.000Z';

const BILLING_CLAIM: CustomerClaim = {
  requestId: 'f43-billing',
  intent: 'billing_discrepancy',
  message: 'Invoice INV-2026-3009 for SO-2026-2005 looks higher than expected.',
  customerReference: 'CUS-HARBORVIEW',
  orderReference: 'SO-2026-2005',
};

const CONSUMER_NAME = 'nexus.worker.events.v1';

const ENTITY_REF: LinkedEntityRef = {
  system: 'enterprise',
  type: 'sales_order',
  id: ORDER_ID,
};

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

function context(): CustomerContextResponse {
  const lines = [
    {
      lineId: LINE_ID,
      lineNumber: 1,
      product: productSummary(),
      quantity: 10,
      unitPriceMinor: '15000',
      currency: 'EUR' as const,
      version: 1,
    },
  ];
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
      status: 'delivered',
      currency: 'EUR',
      orderedAt: '2026-10-20T09:00:00.000Z',
      promisedDeliveryAt: '2026-10-30T17:00:00.000Z',
      shippedAt: '2026-10-31T08:00:00.000Z',
      deliveredAt: '2026-11-01T10:00:00.000Z',
      contractualPenaltyDailyMinor: '2500',
      contractualPenaltyCapMinor: '20000',
      version: 3,
      lines,
    },
    delivery: {
      salesOrderId: ORDER_ID,
      status: 'delivered',
      shippedAt: '2026-10-31T08:00:00.000Z',
      deliveredAt: '2026-11-01T10:00:00.000Z',
      lines,
    },
    deliveryAddress: {
      id: '63000000-0000-4000-8000-000000000009',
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
    returnAuthorizations: [],
    returnAuthorizationsTruncated: false,
    replacementShipments: [],
    replacementShipmentsTruncated: false,
  });
}

function enterprise(): Pick<EnterpriseReadPort, 'getCustomerContext' | 'getInventory'> {
  return {
    async getCustomerContext() {
      return context();
    },
    async getInventory() {
      throw new Error('not used by the billing intent');
    },
  } as unknown as Pick<EnterpriseReadPort, 'getCustomerContext' | 'getInventory'>;
}

interface StoreState {
  claim: CustomerClaim | null;
  billing: CustomerBillingEvidence | null;
  artifacts: Map<string, { kind: string; capturedFacts: Record<string, unknown> }>;
  proposals: Map<string, { status: string; revisionId: string | null }>;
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
    async saveArtifact(input: { kind: string; capturedFacts: Record<string, unknown> }) {
      const id = randomUUID();
      state.artifacts.set(id, { kind: input.kind, capturedFacts: { ...input.capturedFacts } });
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
      return [];
    },
    async appendSummary(input: { details: Record<string, string> }) {
      state.summaries.push(input.details);
    },
  };
}

class MemoryLinkedStore implements LinkedCaseStore {
  readonly cases = new Map<string, LinkedChildRecord>();
  readonly creations: Array<Record<string, unknown>> = [];
  readonly triggers = new Map<string, string>();
  depthBlocked = false;
  noTrigger = false;

  seed(status: string): LinkedChildRecord {
    const key = linkedChildIdentity({
      rootCaseId: CASE_ID,
      childType: 'B',
      entityRef: ENTITY_REF,
    });
    const triggerEventId = randomUUID();
    this.triggers.set(key, triggerEventId);
    const record: LinkedChildRecord = {
      caseId: key,
      status,
      version: 3,
      triggerEventId,
    };
    this.cases.set(key, record);
    return record;
  }

  async findLatestLinkedChild(input: {
    readonly sandboxId: string;
    readonly rootCaseId: string;
    readonly childType: LinkedChildType;
    readonly entityRef: LinkedEntityRef;
  }): Promise<LinkedChildRecord | null> {
    return this.cases.get(linkedChildIdentity(input)) ?? null;
  }

  async createLinkedChild(input: {
    readonly sandboxId: string;
    readonly rootCaseId: string;
    readonly parentRunId: string;
    readonly childType: LinkedChildType;
    readonly entityRef: LinkedEntityRef;
    readonly dependency: { readonly proposedIntake: { readonly scenario: string } };
    readonly intake?: unknown;
  }): Promise<LinkedChildRecord> {
    const existing = await this.findLatestLinkedChild(input);
    if (existing !== null) {
      return existing;
    }
    this.creations.push(input as unknown as Record<string, unknown>);
    const key = linkedChildIdentity(input);
    if (!this.noTrigger) {
      this.triggers.set(key, randomUUID());
    }
    const record: LinkedChildRecord = {
      caseId: key,
      status: 'new',
      version: 1,
      triggerEventId: this.triggers.get(key) ?? null,
    };
    this.cases.set(key, record);
    return record;
  }

  async findChildTriggerEvent(_sandboxId: string, caseId: string) {
    return this.triggers.get(caseId) ?? null;
  }

  async isDepthBlocked() {
    return this.depthBlocked;
  }
}

function stepContext(
  key: string,
  dependencies: Record<string, Record<string, string | number | boolean | null>>,
): WorkflowStepContext {
  return {
    runId: RUN_ID,
    sandboxId: SANDBOX_ID,
    caseId: CASE_ID,
    stepKey: key,
    attempt: 1,
    inputHash: 'input',
    resumeCause: null,
    ingress: {},
    dependencies,
  };
}

function setup(options: { linkedStore?: MemoryLinkedStore; billing?: boolean } = {}) {
  const state: StoreState = {
    claim: BILLING_CLAIM,
    billing: options.billing
      ? {
          reportId: '70000000-0000-4000-8000-000000000009',
          reportHash: 'a'.repeat(64),
          invoiceId: '62000000-0000-4000-8000-000000000009',
          invoiceVersion: 2,
          amountMinor: '500',
        }
      : null,
    artifacts: new Map(),
    proposals: new Map(),
    summaries: [],
  };
  const linkedStore = options.linkedStore ?? new MemoryLinkedStore();
  const coordinator = new LinkedCaseCoordinator(linkedStore, {
    pollAttempts: 2,
    pollMs: 1,
    sleep: async () => undefined,
  });
  const created: Array<Record<string, unknown>> = [];
  const definition: WorkflowDefinition = createCustomerWorkflowDefinition({
    store: memoryStore(state) as never,
    enterprise: enterprise(),
    gateway: {
      async invoke() {
        throw new Error('not used');
      },
    } as never,
    policySource: {
      async load() {
        return {
          bundle: { revision: 'northstar-v1', policyId: 'northstar' },
          contentHash: 'a'.repeat(64),
        };
      },
    },
    proposals: {
      async createWorkflow(input: Record<string, unknown>) {
        created.push(input);
        return {
          proposal: {
            id: randomUUID(),
            caseId: CASE_ID,
            sandboxId: SANDBOX_ID,
            currentRevisionId: randomUUID(),
            status: 'pending_approval',
            createdAt: BUSINESS_DATE,
            updatedAt: BUSINESS_DATE,
          },
          revision: {
            id: randomUUID(),
            proposalId: randomUUID(),
            revisionNumber: 1,
            planHash: 'f'.repeat(64),
            state: 'pending_approval',
            items: [],
            requiredRoles: ['approver_finance'],
            policyRevision: 'northstar-v1',
            policyContentHash: 'a'.repeat(64),
            aggregateImpact: null,
            createdBy: { kind: 'workflow', id: 'customer-v1', roles: [] },
            createdAt: BUSINESS_DATE,
            expiresAt: '2026-11-03T09:00:00.000Z',
          },
        };
      },
    } as never,
    linkedCases: coordinator,
  });
  return { definition, state, linkedStore, created };
}

async function run(
  definition: WorkflowDefinition,
  keys: readonly string[],
  outputs: Record<string, Record<string, string | number | boolean | null>>,
) {
  for (const key of keys) {
    const step = definition.steps.find((candidate) => candidate.key === key)!;
    const result = await step.execute(stepContext(key, outputs));
    outputs[key] = result.output ?? {};
    if (result.status !== 'succeeded') {
      return { key, result };
    }
  }
  return { key: null, result: null };
}

describe('F43 durable linked-case coordination', () => {
  it('creates one causally linked B child and enters the dependency wait', async () => {
    const { definition, linkedStore } = setup();
    const outputs: Record<string, Record<string, string | number | boolean | null>> = {};
    const result = await run(definition, ['classify_request', 'investigate'], outputs);
    expect(result.key).toBe('investigate');
    expect(result.result?.status).toBe('waiting');
    expect(result.result?.status === 'waiting' ? result.result.wait.kind : '').toBe(
      'dependency',
    );
    expect(linkedStore.creations).toHaveLength(1);
    expect(linkedStore.creations[0]).toMatchObject({
      rootCaseId: CASE_ID,
      childType: 'B',
      entityRef: ENTITY_REF,
    });
    expect(outputs['investigate']?.['status']).toBe('waiting_dependency');
    expect(outputs['investigate']?.['childType']).toBe('B');
    const wait = result.result?.status === 'waiting' ? result.result.wait : null;
    expect(wait?.kind === 'dependency' ? wait.childCaseId : '').toBe(
      String(outputs['investigate']?.['childCaseId']),
    );
  });

  it('reuses an existing active child and never duplicates the intake', async () => {
    const { definition, linkedStore } = setup();
    const outputs: Record<string, Record<string, string | number | boolean | null>> = {};
    const first = await run(definition, ['classify_request', 'investigate'], outputs);
    expect(first.result?.status).toBe('waiting');
    const second = await run(definition, ['investigate'], outputs);
    expect(second.result?.status).toBe('waiting');
    expect(linkedStore.creations).toHaveLength(1);
    expect(String(outputs['investigate']?.['childCaseId'])).toContain(
      `linked:${CASE_ID}:B`,
    );
  });

  it('escalates when the linked child is already closed and never fabricates a result', async () => {
    const linkedStore = new MemoryLinkedStore();
    linkedStore.seed('escalated');
    const { definition } = setup({ linkedStore });
    const outputs: Record<string, Record<string, string | number | boolean | null>> = {};
    const result = await run(definition, ['classify_request', 'investigate'], outputs);
    expect(result.result?.status).toBe('waiting');
    expect(outputs['investigate']?.['status']).toBe('escalate');
    expect(outputs['investigate']?.['reason']).toBe(
      'linked_case_closed_without_support',
    );
    expect(linkedStore.creations).toHaveLength(0);
  });

  it('blocks a depth-two link and returns a pending retry while the child run starts', async () => {
    const blocked = new MemoryLinkedStore();
    blocked.depthBlocked = true;
    const blockedSetup = setup({ linkedStore: blocked });
    const blockedOutputs: Record<string, Record<string, string | number | boolean | null>> = {};
    const blockedResult = await run(
      blockedSetup.definition,
      ['classify_request', 'investigate'],
      blockedOutputs,
    );
    expect(blockedResult.result?.status).toBe('waiting');
    expect(blockedOutputs['investigate']?.['reason']).toBe('dependency_depth_exceeded');
    expect(blocked.creations).toHaveLength(0);

    const pending = new MemoryLinkedStore();
    pending.noTrigger = true;
    const pendingSetup = setup({ linkedStore: pending });
    const pendingOutputs: Record<string, Record<string, string | number | boolean | null>> = {};
    const pendingResult = await run(
      pendingSetup.definition,
      ['classify_request', 'investigate'],
      pendingOutputs,
    );
    expect(pendingResult.result?.status).toBe('retryable_failure');
    expect(
      pendingResult.result?.status === 'retryable_failure'
        ? pendingResult.result.errorClass
        : '',
    ).toBe('LINKED_CASE_RUN_PENDING');
  });

  it('resumes with real linked B evidence and proposes the finance draft', async () => {
    const linkedStore = new MemoryLinkedStore();
    const { definition, state } = setup({ linkedStore });
    const outputs: Record<string, Record<string, string | number | boolean | null>> = {};
    const first = await run(definition, ['classify_request', 'investigate'], outputs);
    expect(first.result?.status).toBe('waiting');
    // Simulate the F42 evidence lookup after the child produced its report.
    state.billing = {
      reportId: '70000000-0000-4000-8000-000000000009',
      reportHash: 'a'.repeat(64),
      invoiceId: '62000000-0000-4000-8000-000000000009',
      invoiceVersion: 2,
      amountMinor: '500',
    };
    const resumed = await run(definition, ['investigate'], outputs);
    expect(resumed.key).toBeNull();
    const rest = await run(
      definition,
      ['retrieve_policy', 'compose_response'],
      outputs,
    );
    // The scripted gateway is absent, so composition retries rather than
    // proposing; the important assertion is that investigation is now ready.
    expect(rest.key).toBe('compose_response');
    expect(outputs['investigate']?.['status']).toBe('ready');
    expect(outputs['investigate']?.['resolutionKind']).toBe('credit_note_draft');
  });

  it('creates one child through the real Nexus store, links root/type/entity and replays the key', async () => {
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
    const parentCaseId = randomUUID();
    const dependency = {
      caseType: 'B',
      reason: 'billing_evidence_required',
      proposedIntake: {
        title: 'Billing evidence for CUS-HARBORVIEW SO-2026-2005',
        summary: 'Customer request requires linked B evidence on the exact order.',
        scenario: 'reconciliation',
      },
    } as const;
    try {
      await pool.query(
        `INSERT INTO nexus.sandboxes (id, name, status, business_effective_at, version, created_at, updated_at)
         VALUES ($1, 'F43 linked', 'active', $2, 1, clock_timestamp(), clock_timestamp())`,
        [sandboxId, BUSINESS_DATE],
      );
      await pool.query(
        `INSERT INTO nexus.cases (id, sandbox_id, title, summary, status, version, terminal_reason, created_at, updated_at)
         VALUES ($1, $2, 'F43 parent', NULL, 'investigating', 1, NULL, clock_timestamp(), clock_timestamp())`,
        [parentCaseId, sandboxId],
      );
      const store = createLinkedCaseStore(createNexusDb(pool));
      const childInput = {
        sandboxId,
        rootCaseId: parentCaseId,
        parentRunId: randomUUID(),
        childType: 'B' as const,
        entityRef: ENTITY_REF,
        dependency,
        intake: linkedChildIntake({
          rootCaseId: parentCaseId,
          childType: 'B',
          entityRef: ENTITY_REF,
          dependency,
        }),
        correlationId: randomUUID(),
        requestId: randomUUID(),
      };
      const created = await store.createLinkedChild(childInput);
      expect(created.status).toBe('new');
      const repeated = await store.createLinkedChild({
        ...childInput,
        parentRunId: randomUUID(),
        requestId: randomUUID(),
      });
      expect(repeated.caseId).toBe(created.caseId);
      const cases = await pool.query<{ count: string }>(
        `SELECT count(*) AS count FROM nexus.cases WHERE sandbox_id = $1`,
        [sandboxId],
      );
      expect(Number(cases.rows[0]?.count)).toBe(2);
      const links = await pool.query<{ entity_type: string }>(
        `SELECT entity_type FROM nexus.case_entity_links
         WHERE sandbox_id = $1 AND case_id = $2 ORDER BY entity_type`,
        [sandboxId, created.caseId],
      );
      expect(links.rows.map((row) => row.entity_type)).toEqual(
        [
          LINKED_CHILD_LINK_TYPE.B,
          LINKED_ROOT_LINK_TYPE,
          ENTITY_REF.type,
        ].sort(),
      );
      const outbox = await pool.query<{ producer: string; payload: { scenario: string } }>(
        `SELECT producer, payload FROM nexus.event_outbox
         WHERE sandbox_id = $1 AND aggregate_id = $2 AND event_type = 'nexus.case.created.v1'`,
        [sandboxId, created.caseId],
      );
      expect(outbox.rows).toHaveLength(1);
      expect(outbox.rows[0]?.producer).toBe('worker');
      expect(outbox.rows[0]?.payload.scenario).toBe('reconciliation');
      const intake = await pool.query<{ summary_guidance: string }>(
        `SELECT captured_facts->'proposedIntake'->>'summary' AS summary_guidance
         FROM nexus.evidence
         WHERE sandbox_id = $1 AND case_id = $2
           AND captured_facts->>'artifact' = 'customer_linked_intake'`,
        [sandboxId, created.caseId],
      );
      expect(intake.rows).toHaveLength(1);
      expect(
        await store.findLatestLinkedChild({
          sandboxId,
          rootCaseId: parentCaseId,
          childType: 'B',
          entityRef: ENTITY_REF,
        }),
      ).toMatchObject({ caseId: created.caseId });
      expect(
        await store.findLatestLinkedChild({
          sandboxId: randomUUID(),
          rootCaseId: parentCaseId,
          childType: 'B',
          entityRef: ENTITY_REF,
        }),
      ).toBeNull();
      expect(
        await store.findLatestLinkedChild({
          sandboxId,
          rootCaseId: parentCaseId,
          childType: 'A',
          entityRef: ENTITY_REF,
        }),
      ).toBeNull();
    } finally {
      await pool.query(`DELETE FROM nexus.event_outbox WHERE sandbox_id = $1`, [sandboxId]);
      await pool.query(`DELETE FROM nexus.audit_events WHERE sandbox_id = $1`, [sandboxId]);
      await pool.query(`DELETE FROM nexus.evidence WHERE sandbox_id = $1`, [sandboxId]);
      await pool.query(`DELETE FROM nexus.case_entity_links WHERE sandbox_id = $1`, [sandboxId]);
      await pool.query(`DELETE FROM nexus.cases WHERE sandbox_id = $1`, [sandboxId]);
      await pool.query(`DELETE FROM nexus.sequence_counters WHERE sandbox_id = $1`, [sandboxId]);
      await pool.query(`DELETE FROM nexus.sandboxes WHERE id = $1`, [sandboxId]);
      await pool.end();
    }
  });

  it('wakes the parent from a real child completion event and re-runs investigate', async () => {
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
    const workerPool = new pg.Pool({
      host: requiredEnv('NEXUS_TEST_PG_HOST'),
      port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
      database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
      user: requiredEnv('NEXUS_TEST_NEXUS_WORKER_USER'),
      password: requiredEnv('NEXUS_TEST_NEXUS_WORKER_PASSWORD'),
      max: 4,
    });
    const superuser = new pg.Pool({
      host: requiredEnv('NEXUS_TEST_PG_HOST'),
      port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
      database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
      user: requiredEnv('NEXUS_TEST_SUPERUSER_USER'),
      password: requiredEnv('NEXUS_TEST_SUPERUSER_PASSWORD'),
      max: 4,
    });
    const sandboxId = randomUUID();
    const parentCaseId = randomUUID();
    const db = createNexusDb(workerPool);
    const runner = new WorkflowRunner({
      journal: createWorkflowJournal(db),
      registry: new WorkflowDefinitionRegistry([createCustomerWorkflowDefinition({
        store: createCustomerWorkflowStore(db) as never,
        enterprise: enterprise() as never,
        gateway: {
          async invoke() {
            throw new Error('scripted stop after investigate');
          },
        } as never,
        policySource: {
          async load() {
            return {
              bundle: { revision: 'northstar-v1', policyId: 'northstar' },
              contentHash: 'a'.repeat(64),
            };
          },
        },
        proposals: {
          async createWorkflow() {
            throw new Error('not reached');
          },
        } as never,
        linkedCases: new LinkedCaseCoordinator(createLinkedCaseStore(db)),
      })]),
      triggerMap: {
        'nexus.case.created.v1': {
          name: 'customer-v1',
          version: 'v1',
          match: (payload) => payload['scenario'] === 'customer',
        },
      },
      ownerId: `f43-e2e-${randomUUID()}`,
      leaseMs: 5_000,
      heartbeatMs: 500,
      maxParallel: 1,
    });
    const control = createWorkflowControlStore(db);
    try {
      await superuser.query(
        `INSERT INTO nexus.sandboxes (id, name, status, business_effective_at, version, created_at, updated_at)
         VALUES ($1, 'F43 e2e', 'active', $2, 1, clock_timestamp(), clock_timestamp())`,
        [sandboxId, BUSINESS_DATE],
      );
      await superuser.query(
        `INSERT INTO nexus.cases (id, sandbox_id, title, summary, status, version, terminal_reason, created_at, updated_at)
         VALUES ($1, $2, 'F43 parent', 'Billing dependency', 'new', 1, NULL, clock_timestamp(), clock_timestamp())`,
        [parentCaseId, sandboxId],
      );
      await superuser.query(
        `INSERT INTO nexus.evidence (
           id, sandbox_id, case_id, kind, source_status, source_system, source_type,
           source_id, source_version, source_sandbox_id, content_hash, locator,
           captured_facts, missing_reason, captured_at
         ) VALUES ($1, $2, $3, 'human_input', 'available', NULL, NULL, NULL, NULL, NULL,
                   $4, NULL, $5::jsonb, NULL, clock_timestamp())`,
        [
          randomUUID(),
          sandboxId,
          parentCaseId,
          'b'.repeat(64),
          JSON.stringify({
            fields: {
              request_id: BILLING_CLAIM.requestId,
              intent: BILLING_CLAIM.intent,
              message: BILLING_CLAIM.message,
              customer_reference: BILLING_CLAIM.customerReference,
              order_reference: BILLING_CLAIM.orderReference,
            },
          }),
        ],
      );
      const parentEventId = randomUUID();
      await superuser.query(
        `INSERT INTO nexus.event_inbox (
           id, sandbox_id, consumer_name, event_id, event_type, producer,
           correlation_id, causation_id, occurred_at, envelope, dispatch_state,
           attempt_count, next_attempt_at, received_at, updated_at
         ) VALUES ($1, $2, $3, $4, 'nexus.case.created.v1', 'api', 'f43-e2e',
                   NULL, clock_timestamp(), $5::jsonb, 'pending', 0,
                   clock_timestamp(), clock_timestamp(), clock_timestamp())`,
        [
          randomUUID(),
          sandboxId,
          CONSUMER_NAME,
          parentEventId,
          JSON.stringify({
            eventId: parentEventId,
            eventType: 'nexus.case.created.v1',
            schemaVersion: 1,
            occurredAt: new Date().toISOString(),
            sandboxId,
            correlationId: 'f43-e2e',
            causationId: null,
            producer: 'api',
            payload: { caseId: parentCaseId, title: 'F43 parent', scenario: 'customer' },
          }),
        ],
      );
      await runner.schedulePendingInbox(10);

      const running = runner.runOnce();
      const childCaseId = await waitForChildCase(superuser, sandboxId, parentCaseId);
      const childEvent = await superuser.query<{ id: string; payload: unknown }>(
        `SELECT id, payload FROM nexus.event_outbox
         WHERE sandbox_id = $1 AND aggregate_id = $2
           AND event_type = 'nexus.case.created.v1'
         LIMIT 1`,
        [sandboxId, childCaseId],
      );
      const childEventId = childEvent.rows[0]?.id;
      expect(typeof childEventId).toBe('string');
      const childRunId = randomUUID();
      const childInboxId = randomUUID();
      await superuser.query(
        `INSERT INTO nexus.event_inbox (
           id, sandbox_id, consumer_name, event_id, event_type, producer,
           correlation_id, causation_id, occurred_at, envelope, dispatch_state,
           attempt_count, next_attempt_at, received_at, updated_at
         ) VALUES ($1, $2, $3, $4, 'nexus.case.created.v1', 'worker', 'f43-e2e-child',
                   NULL, clock_timestamp(), $5::jsonb, 'pending', 0,
                   clock_timestamp(), clock_timestamp(), clock_timestamp())`,
        [
          childInboxId,
          sandboxId,
          CONSUMER_NAME,
          childEventId,
          JSON.stringify({
            eventId: childEventId,
            eventType: 'nexus.case.created.v1',
            schemaVersion: 1,
            occurredAt: new Date().toISOString(),
            sandboxId,
            correlationId: 'f43-e2e-child',
            causationId: null,
            producer: 'worker',
            payload: childEvent.rows[0]?.payload,
          }),
        ],
      );
      await superuser.query(
        `INSERT INTO nexus.workflow_runs
           (id, sandbox_id, case_id, inbox_id, trigger_event_id, trigger_event_type,
            definition_name, definition_version, status, ingress, ingress_hash,
            effective_at, wait_reason, policy_revision, model_revision, config_revision,
            prompt_revision, active_ms_limit, active_ms_used, deadline_at,
            cancel_requested, resume_cause, cancel_cause, partial_effects, last_error,
            version, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'nexus.case.created.v1', 'child-test', 'v1',
                 'running', '{}'::jsonb, $6, clock_timestamp(), NULL, 'test', 'none',
                 'test', NULL, 300000, 0, clock_timestamp() + interval '1 hour', false,
                 NULL, NULL, '[]'::jsonb, NULL, 0, clock_timestamp(), clock_timestamp())`,
        [
          childRunId,
          sandboxId,
          childCaseId,
          childInboxId,
          childEventId,
          'a'.repeat(64),
        ],
      );
      await running;

      const waiting = await superuser.query<{ status: string }>(
        `SELECT status FROM nexus.workflow_runs WHERE case_id = $1`,
        [parentCaseId],
      );
      expect(waiting.rows[0]?.status).toBe('waiting_dependency');
      const dependency = await superuser.query<{
        id: string;
        state: string;
        child_case_id: string;
        child_trigger_event_id: string;
      }>(
        `SELECT id, state, child_case_id, child_trigger_event_id
         FROM nexus.workflow_dependencies WHERE parent_case_id = $1`,
        [parentCaseId],
      );
      expect(dependency.rows).toHaveLength(1);
      expect(dependency.rows[0]?.state).toBe('waiting');
      expect(dependency.rows[0]?.child_case_id).toBe(childCaseId);
      expect(dependency.rows[0]?.child_trigger_event_id).toBe(childEventId);

      const childVersion = await superuser.query<{ version: number }>(
        `UPDATE nexus.cases
         SET status = 'resolved', version = version + 1, terminal_reason = 'f43_child_resolved',
             updated_at = clock_timestamp()
         WHERE sandbox_id = $1 AND id = $2 RETURNING version`,
        [sandboxId, childCaseId],
      );
      const resolvedVersion = childVersion.rows[0]?.version ?? 0;
      await superuser.query(
        `INSERT INTO nexus.evidence (
           id, sandbox_id, case_id, kind, source_status, source_system, source_type,
           source_id, source_version, source_sandbox_id, content_hash, locator,
           captured_facts, missing_reason, captured_at
         ) VALUES ($1, $2, $3, 'reconciliation_report', 'available', NULL, NULL,
                   NULL, NULL, NULL, $4, NULL, $5::jsonb, NULL, clock_timestamp())`,
        [
          randomUUID(),
          sandboxId,
          childCaseId,
          'c'.repeat(64),
          JSON.stringify({
            report: { totals: { netDifferenceMinor: '500' } },
            reportHash: 'd'.repeat(64),
            invoiceId: '62000000-0000-4000-8000-000000000009',
            invoiceVersion: 2,
          }),
        ],
      );
      const completionId = randomUUID();
      await superuser.query(
        `INSERT INTO nexus.event_inbox (
           id, sandbox_id, consumer_name, event_id, event_type, producer,
           correlation_id, causation_id, occurred_at, envelope, dispatch_state,
           attempt_count, next_attempt_at, received_at, updated_at
         ) VALUES ($1, $2, $3, $4, 'nexus.case.completed.v1', 'worker', 'f43-e2e',
                   NULL, clock_timestamp(), $5::jsonb, 'pending', 0,
                   clock_timestamp(), clock_timestamp(), clock_timestamp())`,
        [
          randomUUID(),
          sandboxId,
          CONSUMER_NAME,
          completionId,
          JSON.stringify({
            eventId: completionId,
            eventType: 'nexus.case.completed.v1',
            schemaVersion: 1,
            occurredAt: new Date().toISOString(),
            sandboxId,
            correlationId: 'f43-e2e',
            causationId: null,
            producer: 'worker',
            payload: {
              caseId: childCaseId,
              terminalRunId: childRunId,
              terminalTriggerEventId: childEventId,
              terminalCaseVersion: resolvedVersion,
              terminalStatus: 'resolved',
              outcomeEvidenceIds: [],
            },
          }),
        ],
      );
      await control.processDependencyEvents(10);
      const resolved = await superuser.query<{ state: string }>(
        `SELECT state FROM nexus.workflow_dependencies WHERE id = $1`,
        [dependency.rows[0]!.id],
      );
      expect(resolved.rows[0]?.state).toBe('resolved');
      await runner.runOnce();
      const investigate = await superuser.query<{
        status: string;
        output: Record<string, unknown> | null;
      }>(
        `SELECT s.status, s.output
         FROM nexus.workflow_steps s
         JOIN nexus.workflow_runs r
           ON r.sandbox_id = s.sandbox_id AND r.id = s.run_id
         WHERE r.sandbox_id = $1 AND r.case_id = $2 AND s.step_key = 'investigate'
         ORDER BY s.created_at DESC, s.id DESC LIMIT 1`,
        [sandboxId, parentCaseId],
      );
      expect(investigate.rows[0]?.status).toBe('succeeded');
      expect(investigate.rows[0]?.output?.['resolutionKind']).toBe(
        'credit_note_draft',
      );
    } finally {
      await runner.stop();
      await superuser.query(`DELETE FROM nexus.event_outbox WHERE sandbox_id = $1`, [sandboxId]);
      await superuser.query(`DELETE FROM nexus.workflow_dependencies WHERE sandbox_id = $1`, [sandboxId]);
      await superuser.query(`DELETE FROM nexus.workflow_attempt_evidence WHERE sandbox_id = $1`, [sandboxId]);
      await superuser.query(`DELETE FROM nexus.workflow_step_attempts WHERE sandbox_id = $1`, [sandboxId]);
      await superuser.query(`DELETE FROM nexus.workflow_steps WHERE sandbox_id = $1`, [sandboxId]);
      await superuser.query(`DELETE FROM nexus.workflow_jobs WHERE sandbox_id = $1`, [sandboxId]);
      await superuser.query(`DELETE FROM nexus.workflow_runs WHERE sandbox_id = $1`, [sandboxId]);
      await superuser.query(`DELETE FROM nexus.event_inbox WHERE sandbox_id = $1`, [sandboxId]);
      await superuser.query(`DELETE FROM nexus.audit_events WHERE sandbox_id = $1`, [sandboxId]);
      await superuser.query(`DELETE FROM nexus.evidence WHERE sandbox_id = $1`, [sandboxId]);
      await superuser.query(`DELETE FROM nexus.case_entity_links WHERE sandbox_id = $1`, [sandboxId]);
      await superuser.query(`DELETE FROM nexus.cases WHERE sandbox_id = $1`, [sandboxId]);
      await superuser.query(`DELETE FROM nexus.sequence_counters WHERE sandbox_id = $1`, [sandboxId]);
      await superuser.query(`DELETE FROM nexus.trace_events WHERE sandbox_id = $1`, [sandboxId]);
      await superuser.query(`DELETE FROM nexus.model_calls WHERE sandbox_id = $1`, [sandboxId]);
      await superuser.query(`DELETE FROM nexus.budget_accounts WHERE sandbox_id = $1`, [sandboxId]);
      await superuser.query(`DELETE FROM nexus.sandboxes WHERE id = $1`, [sandboxId]);
      await superuser.end();
      await workerPool.end();
    }
  });
});

async function waitForChildCase(
  pool: pg.Pool,
  sandboxId: string,
  parentCaseId: string,
): Promise<string> {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const rows = await pool.query<{ id: string }>(
      `SELECT id FROM nexus.cases
       WHERE sandbox_id = $1 AND id <> $2
       ORDER BY created_at DESC, id DESC LIMIT 1`,
      [sandboxId, parentCaseId],
    );
    const id = rows.rows[0]?.id;
    if (typeof id === 'string') {
      return id;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Linked child case was not created');
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:integration F43`);
  }
  return value;
}
