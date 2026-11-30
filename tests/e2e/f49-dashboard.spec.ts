import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page, type Request } from '@playwright/test';
import pg from 'pg';
import type { Client } from 'pg';
import { RoleSchema, type Role } from '@nexus/contracts';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { createIdentityUser } from '@nexus/db/repositories/identity';
import { createDashboardStore } from '@nexus/db/repositories/dashboard';
import {
  DashboardBriefingProcessor,
  ReplayBriefingGenerator,
} from '@nexus/application/dashboard/briefing';
import { hashPassword } from '@nexus/application/identity/passwords';

const { Client: PgClient } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const testPassword = 'f49-e2e-password-only';
const webPort = requiredEnv('NEXUS_E2E_PORT');
const webOrigin = `http://127.0.0.1:${webPort}`;
const HASH = 'a'.repeat(64);

const CASE_NEW = 'f4900000-0000-4000-8000-000000000001';
const CASE_INPUT = 'f4900000-0000-4000-8000-000000000002';
const CASE_APPROVAL = 'f4900000-0000-4000-8000-000000000003';
const CASE_RESOLVED = 'f4900000-0000-4000-8000-000000000004';
const CASE_ESCALATED = 'f4900000-0000-4000-8000-000000000005';
const CASE_CANCELLED = 'f4900000-0000-4000-8000-000000000006';
const PROPOSAL = 'f4900000-0000-4000-8000-000000000010';
const REVISION = 'f4900000-0000-4000-8000-000000000011';
const EXEC_UNKNOWN = 'f4900000-0000-4000-8000-000000000021';
const EXEC_SUCCEEDED = 'f4900000-0000-4000-8000-000000000022';
const EXEC_PENDING = 'f4900000-0000-4000-8000-000000000023';
const ACCOUNT = 'f4900000-0000-4000-8000-000000000030';
const DEAD = 'f4900000-0000-4000-8000-000000000040';

const USERS = [
  { username: 'f49.operator', displayName: 'F49 Operator', roles: ['operator', 'viewer'] },
  { username: 'f49.viewer', displayName: 'F49 Viewer', roles: ['viewer'] },
] as const;

const EXTERNAL_REQUESTS: string[] = [];

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:e2e F49`);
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
    application_name: 'f49-dashboard-e2e',
    connectionTimeoutMillis: 5000,
  };
}

function trackExternal(request: Request): void {
  const url = new URL(request.url());
  if (
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    url.hostname !== '127.0.0.1' &&
    url.hostname !== 'localhost'
  ) {
    EXTERNAL_REQUESTS.push(request.url());
  }
}

async function signIn(page: Page, username: string): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(testPassword);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(`${webOrigin}/`);
  await expect(page.getByTestId('account-name')).toBeVisible();
}

let superuser: Client;
let seedPool: ReturnType<typeof createNexusPool> | null = null;
let workerPool: ReturnType<typeof createNexusPool> | null = null;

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

async function seedCase(
  id: string,
  title: string,
  status: string,
): Promise<void> {
  await superuser.query(
    `INSERT INTO nexus.cases
       (id, sandbox_id, title, summary, status, version, created_at, updated_at)
     VALUES ($1, $2, $3, 'F49 dashboard case', $4, 2, clock_timestamp(), clock_timestamp())`,
    [id, SANDBOX_ID, title, status],
  );
}

async function seedRuns(): Promise<void> {
  const runs = [
    {
      inbox: 'f4900000-0000-4000-8000-000000000051',
      trigger: 'f4900000-0000-4000-8000-000000000052',
      id: 'f4900000-0000-4000-8000-000000000053',
      caseId: CASE_ESCALATED,
      status: 'blocked',
      error: 'POLICY_BLOCK: evidence is stale',
    },
    {
      inbox: 'f4900000-0000-4000-8000-000000000054',
      trigger: 'f4900000-0000-4000-8000-000000000055',
      id: 'f4900000-0000-4000-8000-000000000056',
      caseId: CASE_NEW,
      status: 'budget_exhausted',
      error: 'BUDGET_EXHAUSTED',
    },
  ];
  for (const run of runs) {
    await superuser.query(
      `INSERT INTO nexus.event_inbox (
         id, sandbox_id, consumer_name, event_id, event_type, producer, correlation_id,
         occurred_at, envelope, dispatch_state, received_at, updated_at
       ) VALUES ($1, $2, 'nexus.worker.events.v1', $3, 'nexus.case.created.v1', 'api',
                 'f49-e2e', clock_timestamp(), '{}'::jsonb, 'processed', clock_timestamp(),
                 clock_timestamp())`,
      [run.inbox, SANDBOX_ID, run.trigger],
    );
    await superuser.query(
      `INSERT INTO nexus.workflow_runs (
         id, sandbox_id, case_id, inbox_id, trigger_event_id, trigger_event_type,
         definition_name, definition_version, status, ingress, ingress_hash, effective_at,
         wait_reason, policy_revision, model_revision, config_revision, prompt_revision,
         active_ms_limit, active_ms_used, deadline_at, last_error, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, 'nexus.case.created.v1', 'supply-v1', 'v1',
                 $6, '{}'::jsonb, $8, '2026-11-02T09:00:00Z', NULL, 'northstar-v1',
                 'replay-v1', 'models-default-2026-11-26', 'v1', 300000, 300,
                 clock_timestamp() + interval '1 day', $7, clock_timestamp(),
                 clock_timestamp())`,
      [run.id, SANDBOX_ID, run.caseId, run.inbox, run.trigger, run.status, run.error, HASH],
    );
  }
}

async function seedActions(): Promise<void> {
  const items = [
    {
      itemId: 'f4900000-0000-4000-8000-000000000061',
      dependsOnItemIds: [],
      baseExpectedVersions: [],
      target: { system: 'nexus', type: 'case', id: CASE_INPUT, version: 2 },
      evidenceIds: [],
      payload: {
        kind: 'case.add_internal_note',
        caseId: CASE_INPUT,
        text: 'Dashboard fixture note.',
      },
    },
  ];
  await superuser.query(
    `INSERT INTO nexus.action_proposals (
       id, sandbox_id, case_id, current_revision_id, status, has_procurement,
       created_by_kind, created_by_id, version, created_at, updated_at
     ) VALUES ($1, $2, $3, NULL, 'pending_approval', false, 'workflow', 'supply-v1', 1,
               clock_timestamp(), clock_timestamp())`,
    [PROPOSAL, SANDBOX_ID, CASE_INPUT],
  );
  await superuser.query(
    `INSERT INTO nexus.action_revisions (
       id, sandbox_id, proposal_id, revision_number, state, plan_hash, items,
       required_roles, aggregate_impact_minor, is_procurement, policy_revision,
       policy_content_hash, rationale, authored_by_kind, authored_by_id,
       authored_by_roles, expires_at, created_at, updated_at
     ) VALUES ($1, $2, $3, 1, 'pending_approval', $4, $5::jsonb, '["operator"]'::jsonb,
               NULL, false, 'northstar-v1', $6, 'Dashboard fixture', 'workflow',
               'supply-v1', '[]'::jsonb, clock_timestamp() + interval '1 day',
               clock_timestamp(), clock_timestamp())`,
    [REVISION, SANDBOX_ID, PROPOSAL, 'b'.repeat(64), JSON.stringify(items), 'c'.repeat(64)],
  );
  await superuser.query(
    `UPDATE nexus.action_proposals SET current_revision_id = $1 WHERE id = $2`,
    [REVISION, PROPOSAL],
  );
  const executions = [
    { id: EXEC_UNKNOWN, state: 'unknown', item: 'f4900000-0000-4000-8000-000000000062', key: 'exec-unknown' },
    { id: EXEC_SUCCEEDED, state: 'succeeded', item: 'f4900000-0000-4000-8000-000000000063', key: 'exec-succeeded' },
    { id: EXEC_PENDING, state: 'pending', item: 'f4900000-0000-4000-8000-000000000064', key: 'exec-pending' },
  ];
  for (const execution of executions) {
    await superuser.query(
      `INSERT INTO nexus.action_executions (
         id, sandbox_id, case_id, proposal_id, action_revision_id, item_id,
         command_kind, execution_key, plan_hash, item_hash, state, authorization_basis,
         attempt_count, committed_minor, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, 'case.add_internal_note', $7, $8, $9, $10,
                 'human', 0, NULL, clock_timestamp(), clock_timestamp())`,
      [
        execution.id,
        SANDBOX_ID,
        CASE_INPUT,
        PROPOSAL,
        REVISION,
        execution.item,
        execution.key,
        'd'.repeat(64),
        'e'.repeat(64),
        execution.state,
      ],
    );
  }
}

async function seedAiAndDeadLetter(): Promise<void> {
  await superuser.query(
    `INSERT INTO nexus.budget_accounts (
       id, sandbox_id, owner_kind, owner_id, parent_account_id, depth, cap_microusd,
       used_microusd, reserved_microusd, state, created_at, updated_at
     ) VALUES ($1, $2, 'case', $3, NULL, 0, 100000, 1234, 500, 'active',
               clock_timestamp(), clock_timestamp())`,
    [ACCOUNT, SANDBOX_ID, CASE_RESOLVED],
  );
  const calls = [
    { id: randomUUID(), invocation: randomUUID(), mode: 'replay', state: 'settled', reserved: 0, settled: 0, provider: 'replay', model: 'replay' },
    { id: randomUUID(), invocation: randomUUID(), mode: 'live', state: 'settled', reserved: 1000, settled: 1234, provider: 'openrouter', model: 'openai/gpt' },
    { id: randomUUID(), invocation: randomUUID(), mode: 'live', state: 'reserved', reserved: 500, settled: null, provider: 'openrouter', model: 'openai/gpt' },
  ];
  for (const call of calls) {
    await superuser.query(
      `INSERT INTO nexus.model_calls (
         id, sandbox_id, budget_account_id, gateway_invocation_id, physical_attempt,
         workflow_run_id, role, output_schema_id, schema_version, prompt_version,
         config_revision, provider, model, mode, replay_key, request_hash, state,
         reserved_microusd, settled_microusd, reservations, usage, failure_code,
         diagnostics, started_at, settled_at, created_at
       ) VALUES ($1, $2, $3, $4, 1, NULL, 'write', 'assistant.reply.v1', 1, $5,
                 'models-default-2026-11-26', $6, $7, $8, NULL, $9, $10, $11, $12,
                 $13::jsonb, NULL, NULL, '[]'::jsonb, clock_timestamp(),
                 CASE WHEN $10 = 'settled' THEN clock_timestamp() ELSE NULL END,
                 clock_timestamp())`,
      [
        call.id,
        SANDBOX_ID,
        ACCOUNT,
        call.invocation,
        'a'.repeat(64),
        call.provider,
        call.model,
        call.mode,
        'f'.repeat(64),
        call.state,
        call.reserved,
        call.settled,
        JSON.stringify([{ accountId: ACCOUNT, reservedMicrousd: String(call.reserved) }]),
      ],
    );
  }
  await superuser.query(
    `INSERT INTO nexus.dead_letters (
       id, sandbox_id, consumer_name, event_id, event_type, exchange, routing_key,
       producer, message_id, body_sha256, body_bytes, reason_code, reason_detail,
       created_at
     ) VALUES ($1, $2, 'nexus.worker.events.v1', $3, 'nexus.case.created.v1',
               'nexus.events', 'nexus.case.created.v1', 'api', 'f49-message',
               $4, 12, 'SCHEMA_INVALID', 'The event payload failed schema validation.',
               clock_timestamp())`,
    [DEAD, SANDBOX_ID, randomUUID(), 'b'.repeat(64)],
  );
}

async function seedData(): Promise<void> {
  await superuser.query(
    `TRUNCATE TABLE
       nexus.dashboard_briefings, nexus.model_calls, nexus.budget_accounts,
       nexus.action_executions, nexus.action_revisions, nexus.action_proposals,
       nexus.workflow_jobs, nexus.workflow_steps, nexus.workflow_runs,
       nexus.event_inbox, nexus.dead_letters, nexus.evidence, nexus.audit_events,
       nexus.trace_events, nexus.cases
     CASCADE`,
  );
  await seedCase(CASE_NEW, 'F49 new case', 'new');
  await seedCase(CASE_INPUT, 'F49 input case', 'needs_input');
  await seedCase(CASE_APPROVAL, 'F49 approval case', 'needs_approval');
  await seedCase(CASE_RESOLVED, 'F49 resolved case', 'resolved');
  await seedCase(CASE_ESCALATED, 'F49 escalated case', 'escalated');
  await seedCase(CASE_CANCELLED, 'F49 cancelled case', 'cancelled');
  await seedRuns();
  await seedActions();
  await seedAiAndDeadLetter();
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
  workerPool = createNexusPool('worker', {
    NEXUS_DB_HOST: requiredEnv('NEXUS_TEST_PG_HOST'),
    NEXUS_DB_PORT: requiredEnv('NEXUS_TEST_PG_PORT'),
    NEXUS_DB_NAME: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    NEXUS_WORKER_DB_USER: requiredEnv('NEXUS_TEST_NEXUS_WORKER_USER'),
    NEXUS_WORKER_DB_PASSWORD: requiredEnv('NEXUS_TEST_NEXUS_WORKER_PASSWORD'),
  });
  await seedUsers();
  await seedData();
});

test.afterAll(async () => {
  await workerPool?.end();
  await seedPool?.end();
  await superuser?.end();
});

test('dashboard shows exact aggregates, attention sources and a cached snapshot', async ({
  page,
}) => {
  EXTERNAL_REQUESTS.length = 0;
  page.on('request', trackExternal);
  await signIn(page, 'f49.viewer');
  await expect(page.getByTestId('dashboard-view')).toBeVisible();
  await expect(page.getByTestId('dashboard-as-of')).toContainText('Snapshot');
  await expect(page.getByTestId('metric-value-cases.open')).toHaveText('3');
  await expect(page.getByTestId('metric-value-cases.needs_input')).toHaveText('1');
  await expect(page.getByTestId('metric-value-cases.needs_approval')).toHaveText('1');
  await expect(page.getByTestId('metric-value-cases.resolved')).toHaveText('1');
  await expect(page.getByTestId('metric-value-runs.blocked')).toHaveText('1');
  await expect(page.getByTestId('metric-value-runs.budget_exhausted')).toHaveText('1');
  await expect(page.getByTestId('metric-value-events.dead_letters')).toHaveText('1');
  await expect(page.getByTestId('metric-value-actions.unknown')).toHaveText('1');
  await expect(page.getByTestId('metric-value-ai.calls')).toHaveText('3');
  await expect(page.getByTestId('metric-value-ai.settled_microusd')).toHaveText('1234 µUSD');
  await expect(page.getByTestId('dashboard-activity')).toContainText('zero actual spend');
  await expect(page.getByTestId('dashboard-attention-item')).toHaveCount(7);
  await expect(
    page.getByTestId('dashboard-attention').getByRole('link', { name: 'Open case' }).first(),
  ).toHaveAttribute('href', `/cases/${CASE_INPUT}`);

  const first = (await page.evaluate(async () =>
    (await fetch('/api/v1/dashboard')).json(),
  )) as { snapshotId: string; asOf: string };
  const second = (await page.evaluate(async () =>
    (await fetch('/api/v1/dashboard')).json(),
  )) as { snapshotId: string; asOf: string };
  expect(second.snapshotId).toBe(first.snapshotId);
  expect(second.asOf).toBe(first.asOf);
  expect(EXTERNAL_REQUESTS).toEqual([]);
});

test('operator requests an explicit worker briefing with source links and replay cost', async ({
  page,
}) => {
  EXTERNAL_REQUESTS.length = 0;
  page.on('request', trackExternal);
  await signIn(page, 'f49.operator');
  await page.getByTestId('briefing-generate').click();
  await expect(page.getByTestId('briefing-result')).toBeVisible();

  let briefingId: string | null = null;
  await expect
    .poll(async () => {
      const rows = await superuser.query<{ id: string; status: string }>(
        `SELECT id, status FROM nexus.dashboard_briefings
         ORDER BY created_at DESC LIMIT 1`,
      );
      briefingId = rows.rows[0]?.id ?? null;
      return rows.rows[0]?.status ?? null;
    })
    .toBe('queued');
  expect(briefingId).not.toBeNull();

  const processor = new DashboardBriefingProcessor(
    createDashboardStore(createNexusDb(workerPool!)),
  );
  expect(await processor.processNext(new ReplayBriefingGenerator())).toBe(true);

  await expect(page.getByTestId('briefing-status')).toContainText('completed', {
    timeout: 20_000,
  });
  await expect(page.getByTestId('briefing-section')).toHaveCount(3);
  await expect(page.getByTestId('briefing-metric-link').first()).toHaveAttribute(
    'href',
    /^#metric-/,
  );
  await expect(page.getByTestId('briefing-case-link').first()).toHaveAttribute(
    'href',
    `/cases/${CASE_INPUT}`,
  );
  await expect(page.getByTestId('briefing-cost')).toContainText('zero actual spend');
  const stored = await superuser.query<{ status: string; cost_basis: string }>(
    `SELECT status, cost_basis FROM nexus.dashboard_briefings WHERE id = $1`,
    [briefingId],
  );
  expect(stored.rows[0]).toEqual({ status: 'completed', cost_basis: 'replay' });
  expect(EXTERNAL_REQUESTS).toEqual([]);
});

test('viewer is read-only and the dashboard stays usable at 360px', async ({ page }) => {
  EXTERNAL_REQUESTS.length = 0;
  page.on('request', trackExternal);
  await page.setViewportSize({ width: 360, height: 800 });
  await signIn(page, 'f49.viewer');
  await expect(page.getByTestId('dashboard-view')).toBeVisible();
  await expect(page.getByTestId('briefing-generate')).toHaveCount(0);
  await expect(page.getByTestId('dashboard-briefing-readonly')).toBeVisible();
  await expect(page.getByTestId('dashboard-attention')).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1,
  );
  expect(overflow).toBe(false);
  expect(EXTERNAL_REQUESTS).toEqual([]);
});
