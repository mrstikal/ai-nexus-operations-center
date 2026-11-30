import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import type { Client } from 'pg';
import { RoleSchema, type Role } from '@nexus/contracts';
import { createFilePolicySource } from '@nexus/application/actions/policy-source';
import { hashPassword } from '@nexus/application/identity/passwords';
import { KnowledgeIngestService } from '@nexus/application/knowledge/ingest';
import { KnowledgePublishService } from '@nexus/application/knowledge/publish';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createIdentityUser } from '@nexus/db/repositories/identity';
import { createKnowledgeStore } from '@nexus/db/repositories/knowledge';
import {
  applyMigrations as applyEnterpriseMigrations,
  loadMigrations as loadEnterpriseMigrations,
} from '@nexus/enterprise-db/migrate';
import { seedEnterpriseSupply } from '@nexus/enterprise-db/seed';

const { Client: PgClient } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const sandboxId = '00000000-0000-4000-8000-000000000001';
const harborviewCustomerId = '30000000-0000-4000-8000-000000000008';
const addressOrderId = '60000000-0000-4000-8000-000000000001';
const returnOrderId = '60000000-0000-4000-8000-000000000008';
const testPassword = 'f44-e2e-password-only';
const webPort = requiredEnv('NEXUS_E2E_PORT');
const webOrigin = `http://127.0.0.1:${webPort}`;
const simulatorEntry = path.join(root, 'apps/enterprise-sim/dist/main.js');
const workerEntry = path.join(root, 'apps/worker/dist/main.js');

const USERS = [
  { username: 'f44.operator', displayName: 'F44 Operator', roles: ['operator', 'viewer'] },
  { username: 'f44.ops', displayName: 'F44 Ops Approver', roles: ['approver_ops', 'viewer'] },
  { username: 'f44.viewer', displayName: 'F44 Viewer', roles: ['viewer'] },
] as const;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:e2e F44`);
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
    application_name: 'f44-three-scenarios',
    connectionTimeoutMillis: 5000,
  };
}

function workerEnv(simulatorBaseUrl: string): Record<string, string> {
  return {
    ...process.env,
    NEXUS_DB_HOST: requiredEnv('NEXUS_TEST_PG_HOST'),
    NEXUS_DB_PORT: requiredEnv('NEXUS_TEST_PG_PORT'),
    NEXUS_DB_NAME: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    NEXUS_WORKER_DB_USER: requiredEnv('NEXUS_TEST_NEXUS_WORKER_USER'),
    NEXUS_WORKER_DB_PASSWORD: requiredEnv('NEXUS_TEST_NEXUS_WORKER_PASSWORD'),
    NEXUS_RABBIT_HOST: requiredEnv('NEXUS_TEST_RABBIT_HOST'),
    NEXUS_RABBIT_PORT: requiredEnv('NEXUS_TEST_RABBIT_PORT'),
    NEXUS_RABBIT_USER: requiredEnv('NEXUS_TEST_RABBIT_USER'),
    NEXUS_RABBIT_PASSWORD: requiredEnv('NEXUS_TEST_RABBIT_PASSWORD'),
    NEXUS_RABBIT_VHOST: requiredEnv('NEXUS_TEST_RABBIT_VHOST'),
    ENTERPRISE_SIM_BASE_URL: simulatorBaseUrl,
    ENTERPRISE_SIM_READ_TOKEN: requiredEnv('NEXUS_TEST_ENTERPRISE_READ_TOKEN'),
    ENTERPRISE_SIM_COMMAND_TOKEN: requiredEnv('NEXUS_TEST_ENTERPRISE_COMMAND_TOKEN'),
    NEXUS_BLOB_ROOT: path.resolve('.data/e2e-blobs'),
  };
}

interface SpawnedProcess {
  readonly label: string;
  readonly child: ChildProcess;
  output(): string;
  stop(): Promise<void>;
}

function waitForExit(child: ChildProcess, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
      resolve();
    }, timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
  }
  return waitForExit(child);
}

async function spawnReady(
  label: string,
  entry: string,
  env: Record<string, string>,
  readyPattern: RegExp,
): Promise<{ process: SpawnedProcess; match: RegExpExecArray }> {
  if (!existsSync(entry)) {
    throw new Error(`${label} is not compiled; run pnpm build first`);
  }
  const child = spawn(process.execPath, [entry], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on('data', (chunk: string) => {
    stderr += chunk;
  });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const match = readyPattern.exec(stdout);
    if (match) {
      return {
        process: {
          label,
          child,
          output: () => `stdout:\n${stdout.slice(-6000)}\nstderr:\n${stderr.slice(-6000)}`,
          stop: () => stopChild(child),
        },
        match,
      };
    }
    if (child.exitCode !== null) {
      throw new Error(`${label} exited before ready. stderr: ${stderr.slice(0, 4000)}`);
    }
    await sleep(50);
  }
  child.kill('SIGKILL');
  throw new Error(`${label} did not become ready. stderr: ${stderr.slice(0, 4000)}`);
}

async function startSimulator(): Promise<{ process: SpawnedProcess; baseUrl: string }> {
  const started = await spawnReady(
    'simulator',
    simulatorEntry,
    {
      ...process.env,
      PORT: '0',
      ENTERPRISE_DB_HOST: requiredEnv('NEXUS_TEST_PG_HOST'),
      ENTERPRISE_DB_PORT: requiredEnv('NEXUS_TEST_PG_PORT'),
      ENTERPRISE_DB_NAME: requiredEnv('NEXUS_TEST_PG_DATABASE'),
      ENTERPRISE_APP_DB_USER: requiredEnv('NEXUS_TEST_ENTERPRISE_APP_USER'),
      ENTERPRISE_APP_DB_PASSWORD: requiredEnv('NEXUS_TEST_ENTERPRISE_APP_PASSWORD'),
      ENTERPRISE_SIM_READ_TOKEN: requiredEnv('NEXUS_TEST_ENTERPRISE_READ_TOKEN'),
      ENTERPRISE_SIM_COMMAND_TOKEN: requiredEnv('NEXUS_TEST_ENTERPRISE_COMMAND_TOKEN'),
    },
    /ENTERPRISE_SIM_READY port=(\d+)/,
  );
  return {
    process: started.process,
    baseUrl: `http://127.0.0.1:${started.match[1]}`,
  };
}

async function startWorker(simulatorBaseUrl: string): Promise<SpawnedProcess> {
  const started = await spawnReady(
    'worker',
    workerEntry,
    workerEnv(simulatorBaseUrl),
    /NEXUS_WORKER_READY/,
  );
  return started.process;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function signIn(page: Page, username: string): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(testPassword);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(`${webOrigin}/`);
  await expect(page.getByTestId('account-name')).toBeVisible();
}

async function switchUser(page: Page, username: string): Promise<void> {
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(`${webOrigin}/login`);
  await signIn(page, username);
}

let superuser: Client;
let seedPool: ReturnType<typeof createNexusPool> | null = null;
let simulator: SpawnedProcess | null = null;
let worker: SpawnedProcess | null = null;
let simulatorBaseUrl = '';

async function publishPolicy(): Promise<void> {
  const apiPool = createNexusPool('api', {
    NEXUS_DB_HOST: requiredEnv('NEXUS_TEST_PG_HOST'),
    NEXUS_DB_PORT: requiredEnv('NEXUS_TEST_PG_PORT'),
    NEXUS_DB_NAME: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    NEXUS_API_DB_USER: requiredEnv('NEXUS_TEST_NEXUS_API_USER'),
    NEXUS_API_DB_PASSWORD: requiredEnv('NEXUS_TEST_NEXUS_API_PASSWORD'),
  });
  try {
    const db = createNexusDb(apiPool);
    const policySource = createFilePolicySource({ cache: false });
    const knowledgeStore = createKnowledgeStore(db);
    const ingest = new KnowledgeIngestService(knowledgeStore, policySource);
    const ingested = await ingest.ingest({
      sandboxId,
      kind: 'policy',
      policyId: 'northstar',
      sourcePath: 'fixtures/knowledge/northstar-v1.md',
      effectiveFrom: null,
      actorId: 'f44-test',
      requestId: randomUUID(),
      correlationId: randomUUID(),
    });
    const publish = new KnowledgePublishService(knowledgeStore, policySource);
    await publish.publish({
      sandboxId,
      documentId: ingested.document.id,
      actorId: 'f44-test',
      requestId: randomUUID(),
      correlationId: randomUUID(),
    });
  } finally {
    await apiPool.end();
  }
}

async function scalar(sql: string, parameters: readonly unknown[] = []): Promise<number> {
  const result = await superuser.query<{ count: string }>(sql, [...parameters]);
  return Number(result.rows[0]?.count ?? '0');
}

async function runStatusForCase(caseId: string): Promise<string | null> {
  const result = await superuser.query<{ status: string }>(
    `SELECT status FROM nexus.workflow_runs
     WHERE sandbox_id = $1 AND case_id = $2
     ORDER BY created_at DESC, id DESC LIMIT 1`,
    [sandboxId, caseId],
  );
  return result.rows[0]?.status ?? null;
}

async function waitFor<T>(
  read: () => Promise<T | null>,
  label: string,
  timeoutMs = 90_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== null) {
      return value;
    }
    await sleep(500);
  }
  throw new Error(`Timed out waiting for ${label}; worker=${worker?.output() ?? 'none'}`);
}

async function waitForRun(caseId: string, status: string): Promise<void> {
  await waitFor(async () => {
    const current = await runStatusForCase(caseId);
    if (current === 'failed') {
      throw new Error(`The customer run failed while waiting for ${status}`);
    }
    return current === status ? status : null;
  }, `${status}`).catch(async (error: unknown) => {
    const diagnostics = await superuser.query(
      `SELECT run.status, run.wait_reason, run.last_error,
              (SELECT json_agg(json_build_object('step', step.step_key, 'status', step.status,
                                                 'error', step.error_class))
               FROM nexus.workflow_steps AS step WHERE step.run_id = run.id) AS steps,
              (SELECT json_agg(json_build_object('kind', ev.kind, 'facts', ev.captured_facts))
               FROM (SELECT kind, captured_facts FROM nexus.evidence
                     WHERE case_id = $2 ORDER BY captured_at DESC LIMIT 6) AS ev) AS evidence,
              (SELECT json_agg(row_to_json(execution))
               FROM (SELECT * FROM nexus.action_executions
                     WHERE sandbox_id = $1 AND case_id = $2) AS execution) AS executions,
              (SELECT json_agg(row_to_json(attempt))
               FROM (SELECT * FROM nexus.action_execution_attempts
                     WHERE sandbox_id = $1 AND execution_id IN (
                       SELECT id FROM nexus.action_executions
                       WHERE sandbox_id = $1 AND case_id = $2
                     )) AS attempt) AS attempts,
              (SELECT json_agg(row_to_json(revision))
               FROM (SELECT id, plan_hash, items FROM nexus.action_revisions
                     WHERE sandbox_id = $1 AND id IN (
                       SELECT action_revision_id FROM nexus.action_executions
                       WHERE sandbox_id = $1 AND case_id = $2
                     )) AS revision) AS revisions,
              (SELECT json_agg(json_build_object('event', trace.event, 'data', trace.data))
               FROM (SELECT event, data FROM nexus.trace_events
                     WHERE run_id = run.id ORDER BY sequence DESC LIMIT 6) AS trace) AS trace
       FROM nexus.workflow_runs AS run
       WHERE run.sandbox_id = $1 AND run.case_id = $2
       ORDER BY run.created_at DESC LIMIT 1`,
      [sandboxId, caseId],
    );
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}; diagnostics=${JSON.stringify(diagnostics.rows)}; worker=${worker?.output() ?? 'none'}; simulator=${simulator?.output() ?? 'none'}`,
    );
  });
}

function caseIdFromUrl(page: Page): string {
  const match = new URL(page.url()).pathname.match(/\/cases\/([0-9a-f-]{36})$/);
  if (!match) {
    throw new Error(`Unexpected case URL ${page.url()}`);
  }
  return match[1]!;
}

async function launchVariant(page: Page, variant: string): Promise<string> {
  await page.goto('/demo');
  await expect(page.getByTestId('customer-launch-panel')).toBeVisible();
  await page.getByTestId(`customer-launch-${variant}`).click();
  await expect(page).toHaveURL(new RegExp(`/cases/[0-9a-f-]{36}\\?customerTemplate=${variant}$`));
  return caseIdFromUrl(page);
}

async function submitClaim(page: Page, variant: string, caseId: string): Promise<void> {
  await waitForRun(caseId, 'waiting_input');
  await page.goto(`/cases/${caseId}?customerTemplate=${variant}`);
  await expect(page.getByTestId('case-workbench')).toBeVisible();
  await page.getByRole('tab', { name: 'Actions' }).click();
  await expect(page.getByTestId('customer-intake')).toBeVisible();
  await page.getByTestId('customer-intake-submit').click();
  await expect(page.getByTestId('action-notice')).toBeVisible();
}

async function selectQueueCase(page: Page, caseId: string): Promise<void> {
  const row = page.getByTestId('approval-table').locator('tbody tr').filter({ hasText: caseId });
  await expect(row).toHaveCount(1);
  await row.getByTestId('approval-select').click();
  await expect(page.getByTestId('proposal-review')).toBeVisible();
}

async function approveInUi(page: Page, reason: string): Promise<void> {
  await page.getByTestId('decision-reason').fill(reason);
  await page.getByTestId('decision-confirm').check();
  await page.getByTestId('decision-submit').click();
}

async function approveAsOps(page: Page, caseId: string, reason: string): Promise<void> {
  await switchUser(page, 'f44.ops');
  await page.goto('/approvals');
  await expect(page.getByTestId('approval-center')).toBeVisible();
  await selectQueueCase(page, caseId);
  await approveInUi(page, reason);
}

test.describe.configure({ mode: 'serial', timeout: 300_000 });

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
  const enterpriseMigrator = new PgClient(
    pgConfig(
      requiredEnv('NEXUS_TEST_ENTERPRISE_MIGRATOR_USER'),
      requiredEnv('NEXUS_TEST_ENTERPRISE_MIGRATOR_PASSWORD'),
    ),
  );
  await migrator.connect();
  await enterpriseMigrator.connect();
  try {
    await applyMigrations(migrator, {
      schema: 'nexus',
      migrations: loadMigrations(path.join(root, 'packages/db/migrations')),
    });
    await applyEnterpriseMigrations(enterpriseMigrator, {
      schema: 'enterprise',
      migrations: loadEnterpriseMigrations(path.join(root, 'packages/enterprise-db/migrations')),
    });
    await seedEnterpriseSupply(enterpriseMigrator, {
      fixturesDirectory: path.join(root, 'fixtures/company'),
    });
  } finally {
    await enterpriseMigrator.end();
    await migrator.end();
  }
  await superuser.query(
    `INSERT INTO nexus.sandboxes
       (id, name, status, business_effective_at, version, created_at, updated_at)
     VALUES ($1, 'F44 sandbox', 'active', '2026-11-02T09:00:00Z', 1,
             clock_timestamp(), clock_timestamp())
     ON CONFLICT (id) DO NOTHING`,
    [sandboxId],
  );
  await superuser.query(
    `UPDATE nexus.active_sandbox
     SET sandbox_id = $1, updated_at = clock_timestamp()
     WHERE singleton = true`,
    [sandboxId],
  );
  seedPool = createNexusPool('api', {
    NEXUS_DB_HOST: requiredEnv('NEXUS_TEST_PG_HOST'),
    NEXUS_DB_PORT: requiredEnv('NEXUS_TEST_PG_PORT'),
    NEXUS_DB_NAME: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    NEXUS_API_DB_USER: requiredEnv('NEXUS_TEST_NEXUS_API_USER'),
    NEXUS_API_DB_PASSWORD: requiredEnv('NEXUS_TEST_NEXUS_API_PASSWORD'),
  });
  const identityDb = createNexusDb(seedPool);
  for (const user of USERS) {
    const roles: Role[] = RoleSchema.array().parse(user.roles);
    await createIdentityUser(identityDb, {
      username: user.username,
      displayName: user.displayName,
      roles,
      password: await hashPassword(testPassword),
    });
  }
  await publishPolicy();
  const simulatorStarted = await startSimulator();
  simulator = simulatorStarted.process;
  simulatorBaseUrl = simulatorStarted.baseUrl;
  worker = await startWorker(simulatorBaseUrl);
});

test.afterAll(async () => {
  await worker?.stop();
  await simulator?.stop();
  await seedPool?.end();
  await superuser?.end();
});

test('completes the delivery-status intent with a protected, approved communication', async ({
  page,
}) => {
  test.setTimeout(300_000);
  const externalRequests: string[] = [];
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') {
      externalRequests.push(url.href);
      await route.abort();
      return;
    }
    await route.continue();
  });
  await signIn(page, 'f44.operator');
  const caseId = await launchVariant(page, 'delivery-status');
  await submitClaim(page, 'delivery-status', caseId);
  await waitForRun(caseId, 'waiting_approval');

  await page.goto(`/cases/${caseId}?customerTemplate=delivery-status`);
  await expect(page.getByTestId('customer-context')).toContainText('CUS-HARBORVIEW');
  await expect(page.getByTestId('customer-context')).toContainText('SO-2026-2008');
  await page.getByRole('tab', { name: 'Resolution' }).click();
  await expect(page.getByTestId('customer-resolution')).toContainText('status response');
  await page.getByRole('tab', { name: 'Communication' }).click();
  await expect(page.getByTestId('customer-response-draft')).toBeVisible();
  await expect(page.getByTestId('customer-message-state')).toContainText('not sent until');
  await expect(page.getByTestId('customer-claims')).toContainText('is currently delivered');

  const baseline = await scalar(
    `SELECT count(*) FROM enterprise.communications
     WHERE sandbox_id = $1 AND recipient_customer_id = $2`,
    [sandboxId, harborviewCustomerId],
  );
  await expect(
    page.getByRole('button', { name: 'Approve' }),
  ).toHaveCount(0);

  await approveAsOps(
    page,
    caseId,
    'Operations approves the source-backed delivery status response and its exact plan.',
  );
  await waitForRun(caseId, 'completed');

  expect(await scalar(
    `SELECT count(*) FROM enterprise.communications
     WHERE sandbox_id = $1 AND recipient_customer_id = $2`,
    [sandboxId, harborviewCustomerId],
  )).toBe(baseline + 1);
  expect(await scalar(
    `SELECT count(*) FROM nexus.action_executions
     WHERE sandbox_id = $1 AND case_id = $2 AND state = 'succeeded'`,
    [sandboxId, caseId],
  )).toBe(1);

  await switchUser(page, 'f44.operator');
  await page.goto(`/cases/${caseId}?customerTemplate=delivery-status`);
  await page.getByRole('tab', { name: 'Communication' }).click();
  await expect(page.getByTestId('customer-message-state')).toContainText('completed');
  await page.getByRole('tab', { name: 'History' }).click();
  await expect(page.getByTestId('case-history')).toContainText('completed');
  expect(externalRequests).toEqual([]);
});

test('posts exactly the approved return and address effects through the shared executor', async ({
  page,
}) => {
  test.setTimeout(300_000);
  await signIn(page, 'f44.operator');
  const returnCase = await launchVariant(page, 'return');
  await submitClaim(page, 'return', returnCase);
  await waitForRun(returnCase, 'waiting_approval');

  const baselineReturns = await scalar(
    `SELECT count(*) FROM enterprise.return_authorizations
     WHERE sandbox_id = $1 AND sales_order_id = $2`,
    [sandboxId, returnOrderId],
  );
  const baselineMessages = await scalar(
    `SELECT count(*) FROM enterprise.communications
     WHERE sandbox_id = $1 AND recipient_customer_id = $2`,
    [sandboxId, harborviewCustomerId],
  );
  await approveAsOps(page, returnCase, 'Operations approves the eligible return and its message.');
  await waitForRun(returnCase, 'completed');
  expect(await scalar(
    `SELECT count(*) FROM enterprise.return_authorizations
     WHERE sandbox_id = $1 AND sales_order_id = $2`,
    [sandboxId, returnOrderId],
  )).toBe(baselineReturns + 1);
  expect(await scalar(
    `SELECT count(*) FROM enterprise.communications
     WHERE sandbox_id = $1 AND recipient_customer_id = $2`,
    [sandboxId, harborviewCustomerId],
  )).toBe(baselineMessages + 1);

  await switchUser(page, 'f44.operator');
  const addressCase = await launchVariant(page, 'address-change');
  await submitClaim(page, 'address-change', addressCase);
  await waitForRun(addressCase, 'waiting_approval');
  expect(await scalar(
    `SELECT count(*) FROM enterprise.sales_order_delivery_addresses
     WHERE sandbox_id = $1 AND sales_order_id = $2`,
    [sandboxId, addressOrderId],
  )).toBe(0);
  await approveAsOps(page, addressCase, 'Operations approves the pre-dispatch address update.');
  await waitForRun(addressCase, 'completed');
  const addresses = await superuser.query<{ postal_code: string; country_code: string }>(
    `SELECT postal_code, country_code FROM enterprise.sales_order_delivery_addresses
     WHERE sandbox_id = $1 AND sales_order_id = $2`,
    [sandboxId, addressOrderId],
  );
  expect(addresses.rows).toEqual([{ postal_code: '3011 AB', country_code: 'NL' }]);
});

test('escalates damaged, unsupported and unknown identity without inventing a resolution', async ({
  page,
}) => {
  test.setTimeout(300_000);
  await signIn(page, 'f44.operator');
  for (const variant of ['damaged-item', 'unsupported', 'unknown-customer'] as const) {
    const caseId = await launchVariant(page, variant);
    await submitClaim(page, variant, caseId);
    await waitForRun(caseId, 'waiting_input');
    await page.goto(`/cases/${caseId}?customerTemplate=${variant}`);
    await page.getByRole('tab', { name: 'Resolution' }).click();
    await expect(page.getByTestId('customer-resolution')).toBeVisible();
    const status = await page.getByTestId('customer-resolution').textContent();
    expect(status).toContain(
      variant === 'unknown-customer' ? 'needs input' : 'escalate',
    );
    expect(await scalar(
      `SELECT count(*) FROM nexus.action_proposals WHERE sandbox_id = $1 AND case_id = $2`,
      [sandboxId, caseId],
    )).toBe(0);
    expect(await scalar(
      `SELECT count(*) FROM nexus.action_executions WHERE sandbox_id = $1 AND case_id = $2`,
      [sandboxId, caseId],
    )).toBe(0);
  }
});

test('links a billing request to exactly one B child and exposes both sides of the link', async ({
  page,
}) => {
  test.setTimeout(300_000);
  await signIn(page, 'f44.operator');
  const parentCase = await launchVariant(page, 'billing-discrepancy');
  await submitClaim(page, 'billing-discrepancy', parentCase);
  await waitForRun(parentCase, 'waiting_dependency');

  const dependency = await superuser.query<{
    child_case_id: string;
    child_trigger_event_id: string;
  }>(
    `SELECT child_case_id, child_trigger_event_id
     FROM nexus.workflow_dependencies
     WHERE sandbox_id = $1 AND parent_case_id = $2 AND state = 'waiting'
     LIMIT 1`,
    [sandboxId, parentCase],
  );
  expect(dependency.rows).toHaveLength(1);
  const childCase = dependency.rows[0]!.child_case_id;
  expect(dependency.rows[0]!.child_trigger_event_id).toMatch(/[0-9a-f-]{36}/);

  await page.goto(`/cases/${parentCase}?customerTemplate=billing-discrepancy`);
  await page.getByRole('tab', { name: 'Links' }).click();
  await expect(page.getByTestId('customer-link-child')).toHaveAttribute(
    'href',
    `/cases/${childCase}`,
  );
  await page.getByTestId('customer-link-child').click();
  await expect(page).toHaveURL(`${webOrigin}/cases/${childCase}`);
  await page.getByRole('tab', { name: 'Links' }).click();
  await expect(page.getByTestId('customer-link-parent').first()).toHaveAttribute(
    'href',
    `/cases/${parentCase}`,
  );
  expect(await scalar(
    `SELECT count(*) FROM nexus.case_entity_links
     WHERE sandbox_id = $1 AND case_id = $2 AND system = 'nexus' AND entity_type LIKE 'dependency_%'`,
    [sandboxId, childCase],
  )).toBe(2);
});

test('keeps the C intake read-only for a viewer and operates the tabs at 360px with the keyboard', async ({
  page,
}) => {
  test.setTimeout(300_000);
  await signIn(page, 'f44.operator');
  const caseId = await launchVariant(page, 'delivery-status');
  await submitClaim(page, 'delivery-status', caseId);
  await waitForRun(caseId, 'waiting_approval');

  await switchUser(page, 'f44.viewer');
  await page.goto(`/cases/${caseId}`);
  await expect(page.getByTestId('case-workbench')).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Actions' })).toHaveCount(0);
  await expect(page.getByRole('tab', { name: 'Request' })).toBeVisible();
  const denied = await page.evaluate(async (input) => {
    const csrf = await fetch('/api/v1/auth/csrf', {
      cache: 'no-store',
      credentials: 'same-origin',
    });
    const token = ((await csrf.json()) as { csrfToken?: string }).csrfToken ?? '';
    const response = await fetch(`/api/v1/cases/${input.caseId}/input`, {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': token,
      },
      body: JSON.stringify({
        fields: [{ field: 'customer_reference', value: 'CUS-HARBORVIEW' }],
        reason: 'viewer must be denied',
      }),
    });
    return { status: response.status };
  }, { caseId });
  expect(denied.status).toBe(403);

  await switchUser(page, 'f44.operator');
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(`/cases/${caseId}`);
  await expect(page.getByTestId('case-workbench')).toBeVisible();
  const tabs = page.getByRole('tab');
  const count = await tabs.count();
  expect(count).toBeGreaterThanOrEqual(5);
  await page.getByRole('tab', { name: 'Links' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('customer-links')).toBeVisible();
  await page.getByRole('tab', { name: 'Communication' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('customer-communication')).toBeVisible();
  const layout = await page.evaluate(() => {
    const tabList = document.querySelector<HTMLElement>('[data-testid="case-tabs"]');
    return {
      pageWidth: document.documentElement.scrollWidth,
      viewport: window.innerWidth,
      tabsRight: tabList === null ? 0 : tabList.getBoundingClientRect().right,
    };
  });
  expect(layout.pageWidth).toBeLessThanOrEqual(layout.viewport + 1);
  expect(layout.tabsRight).toBeLessThanOrEqual(layout.viewport + 1);
});
