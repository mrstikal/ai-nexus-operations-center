import { randomUUID, createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import type { Client } from 'pg';
import { RoleSchema, type Role } from '@nexus/contracts';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { createIdentityUser } from '@nexus/db/repositories/identity';
import { hashPassword } from '@nexus/application/identity/passwords';
import { createFilePolicySource } from '@nexus/application/actions/policy-source';

const { Client: PgClient } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const testPassword = 'f22-e2e-password-only';
const webPort = requiredEnv('NEXUS_E2E_PORT');
const webOrigin = `http://127.0.0.1:${webPort}`;
const HASH = 'a'.repeat(64);

const USERS = [
  { username: 'f22.operator', displayName: 'F22 Operator', roles: ['operator', 'viewer'] },
  { username: 'f22.ops', displayName: 'F22 Ops Approver', roles: ['approver_ops', 'viewer'] },
  {
    username: 'f22.finance',
    displayName: 'F22 Finance Approver',
    roles: ['approver_finance', 'viewer'],
  },
  {
    username: 'f22.opseditor',
    displayName: 'F22 Operator Approver',
    roles: ['operator', 'approver_ops', 'viewer'],
  },
  { username: 'f22.viewer', displayName: 'F22 Viewer', roles: ['viewer'] },
] as const;

const ENTERPRISE = {
  supplierId: '30000000-0000-4000-8000-000000000001',
  customerId: '30000000-0000-4000-8000-000000000002',
  productId: '30000000-0000-4000-8000-000000000003',
  agreementId: '30000000-0000-4000-8000-000000000004',
  purchaseOrderId: '30000000-0000-4000-8000-000000000005',
};

interface CaseSpec {
  readonly caseId: string;
  readonly proposalId: string;
  readonly revisionId: string;
  readonly runId: string;
  readonly inboxId: string;
  readonly triggerEventId: string;
  readonly title: string;
  readonly ttl: string;
}

const MAIN: CaseSpec = {
  caseId: 'f2200000-0000-4000-8000-000000000001',
  proposalId: 'b2200000-0000-4000-8000-000000000001',
  revisionId: 'c2200000-0000-4000-8000-000000000001',
  runId: 'd2200000-0000-4000-8000-000000000001',
  inboxId: 'e2200000-0000-4000-8000-000000000001',
  triggerEventId: 'a2200000-0000-4000-8000-000000000001',
  title: 'Supplier delay approval main',
  ttl: '20 hours',
};
const EXPIRED: CaseSpec = {
  caseId: 'f2200000-0000-4000-8000-000000000002',
  proposalId: 'b2200000-0000-4000-8000-000000000002',
  revisionId: 'c2200000-0000-4000-8000-000000000002',
  runId: 'd2200000-0000-4000-8000-000000000002',
  inboxId: 'e2200000-0000-4000-8000-000000000002',
  triggerEventId: 'a2200000-0000-4000-8000-000000000002',
  title: 'Supplier delay expired approval',
  ttl: '1 hour',
};
const REJECT: CaseSpec = {
  caseId: 'f2200000-0000-4000-8000-000000000003',
  proposalId: 'b2200000-0000-4000-8000-000000000003',
  revisionId: 'c2200000-0000-4000-8000-000000000003',
  runId: 'd2200000-0000-4000-8000-000000000003',
  inboxId: 'e2200000-0000-4000-8000-000000000003',
  triggerEventId: 'a2200000-0000-4000-8000-000000000003',
  title: 'Supplier delay rejection',
  ttl: '20 hours',
};
const INPUT: CaseSpec = {
  caseId: 'f2200000-0000-4000-8000-000000000004',
  proposalId: 'b2200000-0000-4000-8000-000000000004',
  revisionId: 'c2200000-0000-4000-8000-000000000004',
  runId: 'd2200000-0000-4000-8000-000000000004',
  inboxId: 'e2200000-0000-4000-8000-000000000004',
  triggerEventId: 'a2200000-0000-4000-8000-000000000004',
  title: 'Supplier delay clarification input',
  ttl: '20 hours',
};
const REANALYSE: CaseSpec = {
  caseId: 'f2200000-0000-4000-8000-000000000005',
  proposalId: 'b2200000-0000-4000-8000-000000000005',
  revisionId: 'c2200000-0000-4000-8000-000000000005',
  runId: 'd2200000-0000-4000-8000-000000000005',
  inboxId: 'e2200000-0000-4000-8000-000000000005',
  triggerEventId: 'a2200000-0000-4000-8000-000000000005',
  title: 'Supplier delay reanalysis',
  ttl: '20 hours',
};
const NOACTION: CaseSpec = {
  caseId: 'f2200000-0000-4000-8000-000000000006',
  proposalId: 'b2200000-0000-4000-8000-000000000006',
  revisionId: 'c2200000-0000-4000-8000-000000000006',
  runId: 'd2200000-0000-4000-8000-000000000006',
  inboxId: 'e2200000-0000-4000-8000-000000000006',
  triggerEventId: 'a2200000-0000-4000-8000-000000000006',
  title: 'Supplier delay no action',
  ttl: '20 hours',
};
const ALL_CASES = [MAIN, EXPIRED, REJECT, INPUT, REANALYSE, NOACTION];

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:e2e F22`);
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
    application_name: 'f22-approvals-test',
    connectionTimeoutMillis: 5000,
  };
}

async function signIn(page: Page, username: string): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(testPassword);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(`${webOrigin}/`);
  await expect(page.getByTestId('account-name').last()).toBeVisible();
}

async function switchUser(page: Page, username: string): Promise<void> {
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(`${webOrigin}/login`);
  await signIn(page, username);
}

async function selectQueueCase(page: Page, caseId: string): Promise<void> {
  const row = page.getByTestId('approval-table').last().locator('tbody tr').filter({ hasText: caseId });
  await expect(row).toHaveCount(1);
  await row.getByTestId('approval-select').click();
  await expect(page.getByTestId('proposal-review').last()).toBeVisible();
}

async function approveInUi(page: Page, reason = ''): Promise<void> {
  if (reason !== '') {
    await page.getByTestId('decision-reason').fill(reason);
  }
  await page.getByTestId('decision-confirm').check();
  await page.getByTestId('decision-submit').click();
}

let superuser: Client;
let seedPool: ReturnType<typeof createNexusPool> | null = null;
let policyContentHash = '';

async function seedUsers(): Promise<void> {
  seedPool = createNexusPool('api', {
    NEXUS_DB_HOST: requiredEnv('NEXUS_TEST_PG_HOST'),
    NEXUS_DB_PORT: requiredEnv('NEXUS_TEST_PG_PORT'),
    NEXUS_DB_NAME: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    NEXUS_API_DB_USER: requiredEnv('NEXUS_TEST_NEXUS_API_USER'),
    NEXUS_API_DB_PASSWORD: requiredEnv('NEXUS_TEST_NEXUS_API_PASSWORD'),
  });
  const db = createNexusDb(seedPool);
  for (const user of USERS) {
    const roles: Role[] = RoleSchema.array().parse(user.roles);
    await createIdentityUser(db, {
      username: user.username,
      displayName: user.displayName,
      roles,
      password: await hashPassword(testPassword),
    });
  }
}

interface SeededEvidence {
  readonly supplier: string;
  readonly customer: string;
  readonly product: string;
  readonly agreement: string;
  readonly purchaseOrder: string;
  readonly calculation: string;
}

async function insertEvidence(input: {
  readonly caseId: string;
  readonly kind: 'enterprise_snapshot' | 'calculation';
  readonly sourceType: string | null;
  readonly sourceId: string | null;
  readonly sourceVersion: number | null;
  readonly facts: unknown;
}): Promise<string> {
  const id = randomUUID();
  await superuser.query(
    `INSERT INTO nexus.evidence (
       id, sandbox_id, case_id, kind, source_status, source_system, source_type,
       source_id, source_version, source_sandbox_id, content_hash, locator,
       captured_facts, missing_reason, captured_at
     ) VALUES ($1, $2, $3, $4, 'available', $5, $6, $7, $8, $9, $10, NULL,
               $11::jsonb, NULL, clock_timestamp())`,
    [
      id,
      SANDBOX_ID,
      input.caseId,
      input.kind,
      input.sourceType === null ? null : 'enterprise',
      input.sourceType,
      input.sourceId,
      input.sourceVersion,
      input.sourceId === null ? null : SANDBOX_ID,
      createHash('sha256').update(`${input.caseId}:${input.sourceType}:${input.sourceId}`).digest('hex'),
      JSON.stringify(input.facts),
    ],
  );
  return id;
}

async function seedCase(spec: CaseSpec): Promise<SeededEvidence> {
  const planHash = createHash('sha256').update(`plan:${spec.proposalId}`).digest('hex');
  await superuser.query(
    `INSERT INTO nexus.cases
       (id, sandbox_id, title, summary, status, version, created_at, updated_at)
     VALUES ($1, $2, $3, 'F22 approval test case', 'needs_approval', 2,
             clock_timestamp(), clock_timestamp())`,
    [spec.caseId, SANDBOX_ID, spec.title],
  );

  const evidence: SeededEvidence = {
    supplier: await insertEvidence({
      caseId: spec.caseId,
      kind: 'enterprise_snapshot',
      sourceType: 'supplier',
      sourceId: ENTERPRISE.supplierId,
      sourceVersion: 3,
      facts: { reference: 'SUP-NORTH' },
    }),
    customer: await insertEvidence({
      caseId: spec.caseId,
      kind: 'enterprise_snapshot',
      sourceType: 'customer',
      sourceId: ENTERPRISE.customerId,
      sourceVersion: 3,
      facts: { reference: 'CUST-001' },
    }),
    product: await insertEvidence({
      caseId: spec.caseId,
      kind: 'enterprise_snapshot',
      sourceType: 'product',
      sourceId: ENTERPRISE.productId,
      sourceVersion: 2,
      facts: { reference: 'PROD-001' },
    }),
    agreement: await insertEvidence({
      caseId: spec.caseId,
      kind: 'enterprise_snapshot',
      sourceType: 'agreement',
      sourceId: ENTERPRISE.agreementId,
      sourceVersion: 4,
      facts: { reference: 'AGR-001' },
    }),
    purchaseOrder: await insertEvidence({
      caseId: spec.caseId,
      kind: 'enterprise_snapshot',
      sourceType: 'purchase_order',
      sourceId: ENTERPRISE.purchaseOrderId,
      sourceVersion: 5,
      facts: { reference: 'PO-2026-1001' },
    }),
    calculation: await insertEvidence({
      caseId: spec.caseId,
      kind: 'calculation',
      sourceType: null,
      sourceId: null,
      sourceVersion: null,
      facts: { ruleVersion: 'f19-v1', inputHash: HASH, resultHash: HASH, result: {} },
    }),
  };

  const poItemId = randomUUID();
  const messageItemId = randomUUID();
  const items = [
    {
      itemId: poItemId,
      target: {
        system: 'enterprise',
        type: 'supplier',
        id: ENTERPRISE.supplierId,
        version: 3,
      },
      evidenceIds: [
        evidence.supplier,
        evidence.purchaseOrder,
        evidence.product,
        evidence.agreement,
        evidence.calculation,
      ],
      payload: {
        kind: 'enterprise.create_purchase_order',
        supplierId: ENTERPRISE.supplierId,
        sourcePurchaseOrderId: ENTERPRISE.purchaseOrderId,
        lines: [
          {
            productId: ENTERPRISE.productId,
            quantity: 5,
            agreementId: ENTERPRISE.agreementId,
            unitPriceMinor: '25000',
            arrivalAt: '2026-12-01T09:00:00.000Z',
          },
        ],
        expediteChargeMinor: '0',
      },
      dependsOnItemIds: [],
      baseExpectedVersions: [
        { system: 'enterprise', type: 'agreement', id: ENTERPRISE.agreementId, version: 4 },
        { system: 'enterprise', type: 'product', id: ENTERPRISE.productId, version: 2 },
        {
          system: 'enterprise',
          type: 'purchase_order',
          id: ENTERPRISE.purchaseOrderId,
          version: 5,
        },
        { system: 'enterprise', type: 'supplier', id: ENTERPRISE.supplierId, version: 3 },
      ],
    },
    {
      itemId: messageItemId,
      target: {
        system: 'enterprise',
        type: 'customer',
        id: ENTERPRISE.customerId,
        version: 3,
      },
      evidenceIds: [evidence.customer, evidence.calculation],
      payload: {
        kind: 'enterprise.send_message',
        recipient: {
          system: 'enterprise',
          type: 'customer',
          id: ENTERPRISE.customerId,
          version: 3,
        },
        subject: 'Delivery schedule update',
        parts: [{ kind: 'text', text: 'Replacement stock is secured for the delayed delivery.' }],
      },
      dependsOnItemIds: [poItemId],
      baseExpectedVersions: [
        { system: 'enterprise', type: 'customer', id: ENTERPRISE.customerId, version: 3 },
      ],
    },
  ];

  await superuser.query(
    `INSERT INTO nexus.action_proposals (
       id, sandbox_id, case_id, current_revision_id, status, has_procurement,
       created_by_kind, created_by_id, version, created_at, updated_at
     ) VALUES ($1, $2, $3, NULL, 'pending_approval', true, 'workflow', 'supply-v1', 1,
               clock_timestamp(), clock_timestamp())`,
    [spec.proposalId, SANDBOX_ID, spec.caseId],
  );
  await superuser.query(
    `INSERT INTO nexus.action_revisions (
       id, sandbox_id, proposal_id, revision_number, state, plan_hash, items,
       required_roles, aggregate_impact_minor, is_procurement, policy_revision,
       policy_content_hash, rationale, authored_by_kind, authored_by_id,
       authored_by_roles, expires_at, created_at, updated_at
     ) VALUES ($1, $2, $3, 1, 'pending_approval', $4, $5::jsonb,
               '["approver_ops","approver_finance"]'::jsonb, '125000', true,
               'northstar-v1', $6, 'F22 seeded whole-plan approval', 'workflow',
               'supply-v1', '[]'::jsonb,
               clock_timestamp() - interval '2 hours' + $7::interval,
               clock_timestamp() - interval '2 hours', clock_timestamp())`,
    [
      spec.revisionId,
      SANDBOX_ID,
      spec.proposalId,
      planHash,
      JSON.stringify(items),
      policyContentHash,
      spec.ttl,
    ],
  );
  await superuser.query(
    `UPDATE nexus.action_proposals SET current_revision_id = $1 WHERE id = $2`,
    [spec.revisionId, spec.proposalId],
  );
  for (const evidenceId of Object.values(evidence)) {
    await superuser.query(
      `INSERT INTO nexus.action_revision_evidence (sandbox_id, revision_id, evidence_id)
       VALUES ($1, $2, $3)`,
      [SANDBOX_ID, spec.revisionId, evidenceId],
    );
  }

  await superuser.query(
    `INSERT INTO nexus.event_inbox (
       id, sandbox_id, consumer_name, event_id, event_type, producer, correlation_id,
       occurred_at, envelope, dispatch_state, received_at, updated_at
     ) VALUES ($1, $2, 'nexus.worker.events.v1', $3, 'nexus.case.created.v1', 'api', 'f22-e2e',
               clock_timestamp(), '{}'::jsonb, 'processed', clock_timestamp(), clock_timestamp())`,
    [spec.inboxId, SANDBOX_ID, spec.triggerEventId],
  );
  await superuser.query(
    `INSERT INTO nexus.workflow_runs (
       id, sandbox_id, case_id, inbox_id, trigger_event_id, trigger_event_type,
       definition_name, definition_version, status, ingress, ingress_hash, effective_at,
       wait_reason, policy_revision, model_revision, config_revision, prompt_revision,
       active_ms_limit, active_ms_used, deadline_at, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, 'nexus.case.created.v1', 'supply-v1', 'v1',
               'waiting_approval', '{}'::jsonb, $6, '2026-11-02T09:00:00Z', $7::jsonb,
               'northstar-v1', 'replay-v1', 'models-default-2026-11-26', 'v1',
               300000, 300, clock_timestamp() + interval '1 day', clock_timestamp(),
               clock_timestamp())`,
    [
      spec.runId,
      SANDBOX_ID,
      spec.caseId,
      spec.inboxId,
      spec.triggerEventId,
      HASH,
      JSON.stringify({
        kind: 'approval',
        proposalId: spec.proposalId,
        actionRevisionId: spec.revisionId,
      }),
    ],
  );
  return evidence;
}

async function seedData(): Promise<void> {
  await superuser.query(
    `TRUNCATE TABLE
       nexus.workflow_runs, nexus.action_proposals, nexus.event_inbox,
       nexus.evidence, nexus.audit_events, nexus.trace_events, nexus.cases,
       nexus.policy_bundles, nexus.action_revision_requests, nexus.case_resolutions,
       nexus.action_command_idempotency
     CASCADE`,
  );
  for (const spec of ALL_CASES) {
    await seedCase(spec);
  }
}

async function scalar(sql: string, parameters: readonly unknown[]): Promise<number> {
  const result = await superuser.query<{ count: number }>(sql, [...parameters]);
  return result.rows[0]?.count ?? 0;
}

test.beforeAll(async () => {
  superuser = new PgClient(
    pgConfig(
      requiredEnv('NEXUS_TEST_SUPERUSER_USER'),
      requiredEnv('NEXUS_TEST_SUPERUSER_PASSWORD'),
    ),
  );
  await superuser.connect();
  const migrator = new PgClient(
    pgConfig(
      requiredEnv('NEXUS_TEST_NEXUS_MIGRATOR_USER'),
      requiredEnv('NEXUS_TEST_NEXUS_MIGRATOR_PASSWORD'),
    ),
  );
  await migrator.connect();
  try {
    await applyMigrations(migrator, {
      schema: 'nexus',
      migrations: loadMigrations(path.join(root, 'packages/db/migrations')),
    });
  } finally {
    await migrator.end();
  }
  policyContentHash = (await createFilePolicySource({ root }).load()).contentHash;
  await seedUsers();
  await seedData();
});

test.afterAll(async () => {
  await seedPool?.end();
  await superuser?.end();
});

test.describe.configure({ mode: 'serial' });

test('operator edit creates a new revision, reports a stale conflict and invalidates the old approval', async ({
  page,
}) => {
  await signIn(page, 'f22.ops');
  await page.goto('/approvals');
  await expect(page.getByTestId('approval-center').last()).toBeVisible();
  await selectQueueCase(page, MAIN.caseId);
  await approveInUi(page, 'Operations approves the replacement plan.');
  await expect(page.getByTestId('approval-notice').last()).toContainText('approver_finance');

  await switchUser(page, 'f22.operator');
  await page.goto(`/cases/${MAIN.caseId}`);
  await page.getByRole('tab', { name: 'Actions' }).click();
  await expect(page.getByTestId('proposal-editor').last()).toBeVisible();
  await page.getByTestId('edit-po-quantity').first().fill('6');
  await page.getByTestId('edit-rationale').fill('Raise the replacement quantity after the supplier update.');

  await page.route('**/api/v1/proposals/*', async (route) => {
    if (route.request().method() === 'PATCH') {
      await route.fulfill({
        status: 409,
        contentType: 'application/problem+json',
        body: JSON.stringify({
          code: 'STALE_STATE',
          message: 'The revision changed before the edit was saved.',
          requestId: 'f22-stale-test',
        }),
      });
      return;
    }
    await route.continue();
  });
  await page.getByTestId('edit-submit').click();
  await expect(page.getByTestId('action-notice').last()).toContainText('changed before the edit was saved');
  await page.unroute('**/api/v1/proposals/*');

  await page.getByTestId('edit-po-quantity').first().fill('6');
  await page.getByTestId('edit-rationale').fill('Raise the replacement quantity after the supplier update.');
  await page.getByTestId('edit-submit').click();
  await expect(page.getByTestId('action-notice').last()).toContainText('Revision 2');
  await page.getByRole('tab', { name: 'Overview' }).click();
  await expect(page.getByTestId('case-overview').last()).toContainText('1,500.00');

  const superseded = await scalar(
    `SELECT count(*)::int AS count FROM nexus.approval_decisions
     WHERE proposal_id = $1 AND state = 'superseded'`,
    [MAIN.proposalId],
  );
  expect(superseded).toBe(1);
  const revision = await superuser.query<{ revision_number: number }>(
    `SELECT revision_number FROM nexus.action_revisions
     WHERE proposal_id = $1 AND state = 'pending_approval'`,
    [MAIN.proposalId],
  );
  expect(revision.rows.map((row) => row.revision_number)).toEqual([2]);
});

test('a last human editor cannot approve their own revision', async ({ page }) => {
  await signIn(page, 'f22.opseditor');
  await page.goto(`/cases/${MAIN.caseId}`);
  await page.getByRole('tab', { name: 'Actions' }).click();
  await page.getByTestId('edit-po-quantity').first().fill('7');
  await page.getByTestId('edit-rationale').fill('Operator approver adjusts the same plan.');
  await page.getByTestId('edit-submit').click();
  await expect(page.getByTestId('action-notice').last()).toContainText('Revision 3');

  await page.goto('/approvals');
  await selectQueueCase(page, MAIN.caseId);
  await approveInUi(page);
  await expect(page.getByTestId('decision-error').last()).toContainText('SELF_APPROVAL');
  const decisions = await scalar(
    `SELECT count(*)::int AS count FROM nexus.approval_decisions
     WHERE proposal_id = $1 AND state = 'active'`,
    [MAIN.proposalId],
  );
  expect(decisions).toBe(0);
});

test('ops fills only its slot, CSRF is required and a duplicate click records one finance decision', async ({
  page,
}) => {
  await signIn(page, 'f22.ops');
  await page.goto('/approvals');
  await selectQueueCase(page, MAIN.caseId);
  await approveInUi(page, 'Operations slot for the final revision.');
  await expect(page.getByTestId('approval-notice').last()).toContainText('approver_finance');
  expect(
    await scalar(
      `SELECT count(*)::int AS count FROM nexus.approval_decisions
       WHERE proposal_id = $1 AND role = 'approver_ops' AND state = 'active'`,
      [MAIN.proposalId],
    ),
  ).toBe(1);
  expect(
    await scalar(
      `SELECT count(*)::int AS count FROM nexus.approval_decisions
       WHERE proposal_id = $1 AND role = 'approver_finance' AND state = 'active'`,
      [MAIN.proposalId],
    ),
  ).toBe(0);

  await page.getByTestId('decision-confirm').check();
  await page.getByTestId('decision-submit').click();
  await expect(page.getByTestId('decision-error').last()).toContainText('ACTOR_ALREADY_DECIDED');

  const csrfStatus = await page.evaluate(async (proposalId) => {
    const detail = (await fetch(`/api/v1/proposals/${proposalId}`, { cache: 'no-store' }).then(
      (response) => response.json(),
    )) as { revision: { id: string; planHash: string } };
    const response = await fetch(`/api/v1/proposals/${proposalId}/approve`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': crypto.randomUUID(),
      },
      body: JSON.stringify({
        actionRevisionId: detail.revision.id,
        planHash: detail.revision.planHash,
        reason: null,
      }),
    });
    return response.status;
  }, MAIN.proposalId);
  expect(csrfStatus).toBe(403);

  await switchUser(page, 'f22.finance');
  await page.goto('/approvals');
  await selectQueueCase(page, MAIN.caseId);
  await page.getByTestId('decision-reason').fill('Finance approves the final whole plan.');
  await page.getByTestId('decision-confirm').check();
  await page.getByTestId('decision-submit').evaluate((element) => {
    const button = element as HTMLButtonElement;
    button.click();
    button.click();
  });
  await expect(page.getByTestId('approval-notice').last()).toContainText('required roles are complete');
  expect(
    await scalar(
      `SELECT count(*)::int AS count FROM nexus.approval_decisions
       WHERE proposal_id = $1 AND role = 'approver_finance' AND state = 'active'`,
      [MAIN.proposalId],
    ),
  ).toBe(1);
  const proposal = await superuser.query<{ status: string }>(
    'SELECT status FROM nexus.action_proposals WHERE id = $1',
    [MAIN.proposalId],
  );
  expect(proposal.rows[0]?.status).toBe('approved');
  const run = await superuser.query<{ status: string; wait_reason: unknown }>(
    'SELECT status, wait_reason FROM nexus.workflow_runs WHERE id = $1',
    [MAIN.runId],
  );
  expect(run.rows[0]?.status).toBe('queued');
  expect(run.rows[0]?.wait_reason).toBeNull();

  await page.goto(`/cases/${MAIN.caseId}`);
  await page.getByRole('tab', { name: 'History' }).click();
  await expect(page.getByTestId('case-history').last()).toContainText(
    'action.proposal_approval_recorded',
  );
});

test('an expired revision fails server-side and reloads the current state', async ({ page }) => {
  await signIn(page, 'f22.ops');
  await page.goto('/approvals');
  await selectQueueCase(page, EXPIRED.caseId);
  await approveInUi(page);
  await expect(page.getByTestId('approval-conflict').last()).toContainText('APPROVAL_EXPIRED');
  expect(
    await scalar(
      `SELECT count(*)::int AS count FROM nexus.approval_decisions WHERE proposal_id = $1`,
      [EXPIRED.proposalId],
    ),
  ).toBe(0);
});

test('ops rejects an unexecuted plan with an audited reason', async ({ page }) => {
  await signIn(page, 'f22.ops');
  await page.goto('/approvals');
  await selectQueueCase(page, REJECT.caseId);
  await page.getByRole('button', { name: 'Reject' }).click();
  await page.getByTestId('decision-reason').fill('Evidence does not support the split.');
  await page.getByTestId('decision-confirm').check();
  await page.getByTestId('decision-submit').click();
  await expect(page.getByTestId('approval-notice').last()).toContainText('Rejection recorded');
  const proposal = await superuser.query<{ status: string }>(
    'SELECT status FROM nexus.action_proposals WHERE id = $1',
    [REJECT.proposalId],
  );
  expect(proposal.rows[0]?.status).toBe('rejected');
});

test('clarification moves the wait to human input and the operator resumes with registered fields', async ({
  page,
}) => {
  await signIn(page, 'f22.operator');
  await page.goto(`/cases/${INPUT.caseId}`);
  await page.getByRole('tab', { name: 'Actions' }).click();
  await page.getByTestId('clarify-reason').fill('Confirm the supplier delay before the plan proceeds.');
  await page.getByTestId('clarify-submit').click();
  await expect(page.getByTestId('action-notice').last()).toContainText('Clarification recorded');
  await expect(page.getByTestId('input-form').last()).toBeVisible();
  await page.getByTestId('input-purchase_order_number').fill('PO-2026-1001');
  await page.getByTestId('input-reason').fill('Operator validated the purchase order reference.');
  await page.getByTestId('input-submit').click();
  await expect(page.getByTestId('action-notice').last()).toContainText('Human input recorded');
  const run = await superuser.query<{ status: string }>(
    'SELECT status FROM nexus.workflow_runs WHERE id = $1',
    [INPUT.runId],
  );
  expect(run.rows[0]?.status).toBe('queued');
});

test('reanalysis supersedes the unexecuted plan and preserves the old revision', async ({
  page,
}) => {
  await signIn(page, 'f22.operator');
  await page.goto(`/cases/${REANALYSE.caseId}`);
  await page.getByRole('tab', { name: 'Actions' }).click();
  await page.getByTestId('reanalyse-reason').fill('Recompute the alternatives with new stock data.');
  await page.getByTestId('reanalyse-submit').click();
  await expect(page.getByTestId('action-notice').last()).toContainText('Reanalysis requested');
  const proposal = await superuser.query<{ status: string }>(
    'SELECT status FROM nexus.action_proposals WHERE id = $1',
    [REANALYSE.proposalId],
  );
  expect(proposal.rows[0]?.status).toBe('superseded');
  const oldRevision = await superuser.query<{ state: string }>(
    'SELECT state FROM nexus.action_revisions WHERE id = $1',
    [REANALYSE.revisionId],
  );
  expect(oldRevision.rows[0]?.state).toBe('superseded');
});

test('no-action resolves only through the terminal reducer with an audited reason', async ({
  page,
}) => {
  await signIn(page, 'f22.operator');
  await page.goto(`/cases/${NOACTION.caseId}`);
  await page.getByRole('tab', { name: 'Actions' }).click();
  await page.getByTestId('no-action-reason').fill('No feasible option and no started effect; close manually.');
  await page.getByTestId('no-action-confirm').check();
  await page.getByTestId('no-action-submit').click();
  await expect(page.getByTestId('action-notice').last()).toContainText('resolved without action');
  const resolved = await superuser.query<{ status: string }>(
    'SELECT status FROM nexus.cases WHERE id = $1',
    [NOACTION.caseId],
  );
  expect(resolved.rows[0]?.status).toBe('resolved');
  const run = await superuser.query<{ status: string }>(
    'SELECT status FROM nexus.workflow_runs WHERE id = $1',
    [NOACTION.runId],
  );
  expect(run.rows[0]?.status).toBe('cancelled');
  await expect(page.getByTestId('no-action-terminal').last()).toBeVisible();
});

test('a viewer sees no approval mutation controls', async ({ page }) => {
  await signIn(page, 'f22.viewer');
  await page.goto(`/cases/${REJECT.caseId}`);
  await expect(page.getByTestId('case-workbench').last()).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Actions' })).toHaveCount(0);
  await page.goto('/approvals');
  await expect(page.getByTestId('approvals-forbidden').last()).toBeVisible();
});
