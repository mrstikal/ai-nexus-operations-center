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

const { Client: PgClient } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const testPassword = 'f74-e2e-password-only';
const webPort = requiredEnv('NEXUS_E2E_PORT');
const webOrigin = `http://127.0.0.1:${webPort}`;

const SUPPLY_CASE = 'a7400000-0000-4000-8000-000000000001';
const CUSTOMER_CASE = 'a7400000-0000-4000-8000-000000000002';
const DEEP_CASE = 'a7400000-0000-4000-8000-000000000010';
const DEEP_PROPOSAL = 'b7400000-0000-4000-8000-000000000010';
const DEEP_REVISION = 'c7400000-0000-4000-8000-000000000010';
const DECISION_ID = 'e7400000-0000-4000-8000-000000000026';
const EVIDENCE_ID = 'e7400000-0000-4000-8000-0000000000aa';
const RUN_CUSTOMER = 'f7400000-0000-4000-8000-000000000002';
const INBOX_CUSTOMER = 'f7400000-0000-4000-8000-000000000012';
const TRIGGER_CUSTOMER = 'f7400000-0000-4000-8000-000000000022';
const UNKNOWN_PROPOSAL = '00000000-0000-4000-8000-000000009999';

const DEEP_HASH = 'd'.repeat(64);
const FILLER_COUNT = 26;

const USERS = [
  { username: 'f74.operator', displayName: 'F74 Operator', roles: ['operator', 'viewer'] },
  { username: 'f74.ops', displayName: 'F74 Ops Approver', roles: ['approver_ops', 'viewer'] },
  { username: 'f74.viewer', displayName: 'F74 Viewer', roles: ['viewer'] },
] as const;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:e2e F74`);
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
    application_name: 'f74-tour-deep-links-test',
    connectionTimeoutMillis: 5000,
  };
}

function fillerId(prefix: string, index: number): string {
  return `${prefix}7400000-0000-4000-8000-${String(100 + index).padStart(12, '0')}`;
}

function fillerHash(index: number): string {
  return String(index).padStart(64, '0');
}

function fillerItem(caseId: string, index: number): unknown[] {
  return [
    {
      itemId: fillerId('d', index),
      target: { system: 'nexus', type: 'case', id: caseId, version: 0 },
      evidenceIds: [],
      payload: {
        kind: 'case.add_internal_note',
        caseId,
        text: `F74 queue filler note ${index}`,
      },
      dependsOnItemIds: [],
      baseExpectedVersions: [],
    },
  ];
}

async function signIn(page: Page, username: string): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(testPassword);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(`${webOrigin}/`);
  await expect(page.getByTestId('account-name')).toBeVisible();
}

async function expectSelectedTab(page: Page, name: string): Promise<void> {
  await expect(page.getByRole('tab', { name, exact: true })).toHaveAttribute(
    'aria-selected',
    'true',
  );
}

let superuser: Client;
let opsUserId = '';
let seedPool: ReturnType<typeof createNexusPool> | null = null;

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

async function seedCase(caseId: string, title: string, status: string, version: number): Promise<void> {
  await superuser.query(
    `INSERT INTO nexus.cases (
       id, sandbox_id, title, summary, status, version, terminal_reason,
       created_at, updated_at
     ) VALUES ($1, $2, $3, NULL, $4, $5, NULL, clock_timestamp(), clock_timestamp())`,
    [caseId, SANDBOX_ID, title, status, version],
  );
}

async function seedProposal(
  proposalId: string,
  revisionId: string,
  caseId: string,
  planHash: string,
  item: readonly unknown[],
  state: string,
): Promise<void> {
  await superuser.query(
    `INSERT INTO nexus.action_proposals (
       id, sandbox_id, case_id, current_revision_id, status, has_procurement,
       created_by_kind, created_by_id, version, created_at, updated_at
     ) VALUES ($1, $2, $3, NULL, $4, false, 'workflow', 'supply-v1', 1,
               clock_timestamp(), clock_timestamp())`,
    [proposalId, SANDBOX_ID, caseId, state],
  );
  await superuser.query(
    `INSERT INTO nexus.action_revisions (
       id, sandbox_id, proposal_id, revision_number, state, plan_hash, items,
       required_roles, aggregate_impact_minor, is_procurement, policy_revision,
       policy_content_hash, rationale, authored_by_kind, authored_by_id,
       authored_by_roles, expires_at, created_at, updated_at
     ) VALUES ($1, $2, $3, 1, $4, $5, $6::jsonb, '["approver_ops"]'::jsonb, NULL,
               false, 'northstar-v1', $7, 'F74 deep-link fixture', 'workflow',
               'supply-v1', '[]'::jsonb, clock_timestamp() + interval '20 hours',
               clock_timestamp(), clock_timestamp())`,
    [
      revisionId,
      SANDBOX_ID,
      proposalId,
      state,
      planHash,
      JSON.stringify(item),
      'a'.repeat(64),
    ],
  );
  await superuser.query(
    `UPDATE nexus.action_proposals SET current_revision_id = $2 WHERE id = $1`,
    [proposalId, revisionId],
  );
}

async function seedData(): Promise<void> {
  await superuser.query(
    `TRUNCATE TABLE
       nexus.approval_decisions, nexus.action_proposals, nexus.workflow_runs,
       nexus.event_inbox, nexus.evidence, nexus.audit_events, nexus.trace_events,
       nexus.cases, nexus.documents, nexus.document_versions, nexus.blobs
     CASCADE`,
  );

  const ops = await superuser.query<{ id: string }>(
    `SELECT id FROM nexus.users WHERE username = 'f74.ops'`,
  );
  const opsId = ops.rows[0]?.id;
  if (!opsId) {
    throw new Error('The F74 ops account was not seeded');
  }
  opsUserId = opsId;

  await seedCase(SUPPLY_CASE, 'F74 supply walkthrough case', 'needs_approval', 2);
  await seedCase(CUSTOMER_CASE, 'F74 customer walkthrough case', 'needs_input', 1);
  await seedCase(DEEP_CASE, 'F74 off-page approval case', 'needs_approval', 2);

  await superuser.query(
    `INSERT INTO nexus.evidence (
       id, sandbox_id, case_id, kind, source_status, source_system, source_type,
       source_id, source_version, source_sandbox_id, content_hash, locator,
       captured_facts, missing_reason, captured_at
     ) VALUES ($1, $2, $3, 'enterprise_snapshot', 'available', 'enterprise',
               'purchase_order', $4, 5, $2, $5, NULL, $6::jsonb, NULL,
               clock_timestamp())`,
    [
      EVIDENCE_ID,
      SANDBOX_ID,
      SUPPLY_CASE,
      '30000000-0000-4000-8000-000000000005',
      'a'.repeat(64),
      JSON.stringify({ reference: 'PO-2026-1001', status: 'delayed', lines: 2 }),
    ],
  );

  await superuser.query(
    `INSERT INTO nexus.event_inbox (
       id, sandbox_id, consumer_name, event_id, event_type, producer,
       correlation_id, occurred_at, envelope, dispatch_state, received_at,
       updated_at
     ) VALUES ($1, $2, 'nexus.worker.events.v1', $3, 'nexus.case.created.v1',
               'api', 'f74-e2e', clock_timestamp(), '{}'::jsonb, 'processed',
               clock_timestamp(), clock_timestamp())`,
    [INBOX_CUSTOMER, SANDBOX_ID, TRIGGER_CUSTOMER],
  );
  await superuser.query(
    `INSERT INTO nexus.workflow_runs (
       id, sandbox_id, case_id, inbox_id, trigger_event_id, trigger_event_type,
       definition_name, definition_version, status, ingress, ingress_hash,
       effective_at, wait_reason, policy_revision, model_revision,
       config_revision, prompt_revision, active_ms_limit, active_ms_used,
       deadline_at, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, 'nexus.case.created.v1', 'customer-v1',
               'v1', 'waiting_input', '{}'::jsonb, $6,
               '2026-11-02T09:00:00Z', $7::jsonb, 'northstar-v1', 'replay-v1',
               'models-default-2026-11-26', 'v1', 300000, 300,
               clock_timestamp() + interval '1 day', clock_timestamp(),
               clock_timestamp())`,
    [
      RUN_CUSTOMER,
      SANDBOX_ID,
      CUSTOMER_CASE,
      INBOX_CUSTOMER,
      TRIGGER_CUSTOMER,
      'a'.repeat(64),
      JSON.stringify({
        kind: 'human_input',
        prompt: 'Enter the exact customer request fields.',
      }),
    ],
  );
  await superuser.query(
    `INSERT INTO nexus.workflow_steps (
       id, sandbox_id, run_id, step_key, step_kind, status, input_hash,
       output_hash, output, evidence_refs, attempt_count, max_attempts,
       error_class, started_at, finished_at, version, created_at, updated_at
     ) VALUES ($1, $2, $3, 'collect_input', 'pure', 'waiting', $4, NULL,
               '{}'::jsonb, '[]'::jsonb, 1, 2, NULL, clock_timestamp(), NULL, 0,
               clock_timestamp(), clock_timestamp())`,
    [
      'f7400000-0000-4000-8000-000000000032',
      SANDBOX_ID,
      RUN_CUSTOMER,
      'a'.repeat(64),
    ],
  );

  await seedProposal(
    DEEP_PROPOSAL,
    DEEP_REVISION,
    DEEP_CASE,
    DEEP_HASH,
    fillerItem(DEEP_CASE, 0),
    'pending_approval',
  );

  for (let index = 1; index <= FILLER_COUNT; index += 1) {
    const caseId = fillerId('a', index);
    const proposalId = fillerId('b', index);
    const revisionId = fillerId('c', index);
    await seedCase(
      caseId,
      `F74 queue filler case ${String(index).padStart(2, '0')}`,
      'needs_approval',
      2,
    );
    await seedProposal(
      proposalId,
      revisionId,
      caseId,
      fillerHash(index),
      fillerItem(caseId, index),
      'pending_approval',
    );
  }

  const decidedProposal = fillerId('b', FILLER_COUNT);
  const decidedRevision = fillerId('c', FILLER_COUNT);
  await superuser.query(
    `INSERT INTO nexus.approval_decisions (
       id, sandbox_id, proposal_id, action_revision_id, plan_hash, decision,
       role, required_roles, state, actor_kind, actor_id, actor_roles, reason,
       expires_at, decided_at
     ) VALUES ($1, $2, $3, $4, $5, 'approve', 'approver_ops',
               '["approver_ops"]'::jsonb, 'active', 'human', $6,
               '["approver_ops","viewer"]'::jsonb, NULL,
               clock_timestamp() + interval '20 hours', clock_timestamp())`,
    [
      DECISION_ID,
      SANDBOX_ID,
      decidedProposal,
      decidedRevision,
      fillerHash(FILLER_COUNT),
      opsUserId,
    ],
  );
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
  await seedUsers();
  await seedData();
});

test.afterAll(async () => {
  await seedPool?.end();
  await superuser?.end();
});

test('case deep links select the exact panel and fall back safely', async ({ page }) => {
  await signIn(page, 'f74.viewer');
  await page.goto(`/cases/${SUPPLY_CASE}?tab=alternatives`);
  await expect(page.getByTestId('case-workbench')).toBeVisible();
  await expectSelectedTab(page, 'Alternatives');

  await page.goto(`/cases/${SUPPLY_CASE}?tab=evidence`);
  await expectSelectedTab(page, 'Evidence');

  await page.goto(`/cases/${SUPPLY_CASE}?tab=history`);
  await expectSelectedTab(page, 'History');

  await page.goto(`/cases/${SUPPLY_CASE}?tab=memory`);
  await expectSelectedTab(page, 'Overview');
  await expect(page.getByTestId('case-tab-notice')).toBeVisible();
  await expect(page.getByTestId('case-tab-notice')).toContainText('Memory');

  await page.goto(`/cases/${SUPPLY_CASE}?tab=overview&tab=history`);
  await expectSelectedTab(page, 'Overview');
  await expect(page.getByTestId('case-tab-notice')).toHaveCount(0);

  await page.goto(`/cases/${SUPPLY_CASE}?tab=resolution`);
  await expectSelectedTab(page, 'Overview');
  await expect(page.getByTestId('case-tab-notice')).toBeVisible();

  await page.goto(`/cases/${SUPPLY_CASE}?tab=alternatives&evidence=${EVIDENCE_ID}`);
  await expectSelectedTab(page, 'Evidence');

  await page.goto(`/cases/${SUPPLY_CASE}?tab=actions`);
  await expectSelectedTab(page, 'Overview');
  await expect(page.getByTestId('case-tab-notice')).toBeVisible();

  await page.goto(`/cases/${SUPPLY_CASE}`);
  await expectSelectedTab(page, 'Overview');
});

test('C actions links retain the bound template prefill across reloads and tabs', async ({
  page,
}) => {
  await signIn(page, 'f74.operator');
  await page.goto(`/cases/${CUSTOMER_CASE}?tab=actions&customerTemplate=return`);
  await expect(page.getByTestId('customer-intake')).toBeVisible();
  await expect(page.getByTestId('customer-template-note')).toContainText(
    'Return authorization',
  );
  await expect(page.getByTestId('customer-intent')).toHaveValue('return');
  await expect(page.getByTestId('customer-order')).toHaveValue('SO-2026-2008');
  await expect(page.getByTestId('customer-quantity')).toHaveValue('6');

  await page.reload();
  await expect(page.getByTestId('customer-intake')).toBeVisible();
  await expect(page.getByTestId('customer-template-note')).toContainText(
    'Return authorization',
  );

  await page.goto(`/cases/${CUSTOMER_CASE}?tab=overview&customerTemplate=return`);
  await expectSelectedTab(page, 'Request');
  await page.goto(`/cases/${CUSTOMER_CASE}?tab=actions&customerTemplate=return`);
  await expect(page.getByTestId('customer-intake')).toBeVisible();
  await expect(page.getByTestId('customer-template-note')).toContainText(
    'Return authorization',
  );

  await page.goto(`/cases/${CUSTOMER_CASE}?tab=actions&customerTemplate=bogus`);
  await expect(page.getByTestId('customer-intake')).toBeVisible();
  await expect(page.getByTestId('customer-template-note')).toHaveCount(0);
  await expect(page.getByTestId('customer-intent')).toHaveValue('delivery_status');

  await page.goto(
    `/cases/${CUSTOMER_CASE}?tab=actions&customerTemplate=return&customerTemplate=address-change`,
  );
  await expect(page.getByTestId('customer-intake')).toBeVisible();
  await expect(page.getByTestId('customer-template-note')).toHaveCount(0);
  await expect(page.getByTestId('customer-intent')).toHaveValue('delivery_status');

  await page.goto(`/cases/${CUSTOMER_CASE}?tab=alternatives&customerTemplate=return`);
  await expectSelectedTab(page, 'Request');
  await expect(page.getByTestId('case-tab-notice')).toBeVisible();
});

test('proposal deep links win over the queue default and reject stale ids', async ({ page }) => {
  await signIn(page, 'f74.ops');

  await page.goto(`/approvals?proposal=${DEEP_PROPOSAL}`);
  await expect(page.getByTestId('approval-center')).toBeVisible();
  await expect(page.getByTestId('proposal-review')).toBeVisible();
  await expect(page.getByTestId('review-plan-hash')).toHaveText(DEEP_HASH);
  await expect(page.getByTestId('approval-table')).not.toContainText(DEEP_CASE);

  await page.goto(`/approvals?proposal=${fillerId('b', FILLER_COUNT)}`);
  await expect(page.getByTestId('proposal-review')).toBeVisible();
  await expect(page.getByTestId('review-plan-hash')).toHaveText(
    fillerHash(FILLER_COUNT),
  );

  await page.goto(`/approvals?proposal=${UNKNOWN_PROPOSAL}`);
  await expect(page.getByTestId('approval-detail-error')).toBeVisible();
  await expect(page.getByTestId('proposal-review')).toHaveCount(0);
  await expect(page.getByTestId('approval-table')).toBeVisible();

  await page.goto(
    `/approvals?proposal=${fillerId('b', FILLER_COUNT)}&proposal=${DEEP_PROPOSAL}`,
  );
  await expect(page.getByTestId('proposal-review')).toBeVisible();
  await expect(page.getByTestId('review-plan-hash')).toHaveText(
    fillerHash(FILLER_COUNT - 1),
  );
});

test('a viewer approval deep link keeps the existing role guard', async ({ page }) => {
  await signIn(page, 'f74.viewer');
  await page.goto(`/approvals?proposal=${DEEP_PROPOSAL}`);
  await expect(page.getByTestId('approvals-forbidden')).toBeVisible();
  await expect(page.getByTestId('approval-center')).toHaveCount(0);
});
