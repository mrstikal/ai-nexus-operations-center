import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Client, Pool as PgPoolType } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ActionPlanItemSchema,
  canonicalizeEnterpriseCommandItem,
  type ActionPlanItem,
  type EnterpriseCommandReceipt,
  type EnterpriseCommandRequest,
  type PolicyBundle,
} from '@nexus/contracts';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import { validatePolicyBundle } from '@nexus/domain/policies/action-validation';
import { computeRequiredApprovalRoles } from '@nexus/domain/policies/approvals';
import { ActionExecutor } from '@nexus/application/actions/executor';
import { ReconcileService } from '@nexus/application/actions/reconcile';
import { CancelPlanService } from '@nexus/application/actions/cancel-plan';
import { computePlanHash } from '@nexus/application/actions/revision-hash';
import type { EnterpriseCommandPort } from '@nexus/application/ports/enterprise';
import { createNexusDb } from '@nexus/db/connection';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createExecutionStore } from '@nexus/db/repositories/executions';
import { createReconciliationStore } from '@nexus/db/repositories/recovery';
import { createSandboxResetStore } from '@nexus/db/repositories/sandbox-reset';
import { DemoResetRunner, DemoResetService } from '@nexus/application/demo/reset';
import type { SandboxLifecyclePort } from '@nexus/application/demo/reset';
import { EnterpriseCommandHttpClient } from '@nexus/integrations/enterprise/client';
import {
  applyMigrations as applyEnterpriseMigrations,
  loadMigrations as loadEnterpriseMigrations,
} from '@nexus/enterprise-db/migrate';
import {
  INITIAL_ENTERPRISE_SANDBOX,
  seedEnterpriseSupply,
} from '@nexus/enterprise-db/seed';
import { spawnTestApp, type SpawnedTestApp } from '../helpers/faults.js';

const { Client: PgClient, Pool: PgPool } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const simulatorEntry = path.join(root, 'apps/enterprise-sim/dist/main.js');
const fixturesDirectory = path.join(root, 'fixtures/company');
const policyBundlePath = path.join(root, 'config/policies/northstar-v1.json');
const policyTextPath = path.join(root, 'fixtures/knowledge/northstar-v1.md');
const SANDBOX_ID = INITIAL_ENTERPRISE_SANDBOX.id;
const OPS_USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const FINANCE_USER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SUPPLIER_RHINE = '10000000-0000-4000-8000-000000000002';
const PRODUCT_MONITOR_27 = '20000000-0000-4000-8000-000000000001';
const AGREEMENT_RHINE_MONITOR = '40000000-0000-4000-8000-000000000002';
const SOURCE_PURCHASE_ORDER = '50000000-0000-4000-8000-000000000001';

interface EvidenceRecord {
  readonly scenario: string;
  readonly repetition: number;
  readonly revisionId?: string;
  readonly receiptKeys?: string[];
  readonly effectCount?: number;
  readonly elapsedMs: number;
}

const evidence: EvidenceRecord[] = [];

function recordEvidence(record: EvidenceRecord): void {
  evidence.push(record);
  console.log(`F61_EVIDENCE ${JSON.stringify(record)}`);
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:integration F61`);
  }
  return value;
}

function pgConfig(user: string, password: string) {
  return {
    host: requiredEnv('NEXUS_TEST_PG_HOST'),
    port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
    database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    user,
    password,
    application_name: 'f61-command-recovery-test',
    connectionTimeoutMillis: 5000,
  };
}

let superuser: Client;
let nexusMigrator: Client;
let enterpriseMigrator: Client;
let workerPool: PgPoolType;
let workerDb: ReturnType<typeof createNexusDb>;
let executionStore: ReturnType<typeof createExecutionStore>;
let reconciliationStore: ReturnType<typeof createReconciliationStore>;
let resetStore: ReturnType<typeof createSandboxResetStore>;
let resetService: DemoResetService;
let policy: { bundle: PolicyBundle; contentHash: string };
let simulator: SpawnedTestApp;
let simulatorBase: string;
let commandPort: EnterpriseCommandHttpClient;

const policySource = {
  async load() {
    return {
      bundle: policy.bundle,
      contentHash: policy.contentHash,
      canonicalTextPath: policy.bundle.canonicalText.path,
      canonicalTextHash: policy.bundle.canonicalText.sha256,
    };
  },
};

async function dbAll<T>(sql: string, parameters: unknown[] = []): Promise<T[]> {
  return (await superuser.query(sql, parameters)).rows as T[];
}

async function dbOne<T>(sql: string, parameters: unknown[] = []): Promise<T> {
  const rows = await dbAll<T>(sql, parameters);
  if (!rows[0]) {
    throw new Error('Expected one database row');
  }
  return rows[0];
}

async function count(sql: string, parameters: unknown[] = []): Promise<number> {
  return (await dbOne<{ count: number }>(sql, parameters)).count;
}

function loadPolicy(): { bundle: PolicyBundle; contentHash: string } {
  const textHash = createHash('sha256').update(readFileSync(policyTextPath)).digest('hex');
  const parsed = JSON.parse(readFileSync(policyBundlePath, 'utf8')) as unknown;
  const bundle = validatePolicyBundle(parsed, textHash);
  return { bundle, contentHash: canonicalJsonSha256(bundle) };
}

async function createEvidence(input: {
  caseId: string;
  type: string;
  id: string;
  version: number;
  reference: string;
}): Promise<string> {
  const id = randomUUID();
  await superuser.query(
    `INSERT INTO nexus.evidence
       (id, sandbox_id, case_id, kind, source_status, source_system, source_type,
        source_id, source_version, source_sandbox_id, content_hash, locator,
        captured_facts, missing_reason, captured_at)
     VALUES ($1, $2, $3, 'enterprise_snapshot', 'available', 'enterprise', $4, $5, $6, $2, $7, NULL, $8::jsonb, NULL, clock_timestamp())`,
    [
      id,
      SANDBOX_ID,
      input.caseId,
      input.type,
      input.id,
      input.version,
      createHash('sha256').update(input.type + input.id).digest('hex'),
      JSON.stringify({ reference: input.reference }),
    ],
  );
  return id;
}

interface Fixture {
  readonly caseId: string;
  readonly proposalId: string;
  readonly revisionId: string;
  readonly items: readonly ActionPlanItem[];
  readonly planHash: string;
  readonly references: Record<string, string>;
  readonly receiptsBefore: number;
  readonly communicationsBefore: number;
}

type PlanBase = ActionPlanItem['baseExpectedVersions'][number];

async function enterpriseBaseVersions(sourcePurchaseOrderId = SOURCE_PURCHASE_ORDER): Promise<{
  versions: PlanBase[];
  references: Record<string, string>;
  supplierVersion: number;
  unitPriceMinor: string;
}> {
  const supplier = await dbOne<{ version: number; reference: string }>(
    'SELECT version, reference FROM enterprise.suppliers WHERE sandbox_id = $1 AND id = $2',
    [SANDBOX_ID, SUPPLIER_RHINE],
  );
  const source = await dbOne<{ version: number; reference: string }>(
    'SELECT version, reference FROM enterprise.purchase_orders WHERE sandbox_id = $1 AND id = $2',
    [SANDBOX_ID, sourcePurchaseOrderId],
  );
  const product = await dbOne<{ version: number; sku: string }>(
    'SELECT version, sku FROM enterprise.products WHERE sandbox_id = $1 AND id = $2',
    [SANDBOX_ID, PRODUCT_MONITOR_27],
  );
  const agreement = await dbOne<{ version: number; reference: string; unit_price_minor: string }>(
    'SELECT version, reference, unit_price_minor FROM enterprise.agreements WHERE sandbox_id = $1 AND id = $2',
    [SANDBOX_ID, AGREEMENT_RHINE_MONITOR],
  );
  const inventory = await dbOne<{ version: number }>(
    'SELECT version FROM enterprise.inventory WHERE sandbox_id = $1 AND product_id = $2',
    [SANDBOX_ID, PRODUCT_MONITOR_27],
  );
  return {
    versions: [
      { system: 'enterprise', type: 'supplier', id: SUPPLIER_RHINE, version: supplier.version },
      { system: 'enterprise', type: 'purchase_order', id: sourcePurchaseOrderId, version: source.version },
      { system: 'enterprise', type: 'product', id: PRODUCT_MONITOR_27, version: product.version },
      { system: 'enterprise', type: 'agreement', id: AGREEMENT_RHINE_MONITOR, version: agreement.version },
      { system: 'enterprise', type: 'inventory', id: PRODUCT_MONITOR_27, version: inventory.version },
    ],
    references: {
      [`supplier:${SUPPLIER_RHINE}`]: supplier.reference,
      [`purchase_order:${sourcePurchaseOrderId}`]: source.reference,
      [`product:${PRODUCT_MONITOR_27}`]: product.sku,
      [`agreement:${AGREEMENT_RHINE_MONITOR}`]: agreement.reference,
    },
    supplierVersion: supplier.version,
    unitPriceMinor: agreement.unit_price_minor,
  };
}

function poItem(
  itemId: string,
  evidenceIds: string[],
  versions: PlanBase[],
  unitPriceMinor: string,
  quantity: number,
): ActionPlanItem {
  return {
    itemId,
    target: versions[1]!,
    evidenceIds,
    payload: {
      kind: 'enterprise.create_purchase_order',
      supplierId: SUPPLIER_RHINE,
      sourcePurchaseOrderId: SOURCE_PURCHASE_ORDER,
      lines: [
        {
          productId: PRODUCT_MONITOR_27,
          quantity,
          agreementId: AGREEMENT_RHINE_MONITOR,
          unitPriceMinor,
          arrivalAt: '2026-12-01T09:00:00.000Z',
        },
      ],
      expediteChargeMinor: '0',
    },
    dependsOnItemIds: [],
    baseExpectedVersions: versions,
  };
}

async function createFixture(twoOrders = false, withMessage = false): Promise<Fixture> {
  const caseId = randomUUID();
  await superuser.query(
    `INSERT INTO nexus.cases
       (id, sandbox_id, title, summary, status, version, created_at, updated_at)
     VALUES ($1,$2,'F61 command recovery',NULL,'needs_approval',2,clock_timestamp(),clock_timestamp())`,
    [caseId, SANDBOX_ID],
  );
  const base = await enterpriseBaseVersions();
  const references: Record<string, string> = { ...base.references };
  const supplier = await createEvidence({ caseId, type: 'supplier', id: SUPPLIER_RHINE, version: base.supplierVersion, reference: references[`supplier:${SUPPLIER_RHINE}`]! });
  const source = await createEvidence({ caseId, type: 'purchase_order', id: SOURCE_PURCHASE_ORDER, version: base.versions[1]!.version, reference: references[`purchase_order:${SOURCE_PURCHASE_ORDER}`]! });
  const product = await createEvidence({ caseId, type: 'product', id: PRODUCT_MONITOR_27, version: base.versions[2]!.version, reference: references[`product:${PRODUCT_MONITOR_27}`]! });
  const agreement = await createEvidence({ caseId, type: 'agreement', id: AGREEMENT_RHINE_MONITOR, version: base.versions[3]!.version, reference: references[`agreement:${AGREEMENT_RHINE_MONITOR}`]! });
  const evidenceIds = [supplier, source, product, agreement];
  // Two line orders at the agreement price must cross the EUR 500 finance threshold.
  const price = BigInt(base.unitPriceMinor);
  const quantity = Number((50001n + 2n * price - 1n) / (2n * price)) + 1;
  const items: ActionPlanItem[] = [
    poItem(randomUUID(), evidenceIds, base.versions, base.unitPriceMinor, quantity),
  ];
  if (twoOrders) {
    const secondSourceId = await dbOne<{ id: string; reference: string; version: number }>(
      `SELECT id, reference, version FROM enterprise.purchase_orders
        WHERE sandbox_id = $1 AND id <> $2 AND status IN ('open', 'partially_received')
        ORDER BY id LIMIT 1`,
      [SANDBOX_ID, SOURCE_PURCHASE_ORDER],
    );
    // versions independent, as a real two-order procurement would.
    const secondAgreement = await dbOne<{
      id: string;
      supplier_id: string;
      product_id: string;
      reference: string;
      version: number;
      unit_price_minor: string;
    }>(
      `SELECT id, supplier_id, product_id, reference, version, unit_price_minor
         FROM enterprise.agreements
        WHERE sandbox_id = $1 AND product_id <> $2
        ORDER BY id LIMIT 1`,
      [SANDBOX_ID, PRODUCT_MONITOR_27],
    );
    const secondSupplier = await dbOne<{ reference: string; version: number }>(
      'SELECT reference, version FROM enterprise.suppliers WHERE sandbox_id = $1 AND id = $2',
      [SANDBOX_ID, secondAgreement.supplier_id],
    );
    const secondSupplierEvidence = await createEvidence({
      caseId,
      type: 'supplier',
      id: secondAgreement.supplier_id,
      version: secondSupplier.version,
      reference: secondSupplier.reference,
    });
    const secondProduct = await dbOne<{ id: string; sku: string; version: number }>(
      'SELECT id, sku, version FROM enterprise.products WHERE sandbox_id = $1 AND id = $2',
      [SANDBOX_ID, secondAgreement.product_id],
    );
    const secondInventory = await dbOne<{ version: number }>(
      'SELECT version FROM enterprise.inventory WHERE sandbox_id = $1 AND product_id = $2',
      [SANDBOX_ID, secondProduct.id],
    );
    const secondVersions: PlanBase[] = [
      { system: 'enterprise', type: 'supplier', id: secondAgreement.supplier_id, version: secondSupplier.version },
      { system: 'enterprise', type: 'purchase_order', id: secondSourceId.id, version: secondSourceId.version },
      { system: 'enterprise', type: 'product', id: secondProduct.id, version: secondProduct.version },
      { system: 'enterprise', type: 'agreement', id: secondAgreement.id, version: secondAgreement.version },
      { system: 'enterprise', type: 'inventory', id: secondProduct.id, version: secondInventory.version },
    ];
    Object.assign(references, {
      [`supplier:${secondAgreement.supplier_id}`]: secondSupplier.reference,
      [`purchase_order:${secondSourceId.id}`]: secondSourceId.reference,
      [`product:${secondProduct.id}`]: secondProduct.sku,
      [`agreement:${secondAgreement.id}`]: secondAgreement.reference,
    });
    const secondSourceEvidence = await createEvidence({
      caseId,
      type: 'purchase_order',
      id: secondSourceId.id,
      version: secondSourceId.version,
      reference: secondSourceId.reference!,
    });
    const secondProductEvidence = await createEvidence({
      caseId,
      type: 'product',
      id: secondProduct.id,
      version: secondProduct.version,
      reference: secondProduct.sku,
    });
    const secondAgreementEvidence = await createEvidence({
      caseId,
      type: 'agreement',
      id: secondAgreement.id,
      version: secondAgreement.version,
      reference: secondAgreement.reference,
    });
    const secondPrice = BigInt(secondAgreement.unit_price_minor);
    const secondQuantity =
      Number((50001n + 2n * secondPrice - 1n) / (2n * secondPrice)) + 1;
    const secondPo = poItem(
      randomUUID(),
      [secondSupplierEvidence, secondSourceEvidence, secondProductEvidence, secondAgreementEvidence],
      secondVersions,
      secondAgreement.unit_price_minor,
      secondQuantity,
    );
    items.push({
      ...secondPo,
      payload: {
        ...(secondPo.payload as Extract<ActionPlanItem['payload'], { kind: 'enterprise.create_purchase_order' }>),
        supplierId: secondAgreement.supplier_id,
        sourcePurchaseOrderId: secondSourceId.id,
        lines: [
          {
            productId: secondProduct.id,
            quantity: secondQuantity,
            agreementId: secondAgreement.id,
            unitPriceMinor: secondAgreement.unit_price_minor,
            arrivalAt: '2026-12-01T09:00:00.000Z',
          },
        ],
      },
    } as ActionPlanItem);
  }
  if (withMessage) {
    const messageItem: ActionPlanItem = {
      itemId: randomUUID(),
      target: base.versions[0]!,
      evidenceIds: [supplier],
      payload: {
        kind: 'enterprise.send_message',
        recipient: {
          system: 'enterprise',
          type: 'supplier',
          id: SUPPLIER_RHINE,
          version: base.supplierVersion,
        },
        subject: 'Procurement update',
        parts: [{ kind: 'text', text: 'Both orders are being prepared.' }],
      },
      dependsOnItemIds: items.map((item) => item.itemId),
      baseExpectedVersions: [base.versions[0]!],
    };
    items.push(messageItem);
  }
  ActionPlanItemSchema.array().parse(items);
  const planHash = computePlanHash({
    items,
    policyRevision: policy.bundle.revision,
    policyContentHash: policy.contentHash,
  });
  const required = computeRequiredApprovalRoles({
    items,
    priorProcurementMinor: 0n,
    financeThresholdMinor: 50000n,
  });
  expect(required.financeRequired).toBe(true);
  const proposalId = randomUUID();
  const revisionId = randomUUID();
  const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
  await superuser.query('BEGIN');
  try {
    await superuser.query(
      `INSERT INTO nexus.action_proposals
         (id,sandbox_id,case_id,current_revision_id,status,has_procurement,
          created_by_kind,created_by_id,version,created_at,updated_at)
       VALUES ($1,$2,$3,NULL,'approved',true,'human','f61-test',1,clock_timestamp(),clock_timestamp())`,
      [proposalId, SANDBOX_ID, caseId],
    );
    await superuser.query(
      `INSERT INTO nexus.action_revisions
         (id,sandbox_id,proposal_id,revision_number,state,plan_hash,items,required_roles,
          aggregate_impact_minor,is_procurement,policy_revision,policy_content_hash,
          rationale,authored_by_kind,authored_by_id,authored_by_roles,expires_at,created_at,updated_at)
       VALUES ($1,$2,$3,1,'approved',$4,$5::jsonb,$6::jsonb,$7,true,$8,$9,'F61','human','f61-test','[]'::jsonb,$10,clock_timestamp(),clock_timestamp())`,
      [
        revisionId,
        SANDBOX_ID,
        proposalId,
        planHash,
        JSON.stringify(items),
        JSON.stringify(required.requiredRoles),
        required.aggregateImpact?.amountMinor ?? '0',
        policy.bundle.revision,
        policy.contentHash,
        expiresAt,
      ],
    );
    for (const evidenceId of [...new Set(items.flatMap((item) => item.evidenceIds))]) {
      await superuser.query(
        'INSERT INTO nexus.action_revision_evidence (sandbox_id,revision_id,evidence_id) VALUES ($1,$2,$3)',
        [SANDBOX_ID, revisionId, evidenceId],
      );
    }
    await superuser.query('UPDATE nexus.action_proposals SET current_revision_id=$1 WHERE id=$2', [revisionId, proposalId]);
    for (const role of required.requiredRoles) {
      const actorId = role === 'approver_finance' ? FINANCE_USER_ID : OPS_USER_ID;
      await superuser.query(
        `INSERT INTO nexus.approval_decisions
           (id,sandbox_id,proposal_id,action_revision_id,plan_hash,decision,role,required_roles,
            state,actor_kind,actor_id,actor_roles,reason,expires_at,decided_at,superseded_at)
         VALUES ($1,$2,$3,$4,$5,'approve',$6,$7::jsonb,'active','human',$8,$9::jsonb,NULL,$10,clock_timestamp(),NULL)`,
        [
          randomUUID(),
          SANDBOX_ID,
          proposalId,
          revisionId,
          planHash,
          role,
          JSON.stringify(required.requiredRoles),
          actorId,
          JSON.stringify([role]),
          expiresAt,
        ],
      );
    }
    await superuser.query('COMMIT');
  } catch (error) {
    await superuser.query('ROLLBACK');
    throw error;
  }
  return {
    caseId,
    proposalId,
    revisionId,
    items,
    planHash,
    references,
    receiptsBefore: await count('SELECT count(*)::int AS count FROM enterprise.command_receipts WHERE sandbox_id = $1', [SANDBOX_ID]),
    communicationsBefore: await count('SELECT count(*)::int AS count FROM enterprise.communications WHERE sandbox_id = $1', [SANDBOX_ID]),
  };
}

function executor(port: EnterpriseCommandPort): ActionExecutor {
  return new ActionExecutor(executionStore, port, policySource);
}

class CrashAfterCommitPort implements EnterpriseCommandPort {
  readonly failedItemIds: string[] = [];
  constructor(
    private readonly inner: EnterpriseCommandPort,
    private readonly shouldFail: (input: EnterpriseCommandRequest) => boolean = () => true,
  ) {}
  async executeCommand(
    input: EnterpriseCommandRequest,
    options: Parameters<EnterpriseCommandPort['executeCommand']>[1],
  ): Promise<EnterpriseCommandReceipt> {
    const receipt = await this.inner.executeCommand(input, options);
    if (this.shouldFail(input) && !this.failedItemIds.includes(input.itemId)) {
      this.failedItemIds.push(input.itemId);
      throw Object.assign(new Error('simulated crash after remote commit'), { code: 'TIMEOUT' });
    }
    return receipt;
  }
  getCommandReceipt(
    key: string,
    options: Parameters<EnterpriseCommandPort['getCommandReceipt']>[1],
  ): Promise<EnterpriseCommandReceipt> {
    return this.inner.getCommandReceipt(key, options);
  }
}

function commandOptions() {
  return { sandboxId: SANDBOX_ID, correlationId: `f61-${randomUUID()}` };
}

function commandFor(fixture: Fixture, item: ActionPlanItem): EnterpriseCommandRequest {
  const now = Date.now();
  const baseExpectedVersions = item.baseExpectedVersions.map((base) => ({
    ...base,
    reference: fixture.references[`${base.type}:${base.id}`] ?? null,
  })) as never;
  const payloadTemplate = item.payload as never;
  return {
    sandboxId: SANDBOX_ID,
    actionRevisionId: fixture.revisionId,
    itemId: item.itemId,
    planHash: fixture.planHash,
    itemHash: createHash('sha256')
      .update(
        canonicalizeEnterpriseCommandItem({ payloadTemplate, baseExpectedVersions }),
      )
      .digest('hex'),
    baseExpectedVersions,
    payloadTemplate,
    priorReceiptKeys: [],
    executeBefore: new Date(now + 15_000).toISOString(),
    authorizationValidUntil: new Date(now + 30_000).toISOString(),
  };
}

function receiptKeyFor(fixture: Fixture, item: ActionPlanItem): string {
  return `${SANDBOX_ID}:${fixture.revisionId}:${item.itemId}:${item.payload.kind}`;
}

function rehash(request: EnterpriseCommandRequest): void {
  request.itemHash = createHash('sha256')
    .update(
      canonicalizeEnterpriseCommandItem({
        payloadTemplate: request.payloadTemplate,
        baseExpectedVersions: request.baseExpectedVersions,
      }),
    )
    .digest('hex');
}

function lifecyclePort(calls: string[]): SandboxLifecyclePort {
  const call = (route: string): Promise<Response> =>
    fetch(`${simulatorBase}/internal/sandboxes/${route}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${requiredEnv('NEXUS_TEST_ENTERPRISE_LIFECYCLE_TOKEN')}`,
      },
      body: JSON.stringify({ sandboxId: SANDBOX_ID }),
    });
  return {
    async freeze() {
      calls.push('freeze');
      const response = await call(`${SANDBOX_ID}/freeze`);
      if (!response.ok) {
        throw new Error(`Freeze failed with ${response.status}: ${await response.text()}`);
      }
      return (await response.json()) as never;
    },
    async seed() {
      calls.push('seed');
      throw new Error('Reset must not seed a generation while effects are unresolved');
    },
    async activate() {
      calls.push('activate');
      throw new Error('Reset must not activate a generation while effects are unresolved');
    },
    async retire() {
      calls.push('retire');
      throw new Error('Reset must not retire a sandbox while effects are unresolved');
    },
  };
}

beforeAll(async () => {
  superuser = new PgClient(pgConfig(requiredEnv('NEXUS_TEST_SUPERUSER_USER'), requiredEnv('NEXUS_TEST_SUPERUSER_PASSWORD')));
  nexusMigrator = new PgClient(pgConfig(requiredEnv('NEXUS_TEST_NEXUS_MIGRATOR_USER'), requiredEnv('NEXUS_TEST_NEXUS_MIGRATOR_PASSWORD')));
  enterpriseMigrator = new PgClient(pgConfig(requiredEnv('NEXUS_TEST_ENTERPRISE_MIGRATOR_USER'), requiredEnv('NEXUS_TEST_ENTERPRISE_MIGRATOR_PASSWORD')));
  await superuser.connect();
  await nexusMigrator.connect();
  await enterpriseMigrator.connect();
  await applyMigrations(nexusMigrator, {
    schema: 'nexus',
    migrations: loadMigrations(path.join(root, 'packages/db/migrations')),
  });
  await applyEnterpriseMigrations(enterpriseMigrator, {
    schema: 'enterprise',
    migrations: loadEnterpriseMigrations(path.join(root, 'packages/enterprise-db/migrations')),
  });
  await seedEnterpriseSupply(enterpriseMigrator, { fixturesDirectory });
  await enterpriseMigrator.end();
  workerPool = new PgPool(pgConfig(requiredEnv('NEXUS_TEST_NEXUS_WORKER_USER'), requiredEnv('NEXUS_TEST_NEXUS_WORKER_PASSWORD')));
  workerDb = createNexusDb(workerPool);
  executionStore = createExecutionStore(workerDb);
  reconciliationStore = createReconciliationStore(workerDb);
  resetStore = createSandboxResetStore(workerDb);
  resetService = new DemoResetService(resetStore);
  policy = loadPolicy();
  await superuser.query(
    `INSERT INTO nexus.users
       (id,username,display_name,password_hash,password_salt,password_params,is_active,created_at,updated_at)
     VALUES ($1,'f61-ops','F61 Ops','x','x','{"n":1,"r":1,"p":1,"keylen":1}'::jsonb,true,clock_timestamp(),clock_timestamp())
     ON CONFLICT (id) DO NOTHING`,
    [OPS_USER_ID],
  );
  await superuser.query(
    `INSERT INTO nexus.users
       (id,username,display_name,password_hash,password_salt,password_params,is_active,created_at,updated_at)
     VALUES ($1,'f61-finance','F61 Finance','x','x','{"n":1,"r":1,"p":1,"keylen":1}'::jsonb,true,clock_timestamp(),clock_timestamp())
     ON CONFLICT (id) DO NOTHING`,
    [FINANCE_USER_ID],
  );
  for (const role of ['approver_ops', 'approver_finance']) {
    const userId = role === 'approver_finance' ? FINANCE_USER_ID : OPS_USER_ID;
    await superuser.query(
      'INSERT INTO nexus.user_roles (user_id,role) VALUES ($1,$2) ON CONFLICT DO NOTHING',
      [userId, role],
    );
  }
  simulator = spawnTestApp(simulatorEntry, {
    ENTERPRISE_DB_HOST: requiredEnv('NEXUS_TEST_PG_HOST'),
    ENTERPRISE_DB_PORT: requiredEnv('NEXUS_TEST_PG_PORT'),
    ENTERPRISE_DB_NAME: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    ENTERPRISE_APP_DB_USER: requiredEnv('NEXUS_TEST_ENTERPRISE_APP_USER'),
    ENTERPRISE_APP_DB_PASSWORD: requiredEnv('NEXUS_TEST_ENTERPRISE_APP_PASSWORD'),
    ENTERPRISE_SIM_READ_TOKEN: requiredEnv('NEXUS_TEST_ENTERPRISE_READ_TOKEN'),
    ENTERPRISE_SIM_COMMAND_TOKEN: requiredEnv('NEXUS_TEST_ENTERPRISE_COMMAND_TOKEN'),
    ENTERPRISE_SIM_LIFECYCLE_TOKEN: requiredEnv('NEXUS_TEST_ENTERPRISE_LIFECYCLE_TOKEN'),
  });
  const port = await simulator.waitForOutput(/ENTERPRISE_SIM_READY port=(\d+)/);
  simulatorBase = `http://127.0.0.1:${port[1]}`;
  commandPort = new EnterpriseCommandHttpClient({
    baseUrl: simulatorBase,
    token: requiredEnv('NEXUS_TEST_ENTERPRISE_COMMAND_TOKEN'),
  });
}, 180_000);

afterAll(async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const evidenceFile = path.join(process.cwd(), 'agent-memory', '.f61-evidence.json');
  mkdirSync(path.dirname(evidenceFile), { recursive: true });
  writeFileSync(evidenceFile, JSON.stringify({ capturedAt: new Date().toISOString(), evidence }, null, 2));
  console.log(`F61_EVIDENCE_FILE ${evidenceFile}`);
  await simulator?.stop();
  await workerPool?.end();
  await nexusMigrator?.end();
  await superuser?.end();
});

beforeEach(async () => {
  await superuser.query(
    `TRUNCATE TABLE
       nexus.action_reanalysis_handoffs, nexus.action_partial_effects,
       nexus.execution_reconciliations, nexus.execution_attempt_payloads,
       nexus.case_notes, nexus.action_execution_entity_changes,
       nexus.action_execution_receipts, nexus.action_execution_attempts,
       nexus.action_executions, nexus.case_resolutions, nexus.action_revision_requests,
       nexus.approval_decisions, nexus.action_command_idempotency,
       nexus.action_revision_evidence, nexus.action_revisions, nexus.action_proposals,
       nexus.policy_bundles, nexus.audit_events, nexus.trace_events,
       nexus.evidence, nexus.cases
     CASCADE`,
  );
});

describe('F61 command, partial-plan and reset recovery gate', () => {
  it('executes a two-order plus message plan exactly once against the real simulator', async () => {
    for (let repetition = 0; repetition < 3; repetition += 1) {
    const startedAt = Date.now();
    const fixture = await createFixture(true, true);
    const instance = executor(commandPort);
    for (let step = 0; step < 6; step += 1) {
      await instance.processOnce();
    }
    const executions = await dbAll<{ state: string; attempt_count: number }>(
      'SELECT state, attempt_count FROM nexus.action_executions WHERE action_revision_id = $1',
      [fixture.revisionId],
    );
    expect(executions.length).toBeGreaterThanOrEqual(1);
    expect(executions.some((row) => row.state === 'succeeded')).toBe(true);
    const receipts = await dbAll<{ item_id: string; idempotency_key: string; prior_receipt_keys: string[]; command_kind: string }>(
      'SELECT item_id, idempotency_key, prior_receipt_keys, command_kind FROM enterprise.command_receipts WHERE sandbox_id = $1 AND action_revision_id = $2 ORDER BY command_kind',
      [SANDBOX_ID, fixture.revisionId],
    );
    expect(receipts).toHaveLength(3);
    const poReceipts = receipts.filter((row) => row.command_kind === 'enterprise.create_purchase_order');
    const message = receipts.find((row) => row.command_kind === 'enterprise.send_message');
    expect(poReceipts).toHaveLength(2);
    expect(message).toBeDefined();
    for (const po of poReceipts) {
      expect(message?.prior_receipt_keys).toContain(po.idempotency_key);
    }
    expect(
      await count('SELECT count(*)::int AS count FROM enterprise.communications WHERE sandbox_id = $1', [SANDBOX_ID]),
    ).toBe(fixture.communicationsBefore + 1);
    const receiptsAfterFirst = receipts.length;
    await instance.processOnce();
    expect(
      await count('SELECT count(*)::int AS count FROM enterprise.command_receipts WHERE sandbox_id = $1 AND action_revision_id = $2', [SANDBOX_ID, fixture.revisionId]),
    ).toBe(receiptsAfterFirst);
    recordEvidence({
      scenario: 'two-orders-plus-message',
      repetition,
      revisionId: fixture.revisionId,
      receiptKeys: receipts.map((row) => row.idempotency_key),
      effectCount: receipts.length,
      elapsedMs: Date.now() - startedAt,
    });
    }
  }, 120_000);

  it('returns the held receipt for duplicate real commands with one effect, three repetitions', async () => {
    for (let repetition = 0; repetition < 3; repetition += 1) {
      const startedAt = Date.now();
      const fixture = await createFixture(false, false);
      const item = fixture.items[0]!;
      const request = commandFor(fixture, item);
      const key = receiptKeyFor(fixture, item);
      await expect(commandPort.getCommandReceipt(key, commandOptions())).rejects.toMatchObject({ code: 'NOT_FOUND' });
      const first = await commandPort.executeCommand(request, commandOptions());
      const second = await commandPort.executeCommand(request, commandOptions());
      expect(second.id).toBe(first.id);
      expect(second.idempotencyKey).toBe(key);
      expect(
        await count('SELECT count(*)::int AS count FROM enterprise.command_receipts WHERE sandbox_id = $1 AND idempotency_key = $2', [SANDBOX_ID, key]),
      ).toBe(1);
      expect(
        await count('SELECT count(*)::int AS count FROM enterprise.purchase_orders WHERE sandbox_id = $1 AND id = $2', [SANDBOX_ID, first.result.id]),
      ).toBe(1);
      const held = await commandPort.getCommandReceipt(key, commandOptions());
      expect(held.id).toBe(first.id);
      recordEvidence({
        scenario: 'duplicate-command-identity',
        repetition,
        revisionId: fixture.revisionId,
        receiptKeys: [key],
        effectCount: 1,
        elapsedMs: Date.now() - startedAt,
      });
    }
  }, 180_000);

  it('reconciles a crash after the remote commit without reissuing, three repetitions', async () => {
    for (let repetition = 0; repetition < 3; repetition += 1) {
      const startedAt = Date.now();
      const fixture = await createFixture(false, false);
      const crashPort = new CrashAfterCommitPort(commandPort);
      await executor(crashPort).processOnce();
      const unknown = await dbOne<{ state: string }>(
        'SELECT state FROM nexus.action_executions WHERE action_revision_id = $1',
        [fixture.revisionId],
      );
      expect(unknown.state).toBe('unknown');
      expect(crashPort.failedItemIds).toHaveLength(1);
      const reconciler = new ReconcileService(reconciliationStore, commandPort, policySource);
      await reconciler.processOnce();
      const reconciled = await dbOne<{ state: string; attempt_count: number }>(
        'SELECT state, attempt_count FROM nexus.action_executions WHERE action_revision_id = $1',
        [fixture.revisionId],
      );
      expect(reconciled).toEqual({ state: 'succeeded', attempt_count: 1 });
      const receipts = await count(
        'SELECT count(*)::int AS count FROM enterprise.command_receipts WHERE sandbox_id = $1 AND action_revision_id = $2',
        [SANDBOX_ID, fixture.revisionId],
      );
      expect(receipts).toBe(1);
      await reconciler.processOnce();
      expect(
        await count('SELECT count(*)::int AS count FROM enterprise.command_receipts WHERE sandbox_id = $1 AND action_revision_id = $2', [SANDBOX_ID, fixture.revisionId]),
      ).toBe(receipts);
      recordEvidence({
        scenario: 'crash-after-remote-commit',
        repetition,
        revisionId: fixture.revisionId,
        effectCount: receipts,
        elapsedMs: Date.now() - startedAt,
      });
    }
  }, 180_000);

  it('rejects a delayed or stale real command without an effect', async () => {
    for (let repetition = 0; repetition < 3; repetition += 1) {
    const startedAt = Date.now();
    const fixture = await createFixture(false, false);
    const item = fixture.items[0]!;
    const before = await count('SELECT count(*)::int AS count FROM enterprise.purchase_orders WHERE sandbox_id = $1', [SANDBOX_ID]);
    const delayed = commandFor(fixture, item);
    delayed.executeBefore = new Date(Date.now() - 5_000).toISOString();
    delayed.authorizationValidUntil = new Date(Date.now() - 1_000).toISOString();
    await expect(commandPort.executeCommand(delayed, commandOptions())).rejects.toMatchObject({
      code: 'APPROVAL_EXPIRED',
    });
    const stale = commandFor(fixture, item);
    stale.baseExpectedVersions = stale.baseExpectedVersions.map((base) =>
      base.type === 'supplier' ? { ...base, version: base.version + 1 } : base,
    );
    rehash(stale);
    await expect(commandPort.executeCommand(stale, commandOptions())).rejects.toMatchObject({
      code: 'STALE_STATE',
    });
    expect(
      await count('SELECT count(*)::int AS count FROM enterprise.purchase_orders WHERE sandbox_id = $1', [SANDBOX_ID]),
    ).toBe(before);
    expect(
      await count('SELECT count(*)::int AS count FROM enterprise.command_receipts WHERE sandbox_id = $1 AND action_revision_id = $2', [SANDBOX_ID, fixture.revisionId]),
    ).toBe(0);
    recordEvidence({
      scenario: 'delayed-and-stale-command',
      repetition,
      revisionId: fixture.revisionId,
      effectCount: 0,
      elapsedMs: Date.now() - startedAt,
    });
    }
  }, 120_000);

  it('suppresses the dependent message when a predecessor stays unknown', async () => {
    for (let repetition = 0; repetition < 3; repetition += 1) {
    const startedAt = Date.now();
    const fixture = await createFixture(true, true);
    const firstPo = fixture.items.find((item) => item.payload.kind === 'enterprise.create_purchase_order')!;
    const crashPort = new CrashAfterCommitPort(commandPort, (input) => input.itemId === firstPo.itemId);
    await executor(crashPort).processOnce();
    const attempt = await dbOne<{ id: string }>(
      `SELECT attempt.id FROM nexus.action_execution_attempts attempt
       JOIN nexus.action_executions execution ON execution.id = attempt.execution_id
       WHERE execution.action_revision_id = $1 AND execution.state = 'unknown'
       ORDER BY attempt.attempt_number DESC LIMIT 1`,
      [fixture.revisionId],
    );
    await superuser.query(
      `UPDATE nexus.execution_attempt_payloads
       SET execute_before = clock_timestamp() - interval '30 seconds'
       WHERE attempt_id = $1`,
      [attempt.id],
    );
    await executor(commandPort).processOnce();
    expect(
      await count('SELECT count(*)::int AS count FROM enterprise.communications WHERE sandbox_id = $1', [SANDBOX_ID]),
    ).toBe(fixture.communicationsBefore);
    expect(
      await count(
        "SELECT count(*)::int AS count FROM enterprise.command_receipts WHERE sandbox_id = $1 AND action_revision_id = $2 AND command_kind = 'enterprise.send_message'",
        [SANDBOX_ID, fixture.revisionId],
      ),
    ).toBe(0);
    expect(
      await count(
        'SELECT count(*)::int AS count FROM enterprise.command_receipts WHERE sandbox_id = $1 AND action_revision_id = $2',
        [SANDBOX_ID, fixture.revisionId],
      ),
    ).toBeGreaterThanOrEqual(1);
    const execution = await dbOne<{ state: string }>(
      'SELECT state FROM nexus.action_executions WHERE action_revision_id = $1',
      [fixture.revisionId],
    );
    expect(['unknown', 'partial_failure', 'cancelled']).toContain(execution.state);
    recordEvidence({
      scenario: 'failed-prerequisite-suppresses-message',
      repetition,
      revisionId: fixture.revisionId,
      effectCount: 0,
      elapsedMs: Date.now() - startedAt,
    });
    }
  }, 120_000);

  it('preserves prior effects in a partial-correction handoff after cancellation', async () => {
    for (let repetition = 0; repetition < 3; repetition += 1) {
    const startedAt = Date.now();
    const fixture = await createFixture(true, false);
    // First item succeeds against the real simulator; the second response is
    // lost before the local commit, leaving one real prior effect.
    let executed = 0;
    const firstThenLost: EnterpriseCommandPort = {
      executeCommand: async (input, options) => {
        executed += 1;
        if (executed > 1) {
          throw Object.assign(new Error('response lost'), { code: 'TIMEOUT' });
        }
        return commandPort.executeCommand(input, options);
      },
      getCommandReceipt: (key, options) => commandPort.getCommandReceipt(key, options),
    };
    for (let step = 0; step < 6; step += 1) {
      await executor(firstThenLost).processOnce();
      const unknown = await count(
        "SELECT count(*)::int AS count FROM nexus.action_executions WHERE action_revision_id = $1 AND state = 'unknown'",
        [fixture.revisionId],
      );
      if (unknown > 0) {
        break;
      }
    }
    expect(
      await count(
        "SELECT count(*)::int AS count FROM nexus.action_executions WHERE action_revision_id = $1 AND state = 'unknown'",
        [fixture.revisionId],
      ),
    ).toBeGreaterThanOrEqual(1);
    await superuser.query("UPDATE nexus.cases SET status = 'cancelled' WHERE id = $1", [fixture.caseId]);
    const reconciler = new ReconcileService(reconciliationStore, {
      async executeCommand() {
        throw new Error('must not reissue');
      },
      async getCommandReceipt() {
        throw Object.assign(new Error('not found'), { code: 'NOT_FOUND' });
      },
    }, policySource);
    const attemptId = await dbOne<{ id: string }>(
      `SELECT attempt.id FROM nexus.action_execution_attempts attempt
       JOIN nexus.action_executions execution ON execution.id = attempt.execution_id
       WHERE execution.action_revision_id = $1 AND execution.state = 'unknown'
       ORDER BY attempt.attempt_number DESC LIMIT 1`,
      [fixture.revisionId],
    );
    await superuser.query(
      `UPDATE nexus.execution_attempt_payloads SET execute_before = clock_timestamp() - interval '30 seconds' WHERE attempt_id = $1`,
      [attemptId.id],
    );
    await reconciler.processOnce();
    const cancelService = new CancelPlanService(reconciliationStore, { processOnce: async () => false });
    const result = await cancelService.cancel(SANDBOX_ID, fixture.proposalId, 'f61', 'f61');
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('cancel failed');
    }
    const handoff = await dbOne<{
      succeeded_receipt_keys: string[];
      cancelled_item_ids: string[];
      created_proposal_id: string | null;
      state: string;
    }>(
      'SELECT succeeded_receipt_keys, cancelled_item_ids, created_proposal_id, state FROM nexus.action_reanalysis_handoffs WHERE source_revision_id = $1',
      [fixture.revisionId],
    );
    expect(handoff.succeeded_receipt_keys).toHaveLength(1);
    expect(handoff.cancelled_item_ids.length).toBeGreaterThan(0);
    expect(handoff.created_proposal_id).toBeTruthy();
    expect(handoff.state).toBe('consumed');
    const firstEffect = await count(
      'SELECT count(*)::int AS count FROM enterprise.command_receipts WHERE sandbox_id = $1 AND idempotency_key = $2',
      [SANDBOX_ID, handoff.succeeded_receipt_keys[0]!],
    );
    expect(firstEffect).toBe(1);
    recordEvidence({
      scenario: 'partial-correction-handoff',
      repetition,
      revisionId: fixture.revisionId,
      receiptKeys: handoff.succeeded_receipt_keys,
      effectCount: firstEffect,
      elapsedMs: Date.now() - startedAt,
    });
    }
  }, 120_000);

  it('freezes and blocks reset while an execution remains unresolved', async () => {
    for (let repetition = 0; repetition < 3; repetition += 1) {
    const startedAt = Date.now();
    const fixture = await createFixture(false, false);
    const item = fixture.items[0]!;
    const request = commandFor(fixture, item);
    // Typed unresolved-effect fixture: a persisted unknown execution is exactly
    // what the reset reconciler must refuse to ignore.
    await superuser.query(
      `INSERT INTO nexus.action_executions
         (id, sandbox_id, case_id, proposal_id, action_revision_id, item_id,
          command_kind, execution_key, plan_hash, item_hash, state,
          authorization_basis, policy_revision, policy_content_hash,
          attempt_count, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'unknown','human',$11,$12,1,
               clock_timestamp(),clock_timestamp())`,
      [
        randomUUID(),
        SANDBOX_ID,
        fixture.caseId,
        fixture.proposalId,
        fixture.revisionId,
        item.itemId,
        'enterprise.create_purchase_order',
        receiptKeyFor(fixture, item),
        fixture.planHash,
        request.itemHash,
        policy.bundle.revision,
        policy.contentHash,
      ],
    );
    expect(
      await count(
        "SELECT count(*)::int AS count FROM nexus.action_executions WHERE action_revision_id = $1 AND state = 'unknown'",
        [fixture.revisionId],
      ),
    ).toBe(1);
    const requested = await resetService.request({
      idempotencyKey: randomUUID(),
      requestedBy: 'f61.admin',
      reason: 'F61 unresolved reset race',
    });
    const calls: string[] = [];
    const reconcile = { async processOnce() {} };
    const runner = new DemoResetRunner(
      resetStore,
      lifecyclePort(calls),
      { async cancelNonTerminal() { return { cancelled: 0, remaining: 0 }; } },
      reconcile,
      { ownerId: 'f61-reset', leaseMs: 0, loadHistoricalCases: async () => [] },
    );
    const blocked = await runner.processOnce();
    expect(blocked?.id).toBe(requested.id);
    expect(`${blocked?.failureCode}: ${blocked?.failureDetail}`).toContain(
      'UNKNOWN_EFFECTS',
    );
    expect(blocked?.steps.map((step) => step.step)).not.toContain('seed_generation');
    expect(await count('SELECT count(*)::int AS count FROM nexus.maintenance_state WHERE enabled = true')).toBe(1);
    const frozen = await dbOne<{ status: string }>('SELECT status FROM enterprise.sandboxes WHERE id = $1', [SANDBOX_ID]);
    expect(frozen.status).toBe('frozen');
    const frozenFixture = await createFixture(false, false);
    const command = commandFor(frozenFixture, frozenFixture.items[0]!);
    await expect(commandPort.executeCommand(command, commandOptions())).rejects.toMatchObject({ code: 'STALE_STATE' });
    expect(blocked?.targetSandboxId ?? null).toBeNull();
    expect(calls).toEqual(['freeze']);

    // Clear the maintenance gate for any later repetition.
    await superuser.query("UPDATE nexus.maintenance_state SET enabled = false, reset_id = NULL WHERE singleton = true");
    await superuser.query("UPDATE nexus.sandbox_resets SET state = 'completed', failure_code = NULL WHERE id = $1", [requested.id]);
    // Clear the test-local action state so the next repetition observes its own
    // execution instead of the previous iteration's candidates.
    await superuser.query(
      `TRUNCATE TABLE
         nexus.action_reanalysis_handoffs, nexus.action_partial_effects,
         nexus.execution_reconciliations, nexus.execution_attempt_payloads,
         nexus.case_notes, nexus.action_execution_entity_changes,
         nexus.action_execution_receipts, nexus.action_execution_attempts,
         nexus.action_executions, nexus.case_resolutions, nexus.action_revision_requests,
         nexus.approval_decisions, nexus.action_command_idempotency,
         nexus.action_revision_evidence, nexus.action_revisions, nexus.action_proposals,
         nexus.policy_bundles, nexus.audit_events, nexus.trace_events,
         nexus.evidence, nexus.cases
       CASCADE`,
    );
    recordEvidence({
      scenario: 'reset-blocked-while-unresolved',
      repetition,
      revisionId: fixture.revisionId,
      effectCount: 1,
      elapsedMs: Date.now() - startedAt,
    });
    }
  }, 120_000);
});
