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
import { startMetadataFake, type MetadataFake } from '../helpers/f81-metadata-fake.js';

const { Client: PgClient } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const sandboxId = '00000000-0000-4000-8000-000000000001';
const testPassword = 'f89-e2e-password-only';
const secretCanary = 'f89-e2e-worker-secret-canary';
const webPort = requiredEnv('NEXUS_E2E_PORT');
const webOrigin = `http://127.0.0.1:${webPort}`;
const blobRoot = path.resolve('.data/e2e-blobs');
const simulatorEntry = path.join(root, 'apps/enterprise-sim/dist/main.js');
const extractorEntry = path.join(root, 'apps/document-extractor/dist/main.js');
const workerEntry = path.join(root, 'apps/worker/dist/main.js');
const LIVE_REVISION = 'models-live-f89-e2e';

const USERS = [
  {
    username: 'f89.admin',
    displayName: 'F89 Admin',
    roles: ['admin', 'operator', 'viewer'],
  },
  { username: 'f89.operator', displayName: 'F89 Operator', roles: ['operator', 'viewer'] },
  { username: 'f89.ops', displayName: 'F89 Ops Approver', roles: ['approver_ops', 'viewer'] },
  {
    username: 'f89.finance',
    displayName: 'F89 Finance Approver',
    roles: ['approver_finance', 'viewer'],
  },
  { username: 'f89.viewer', displayName: 'F89 Viewer', roles: ['viewer'] },
] as const;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:e2e F89`);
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
    application_name: 'f89-provider-gate',
    connectionTimeoutMillis: 5000,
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

async function startExtractor(): Promise<{ process: SpawnedProcess; baseUrl: string }> {
  const started = await spawnReady(
    'extractor',
    extractorEntry,
    { ...process.env, PORT: '0' },
    /NEXUS_EXTRACTOR_READY port=(\d+)/,
  );
  return {
    process: started.process,
    baseUrl: `http://127.0.0.1:${started.match[1]}`,
  };
}

function workerEnv(simulatorBaseUrl: string, extractorBaseUrl: string): Record<string, string> {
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
    NEXUS_EXTRACTOR_URL: extractorBaseUrl,
    NEXUS_BLOB_ROOT: blobRoot,
    OPENROUTER_BASE_URL: fake.baseUrl,
    OPENROUTER_API_KEY: secretCanary,
  };
}

async function startWorker(simulatorBaseUrl: string, extractorBaseUrl: string): Promise<SpawnedProcess> {
  return (
    await spawnReady(
      'worker',
      workerEntry,
      workerEnv(simulatorBaseUrl, extractorBaseUrl),
      /NEXUS_WORKER_READY/,
    )
  ).process;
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
let fake: MetadataFake;
let simulator: SpawnedProcess | null = null;
let extractor: SpawnedProcess | null = null;
let worker: SpawnedProcess | null = null;
let simulatorBaseUrl = '';
let extractorBaseUrl = '';
let liveCaseId = '';
const providerRequests: string[] = [];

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
      actorId: 'f89-test',
      requestId: randomUUID(),
      correlationId: randomUUID(),
    });
    const publish = new KnowledgePublishService(knowledgeStore, policySource);
    await publish.publish({
      sandboxId,
      documentId: ingested.document.id,
      actorId: 'f89-test',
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

async function waitFor<T>(
  read: () => Promise<T | null>,
  label: string,
  timeoutMs = 120_000,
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

async function runStatusForCase(caseId: string): Promise<string | null> {
  const result = await superuser.query<{ status: string }>(
    `SELECT status FROM nexus.workflow_runs
     WHERE sandbox_id = $1 AND case_id = $2
     ORDER BY created_at DESC, id DESC LIMIT 1`,
    [sandboxId, caseId],
  );
  return result.rows[0]?.status ?? null;
}

async function waitForRun(caseId: string, status: string, timeoutMs = 150_000): Promise<void> {
  await waitFor(async () => {
    const current = await runStatusForCase(caseId);
    if (current === 'failed') {
      throw new Error(`The run failed while waiting for ${status}`);
    }
    return current === status ? status : null;
  }, `${status} for case ${caseId}`, timeoutMs).catch(async (error: unknown) => {
    const diagnostics = await superuser.query(
      `SELECT run.status, run.wait_reason, run.last_error,
              (SELECT json_agg(json_build_object('step', step.step_key, 'status', step.status,
                                                 'error', step.error_class))
               FROM nexus.workflow_steps AS step WHERE step.run_id = run.id) AS steps,
              (SELECT json_agg(json_build_object('mode', call.mode, 'model', call.requested_model,
                                                 'state', call.state, 'failure', call.failure_code))
               FROM (SELECT * FROM nexus.model_calls WHERE workflow_run_id = run.id) AS call) AS calls
       FROM nexus.workflow_runs AS run
       WHERE run.sandbox_id = $1 AND run.case_id = $2
       ORDER BY run.created_at DESC LIMIT 1`,
      [sandboxId, caseId],
    );
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}; diagnostics=${JSON.stringify(diagnostics.rows)}; provider=${JSON.stringify(fake.chatRequests.slice(-3))}`,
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

async function approveInUi(page: Page, reason: string): Promise<void> {
  await page.getByTestId('decision-reason').fill(reason);
  await page.getByTestId('decision-confirm').check();
  await page.getByTestId('decision-submit').click();
}

async function approveAs(page: Page, username: string, caseId: string, reason: string): Promise<void> {
  await switchUser(page, username);
  await page.goto('/approvals', { waitUntil: 'networkidle' });
  const main = page.getByRole('main');
  await expect(main.getByTestId('approval-center')).toBeVisible();
  const row = main.getByTestId('approval-table').locator('tbody tr').filter({ hasText: caseId });
  await expect(row).toHaveCount(1);
  await row.getByTestId('approval-select').click();
  await expect(main.getByTestId('proposal-review')).toBeVisible();
  await approveInUi(page, reason);
}

async function uploadText(page: Page, name: string, text: string): Promise<void> {
  await page.goto('/documents');
  await expect(page.getByTestId('document-upload-input')).toHaveCount(1);
  await page.getByTestId('document-upload-input').setInputFiles({
    name,
    mimeType: 'text/plain',
    buffer: Buffer.from(text, 'utf8'),
  });
  await page.getByTestId('document-upload-submit').click();
  await expect(page.getByTestId('document-upload-notice')).toBeVisible();
}

async function openDocument(page: Page, name: string): Promise<void> {
  await page.goto('/documents');
  await page.getByRole('link', { name }).first().click();
  await expect(page.getByTestId('document-detail')).toBeVisible();
}

async function launchCaseFromDocument(
  page: Page,
  scenario: 'supply' | 'reconciliation',
  maximum: string,
): Promise<string> {
  const launcher = page.getByTestId('document-case-launcher');
  await expect(launcher).toBeVisible();
  await launcher.getByTestId('document-case-scenario').selectOption(scenario);
  await launcher.getByTestId('execution-mode-live').check();
  await launcher.getByTestId('execution-max').fill(maximum);
  await launcher.getByTestId('execution-preview-submit').click();
  await expect(launcher.getByTestId('execution-preview')).toBeVisible();
  await expect(launcher.getByTestId('execution-readiness')).toContainText('Ready');
  await launcher.getByTestId('execution-consent').check();
  await launcher.getByTestId('document-case-launch').click();
  await expect(page).toHaveURL(/\/cases\/[0-9a-f-]{36}/);
  return caseIdFromUrl(page);
}

test.describe.configure({ mode: 'serial', timeout: 600_000 });

test.beforeAll(async () => {
  superuser = new PgClient(
    pgConfig(requiredEnv('NEXUS_TEST_SUPERUSER_USER'), requiredEnv('NEXUS_TEST_SUPERUSER_PASSWORD')),
  );
  await superuser.connect();
  const migrator = new PgClient(
    pgConfig(requiredEnv('NEXUS_TEST_NEXUS_MIGRATOR_USER'), requiredEnv('NEXUS_TEST_NEXUS_MIGRATOR_PASSWORD')),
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
     VALUES ($1, 'F89 sandbox', 'active', '2026-11-02T09:00:00Z', 1,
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
  fake = await startMetadataFake({
    pricingSnapshotPath: path.join(root, 'config/pricing.snapshot.json'),
  });
  const simulatorStarted = await startSimulator();
  simulator = simulatorStarted.process;
  simulatorBaseUrl = simulatorStarted.baseUrl;
  const extractorStarted = await startExtractor();
  extractor = extractorStarted.process;
  extractorBaseUrl = extractorStarted.baseUrl;
  worker = await startWorker(simulatorBaseUrl, extractorBaseUrl);
});

test.afterAll(async () => {
  await worker?.stop();
  await extractor?.stop();
  await simulator?.stop();
  await fake?.close();
  await seedPool?.end();
  await superuser?.end();
});

test.beforeEach(({ page }) => {
  page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') {
      providerRequests.push(url.href);
      await route.abort();
      return;
    }
    await route.continue();
  });
});

test('G01/G03: a fresh administrator activates the reviewed configuration through the UI without inference', async ({
  page,
}) => {
  await signIn(page, 'f89.admin');
  await page.goto('/admin/models');
  const main = page.getByRole('main');
  await expect(main.getByTestId('admin-models')).toBeVisible();
  await expect(main.getByTestId('admin-validation-none')).toBeVisible();

  await main.getByTestId('admin-model-revision').fill(LIVE_REVISION);
  await main.getByTestId('admin-chat-model').selectOption('anthropic/claude-haiku-5.5');
  await main.getByTestId('admin-verify-model').selectOption('anthropic/claude-sonnet-5.5');
  await main.getByTestId('admin-embed-model').selectOption('openai/text-embedding-3-small');
  await main.getByTestId('admin-model-submit').click();
  await expect(main.getByTestId('admin-models-notice')).toContainText('candidate');

  await expect
    .poll(
      async () => {
        await page.reload();
        return (await main.getByTestId(`admin-model-row-${LIVE_REVISION}`).textContent()) ?? '';
      },
      { timeout: 120_000, intervals: [1000] },
    )
    .toContain('ready');
  await expect(main.getByTestId('admin-attempts')).toContainText('ready');
  await expect(main.getByTestId('admin-worker-signal')).toContainText('yes');

  await main.getByTestId('admin-model-zdr').check();
  await main.getByTestId('admin-model-attest-' + LIVE_REVISION).click();
  await expect(main.getByTestId('admin-models-notice')).toContainText('attest');
  await main.getByTestId('admin-model-activate-' + LIVE_REVISION).click();
  await expect(main.getByTestId(`admin-model-row-${LIVE_REVISION}`)).toContainText('active');
  await expect(main.getByTestId('capability-live-ready')).toBeVisible();

  expect(fake.chatRequests).toHaveLength(0);
  expect(fake.embeddingRequests).toHaveLength(0);
  expect(fake.requests.every((request) => request.method === 'GET')).toBe(true);
  expect(await page.content()).not.toContain(secretCanary);
  expect(await page.content()).not.toContain('OPENROUTER_API_KEY');
  expect(providerRequests).toEqual([]);
});

test('G04/G02: live controls require preview and consent and replay stays network-free while live is active', async ({
  page,
}) => {
  await signIn(page, 'f89.operator');
  await page.goto('/demo');
  await expect(page.getByTestId('demo-launcher')).toBeVisible();
  const card = page.getByTestId('demo-scenario-a-supplier-delay');
  await expect(card).toBeVisible();
  await card.getByTestId('execution-mode-live').check();
  await expect(card.getByTestId('execution-consent')).toBeVisible();
  await expect(card.getByTestId('demo-launch-a-supplier-delay')).toBeDisabled();
  await card.getByTestId('execution-max').fill('150000');
  await card.getByTestId('execution-preview-submit').click();
  await expect(card.getByTestId('execution-preview')).toBeVisible();
  await expect(card.getByTestId('execution-config-revision')).toContainText(LIVE_REVISION);
  await expect(card.getByTestId('execution-admitted-maximum')).toContainText('150000');
  await expect(card.getByTestId('execution-readiness')).toContainText('Ready');

  await card.getByTestId('execution-max').fill('90000');
  await expect(card.getByTestId('execution-preview')).toHaveCount(0);
  await expect(card.getByTestId('execution-consent')).not.toBeChecked();
  await expect(card.getByTestId('demo-launch-a-supplier-delay')).toBeDisabled();

  await card.getByTestId('execution-mode-replay').check();
  await card.getByTestId('demo-launch-a-supplier-delay').click();
  await expect(page.getByTestId('demo-notice')).toContainText('Launch recorded');
  const admission = await superuser.query<{ mode: string }>(
    `SELECT admission.mode
     FROM nexus.operation_admissions AS admission
     JOIN nexus.event_outbox AS outbox
       ON outbox.payload->>'admissionId' = admission.id::text
     WHERE outbox.sandbox_id = $1 AND outbox.event_type = 'nexus.case.created.v1'
     ORDER BY outbox.created_at DESC LIMIT 1`,
    [sandboxId],
  );
  expect(admission.rows[0]?.mode).toBe('replay');
  expect(fake.chatRequests).toHaveLength(0);
  expect(fake.embeddingRequests).toHaveLength(0);
});

test('G05/G08/G12/G13: scenario A live uses the controlled HTTP provider, ordinary approval and persistent effects', async ({
  page,
}) => {
  test.setTimeout(600_000);
  const sentinel = `SENTINEL-A${randomUUID().slice(0, 8).toUpperCase().replace(/-/g, '')}`;
  const notice =
    'Supplier delay notice.\n' +
    `Unique source ${sentinel}.\n` +
    'Supplier: Baltic Components OU\n' +
    'Purchase order: PO-2026-1001\n' +
    'Line: 1\n' +
    'Original promised arrival: 2026-11-06\n' +
    'Revised promised arrival: 2026-11-20\n' +
    'Original quantity: 120\n' +
    'Revised quantity: 100\n' +
    'The remaining units are delayed by two calendar weeks.\n';
  const purchaseOrdersBefore = await scalar(
    'SELECT count(*) FROM enterprise.purchase_orders WHERE sandbox_id = $1',
    [sandboxId],
  );

  await signIn(page, 'f89.operator');
  await uploadText(page, `f89-supply-${sentinel}.txt`, notice);
  await openDocument(page, `f89-supply-${sentinel}.txt`);
  const caseId = await launchCaseFromDocument(page, 'supply', '200000');
  await waitForRun(caseId, 'waiting_approval');

  const sentinelRequests = fake.chatRequests.filter((request) =>
    request.sentinels.includes(sentinel),
  );
  expect(sentinelRequests.length).toBeGreaterThan(0);
  const schemas = new Set(fake.chatRequests.map((request) => request.schemaName));
  expect(schemas.has('document.classification.v1')).toBe(true);
  expect(schemas.has('document.extraction.v1')).toBe(true);
  expect(schemas.has('analysis.recommendation.v1')).toBe(true);
  expect(providerRequests).toEqual([]);

  const runCalls = await superuser.query<{
    mode: string;
    config_revision: string;
    settled_microusd: string;
    provider_request_id: string | null;
  }>(
    `SELECT call.mode, call.config_revision, call.settled_microusd::text, call.provider_request_id
     FROM nexus.model_calls AS call
     JOIN nexus.workflow_runs AS run ON run.id = call.workflow_run_id
     WHERE run.case_id = $1
     ORDER BY call.created_at`,
    [caseId],
  );
  expect(runCalls.rows.length).toBeGreaterThanOrEqual(3);
  expect(runCalls.rows.every((call) => call.mode === 'live')).toBe(true);
  expect(runCalls.rows.every((call) => call.config_revision === LIVE_REVISION)).toBe(true);
  expect(runCalls.rows.some((call) => call.provider_request_id !== null)).toBe(true);
  expect(Number(runCalls.rows.reduce((total, call) => total + Number(call.settled_microusd), 0))).toBeGreaterThan(0);

  await page.goto(`/cases/${caseId}`);
  await expect(page.getByTestId('case-workbench')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);

  await approveAs(page, 'f89.ops', caseId, 'Operations approves the exact reviewed replacement plan.');
  await sleep(750);
  if ((await runStatusForCase(caseId)) === 'waiting_approval') {
    await approveAs(page, 'f89.finance', caseId, 'Finance approves the aggregate additional commitment.');
  }
  await waitForRun(caseId, 'completed');
  liveCaseId = caseId;

  const executions = await scalar(
    `SELECT count(*) FROM nexus.action_executions
     WHERE sandbox_id = $1 AND case_id = $2 AND state = 'succeeded'`,
    [sandboxId, caseId],
  );
  expect(executions).toBeGreaterThanOrEqual(1);
  const purchaseOrdersAfter = await scalar(
    'SELECT count(*) FROM enterprise.purchase_orders WHERE sandbox_id = $1',
    [sandboxId],
  );
  expect(purchaseOrdersAfter).toBeGreaterThan(purchaseOrdersBefore);
  expect(providerRequests).toEqual([]);

  const duplicate = await page.evaluate(async (id) => {    const csrfResponse = await fetch('/api/v1/auth/csrf', {
      cache: 'no-store',
      credentials: 'same-origin',
    });
    const csrf = (await csrfResponse.json()) as { csrfToken?: string };
    const response = await fetch(`/api/v1/cases/${id}/decisions`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': csrf.csrfToken ?? '',
        'idempotency-key': crypto.randomUUID(),
      },
      body: JSON.stringify({ decision: 'approve', reason: 'duplicate approval probe' }),
    });
    return response.status;
  }, caseId);
  expect(duplicate).toBeGreaterThanOrEqual(400);
  expect(
    await scalar(
      `SELECT count(*) FROM nexus.action_executions
       WHERE sandbox_id = $1 AND case_id = $2 AND state = 'succeeded'`,
      [sandboxId, caseId],
    ),
  ).toBe(executions);

  await worker?.stop();
  worker = await startWorker(simulatorBaseUrl, extractorBaseUrl);
  await page.goto(`/cases/${caseId}`, { waitUntil: 'networkidle' });
  await expect(page.getByTestId('case-workbench')).toBeVisible();
  await expect(page.getByTestId('run-execution-identity')).toContainText('live');
  await expect(page.getByTestId('run-execution-identity')).toContainText(LIVE_REVISION);
  await expect(page.getByTestId('run-model-usage')).toContainText('live');
});

test('G06: scenario B live posts a verified goods receipt for a novel delivery note through finance approval', async ({
  page,
}) => {
  test.setTimeout(600_000);
  const sentinel = `SENTINEL-B${randomUUID().slice(0, 8).toUpperCase().replace(/-/g, '')}`;
  const deliveryNote =
    'Delivery note\n' +
    `Unique source ${sentinel}.\n` +
    'Supplier: Rhine Technical Supply GmbH\n' +
    'Purchase order: PO-2026-1002\n' +
    'Delivery note number: DLV-2026-2007\n' +
    'Delivery date: 2026-11-01\n' +
    'Quantity: 80\n';
  await signIn(page, 'f89.operator');
  await uploadText(page, `f89-delivery-${sentinel}.txt`, deliveryNote);
  await openDocument(page, `f89-delivery-${sentinel}.txt`);
  const caseId = await launchCaseFromDocument(page, 'reconciliation', '150000');
  await waitForRun(caseId, 'waiting_approval');
  expect(fake.chatRequests.some((request) => request.sentinels.includes(sentinel))).toBe(true);

  await approveAs(page, 'f89.finance', caseId, 'Finance approves the verified goods receipt.');
  await waitForRun(caseId, 'completed');
  expect(await scalar(
    `SELECT count(*) FROM enterprise.deliveries
     WHERE sandbox_id = $1 AND reference = 'DLV-2026-2007' AND status = 'registered'`,
    [sandboxId],
  )).toBe(1);
  expect(await scalar(
    `SELECT count(*) FROM enterprise.purchase_order_lines AS line
     JOIN enterprise.purchase_orders AS purchase_order
       ON purchase_order.id = line.purchase_order_id
     WHERE purchase_order.sandbox_id = $1
       AND purchase_order.reference = 'PO-2026-1002'
       AND line.received_quantity = 80`,
    [sandboxId],
  )).toBe(1);
  expect(await scalar(
    `SELECT count(*) FROM nexus.action_executions
     WHERE sandbox_id = $1 AND case_id = $2 AND state = 'succeeded'`,
    [sandboxId, caseId],
  )).toBeGreaterThanOrEqual(1);
  expect(providerRequests).toEqual([]);
});

test('G11: a live assistant request receives the unique sentinel through the controlled provider', async ({
  page,
}) => {
  test.setTimeout(300_000);
  const sentinel = `SENTINEL-D${randomUUID().slice(0, 8).toUpperCase().replace(/-/g, '')}`;
  await signIn(page, 'f89.operator');
  await page.goto(`/cases/${liveCaseId}`, { waitUntil: 'networkidle' });
  await expect(page.getByTestId('case-workbench')).toBeVisible();
  await page.getByTestId('assistant-toggle').click();
  await page.getByTestId('assistant-question').fill(
    `${sentinel} Summarize the verified case evidence and the current proposal state.`,
  );
  await page.getByTestId('execution-mode-live').check();
  await expect(page.getByTestId('execution-consent')).toBeVisible();
  await expect(page.getByTestId('assistant-ask')).toBeDisabled();
  await page.getByTestId('execution-consent').check();
  await page.getByTestId('assistant-ask').click();
  await expect(page.getByTestId('assistant-final')).toContainText(sentinel, {
    timeout: 120_000,
  });
  expect(
    fake.chatRequests.some(
      (request) =>
        request.schemaName === 'assistant.reply.v1' &&
        request.sentinels.includes(sentinel),
    ),
  ).toBe(true);
  expect(providerRequests).toEqual([]);
});

test('G09: a standalone document extraction runs live through the controlled provider with source-derived fields', async ({
  page,
}) => {
  test.setTimeout(300_000);
  const sentinel = `SENTINEL-E${randomUUID().slice(0, 8).toUpperCase().replace(/-/g, '')}`;
  const document =
    'Supplier delay notice\n' +
    `Unique source ${sentinel}.\n` +
    'Supplier: Baltic Components OU\n' +
    'Purchase order: PO-2026-1001\n' +
    'Revised promised arrival: 2026-11-20\n' +
    'Revised quantity: 100\n';
  await signIn(page, 'f89.operator');
  await uploadText(page, `f89-standalone-${sentinel}.txt`, document);
  await openDocument(page, `f89-standalone-${sentinel}.txt`);
  const documentId = new URL(page.url()).pathname.match(/\/documents\/([0-9a-f-]{36})/)?.[1];
  expect(documentId).toBeDefined();
  await waitFor(async () => {
    const result = await superuser.query<{ status: string }>(
      'SELECT status FROM nexus.documents WHERE sandbox_id = $1 AND id = $2',
      [sandboxId, documentId],
    );
    const status = result.rows[0]?.status;
    return status === 'ready' || status === 'needs_review' ? status : null;
  }, 'document parsing');
  await page.reload();
  const panel = page.getByTestId('structured-extraction-panel');
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('structured-parser-status')).toContainText(
    'Parsed and ready',
    { timeout: 120_000 },
  );
  await panel.getByTestId('execution-mode-live').check();
  await panel.getByTestId('execution-max').fill('40000');
  await panel.getByTestId('execution-preview-submit').click();
  await expect(panel.getByTestId('execution-preview')).toBeVisible();
  await expect(panel.getByTestId('execution-config-revision')).toContainText(LIVE_REVISION);
  await expect(panel.getByTestId('execution-readiness')).toContainText('Ready');
  await panel.getByTestId('execution-consent').check();
  await panel.getByTestId('structured-extraction-start').click();
  await expect(panel.getByTestId('structured-extraction-notice')).toContainText(
    'queued under the admitted live',
  );

  const job = await waitFor(async () => {
    const result = await superuser.query<{ state: string; mode: string }>(
      `SELECT state, mode FROM nexus.structured_extraction_jobs
       WHERE sandbox_id = $1 AND document_id = $2
       ORDER BY created_at DESC LIMIT 1`,
      [sandboxId, documentId],
    );
    const row = result.rows[0];
    if (row === undefined) {
      return null;
    }
    if (row.state === 'failed') {
      throw new Error(`Standalone extraction failed: ${JSON.stringify(row)}`);
    }
    return row.state === 'succeeded' ? row : null;
  }, 'standalone extraction completion');
  expect(job.mode).toBe('live');
  expect(
    fake.chatRequests.some(
      (request) =>
        request.schemaName === 'document.extraction.v1' &&
        request.sentinels.includes(sentinel),
    ),
  ).toBe(true);
  const revisions = await superuser.query<{ field: string; value: string | null }>(
    `SELECT field, value FROM nexus.document_extraction_fields
     WHERE sandbox_id = $1 AND revision_id = (
       SELECT id FROM nexus.document_extraction_revisions
       WHERE sandbox_id = $1 AND document_id = $2
       ORDER BY revision_number DESC LIMIT 1
     )`,
    [sandboxId, documentId],
  );
  const fields = revisions.rows;
  expect(fields.find((field) => field.field === 'supplier_name')?.value).toBe(
    'Baltic Components OU',
  );
  expect(fields.find((field) => field.field === 'purchase_order_number')?.value).toBe(
    'PO-2026-1001',
  );
  expect(providerRequests).toEqual([]);
});

test('G11: a live dashboard briefing completes through the controlled provider and stays persisted', async ({
  page,
}) => {
  test.setTimeout(300_000);
  await signIn(page, 'f89.operator');
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('dashboard-view')).toBeVisible();
  await page.getByTestId('execution-mode-live').check();
  await page.getByTestId('execution-consent').check();
  await page.getByTestId('briefing-generate').click();

  const briefing = await waitFor(async () => {
    const result = await superuser.query<{ id: string; status: string; mode: string }>(
      `SELECT id, status, mode FROM nexus.dashboard_briefings
       WHERE sandbox_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [sandboxId],
    );
    const row = result.rows[0];
    if (row === undefined) {
      return null;
    }
    if (row.status === 'failed') {
      throw new Error(`Live briefing failed: ${JSON.stringify(row)}`);
    }
    return row.status === 'completed' && row.mode === 'live' ? row : null;
  }, 'live dashboard briefing');
  expect(
    fake.chatRequests.some(
      (request) => request.schemaName === 'dashboard.briefing.v1',
    ),
  ).toBe(true);
  await expect(page.getByTestId('briefing-status')).toContainText('completed', {
    timeout: 60_000,
  });
  await expect(page.getByTestId('briefing-mode')).toContainText('Live');
  await page.reload();
  await expect(page.getByTestId('dashboard-view')).toBeVisible();
  const stored = await superuser.query<{ status: string; cost_basis: string }>(
    'SELECT status, cost_basis FROM nexus.dashboard_briefings WHERE id = $1',
    [briefing.id],
  );
  expect(stored.rows[0]?.status).toBe('completed');
  expect(stored.rows[0]?.cost_basis).not.toBe('replay');
  expect(providerRequests).toEqual([]);
});

test('G10: an admitted indexing batch and hybrid query reach the controlled embedding boundary', async ({
  page,
}) => {
  test.setTimeout(300_000);
  await signIn(page, 'f89.admin');
  await page.goto('/knowledge');
  const center = page.getByTestId('knowledge-center').first();
  await expect(center).toBeVisible();
  await center.getByTestId('knowledge-ingest-path').selectOption(
    'fixtures/knowledge/support-guide.md',
  );
  await center.getByTestId('knowledge-ingest-submit').click();
  await expect(page.getByTestId('knowledge-document').first()).toBeVisible();
  await page.getByTestId('knowledge-publish-submit').first().click();
  await expect(page.getByTestId('knowledge-action-notice').first()).toContainText(
    'Published version',
  );

  const embedRequestsBefore = fake.embeddingRequests.length;
  await page.goto('/knowledge');
  const panel = page.getByTestId('knowledge-index-batch-panel').first();
  await expect(panel).toBeVisible();
  await panel.getByTestId('execution-mode-live').check();
  await panel.getByTestId('execution-max').fill('500000');
  await panel.getByTestId('execution-preview-submit').click();
  await expect(panel.getByTestId('execution-preview')).toBeVisible();
  await expect(panel.getByTestId('execution-config-revision')).toContainText(LIVE_REVISION);
  await expect(panel.getByTestId('execution-readiness')).toContainText('Ready');
  await panel.getByTestId('execution-consent').check();
  await panel.getByTestId('knowledge-index-batch-start').click();
  await expect(panel.getByTestId('knowledge-index-batch-notice')).toContainText(
    'queued in live mode',
  );

  const batch = await waitFor(async () => {
    const result = await superuser.query<{
      state: string;
      mode: string;
      embedded_chunks: number;
      activated: boolean;
    }>(
      `SELECT state, mode, embedded_chunks, activated
       FROM nexus.knowledge_index_batches
       WHERE sandbox_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [sandboxId],
    );
    const row = result.rows[0];
    if (row === undefined) {
      return null;
    }
    if (row.state === 'failed') {
      throw new Error(`Index batch failed: ${JSON.stringify(row)}`);
    }
    return row.state === 'succeeded' ? row : null;
  }, 'knowledge index batch');
  expect(batch.mode).toBe('live');
  expect(batch.embedded_chunks).toBeGreaterThan(0);
  expect(fake.embeddingRequests.length).toBeGreaterThan(embedRequestsBefore);

  const hybrid = page.getByTestId('knowledge-hybrid-query').first();
  await expect(hybrid).toBeVisible();
  await hybrid.getByTestId('knowledge-hybrid-query-input').fill('support');
  await hybrid.getByTestId('execution-mode-live').check();
  await hybrid.getByTestId('execution-max').fill('50000');
  await hybrid.getByTestId('execution-preview-submit').click();
  await expect(hybrid.getByTestId('execution-preview')).toBeVisible();
  await expect(hybrid.getByTestId('execution-readiness')).toContainText('Ready');
  await hybrid.getByTestId('execution-consent').check();
  await hybrid.getByTestId('knowledge-hybrid-query-start').click();
  await expect(hybrid.getByTestId('knowledge-hybrid-notice')).toContainText(
    'queued in live mode',
  );

  const query = await waitFor(async () => {
    const result = await superuser.query<{
      state: string;
      mode: string;
      result: { searchMode?: string; citations?: unknown[] } | null;
    }>(
      `SELECT state, mode, result FROM nexus.knowledge_query_jobs
       WHERE sandbox_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [sandboxId],
    );
    const row = result.rows[0];
    if (row === undefined) {
      return null;
    }
    if (row.state === 'failed') {
      throw new Error(`Hybrid query failed: ${JSON.stringify(row)}`);
    }
    return row.state === 'succeeded' ? row : null;
  }, 'knowledge hybrid query');
  expect(query.mode).toBe('live');
  expect(fake.embeddingRequests.length).toBeGreaterThan(embedRequestsBefore + 1);
  expect(providerRequests).toEqual([]);
});

test('G07: scenario C live answers a novel customer message with review and a persistent communication', async ({
  page,
}) => {
  test.setTimeout(600_000);
  const sentinel = `SENTINEL-C${randomUUID().slice(0, 8).toUpperCase().replace(/-/g, '')}`;
  const message =
    `Unique customer message ${sentinel}. Please confirm the delivery status of order SO-2026-2008. ` +
    'We need the current committed arrival date.';
  await signIn(page, 'f89.operator');
  await page.goto('/demo');
  const panel = page.getByTestId('customer-custom-intake');
  await expect(panel).toBeVisible();
  await panel.getByTestId('customer-custom-title').fill('Novel live customer request');
  await panel.getByTestId('customer-custom-message').fill(message);
  await panel.getByTestId('execution-mode-live').check();
  await panel.getByTestId('execution-max').fill('90000');
  await panel.getByTestId('execution-preview-submit').click();
  await expect(panel.getByTestId('execution-preview')).toBeVisible();
  await panel.getByTestId('execution-consent').check();
  await panel.getByTestId('customer-custom-launch').click();
  await expect(page).toHaveURL(/\/cases\/[0-9a-f-]{36}/);
  const caseId = caseIdFromUrl(page);

  await waitForRun(caseId, 'waiting_input');
  await page.goto(`/cases/${caseId}?customerTemplate=custom`);
  await expect(page.getByTestId('case-workbench')).toBeVisible();
  await page.getByRole('tab', { name: 'Actions' }).click();
  const intake = page.getByTestId('customer-intake');
  await expect(intake).toBeVisible();
  await intake.getByTestId('customer-intent').selectOption('delivery_status');
  await intake.getByTestId('customer-reference').fill('CUS-HARBORVIEW');
  await intake.getByTestId('customer-order').fill('SO-2026-2008');
  await intake.getByTestId('customer-message').fill(message);
  await intake.getByTestId('customer-reason').fill(
    'The operator transcribed the exact synthetic request and identity references.',
  );
  await intake.getByTestId('customer-intake-submit').click();
  await expect(page.getByTestId('action-notice')).toBeVisible();
  await waitForRun(caseId, 'waiting_approval');
  expect(
    fake.chatRequests.some(
      (request) => request.schemaName === 'customer.response_draft.v1',
    ),
  ).toBe(true);
  const storedSource = await superuser.query<{ source_content: string }>(
    'SELECT source_content FROM nexus.cases WHERE id = $1',
    [caseId],
  );
  expect(storedSource.rows[0]?.source_content).toContain(sentinel);

  await approveAs(page, 'f89.ops', caseId, 'Operations approves the verified customer response.');
  await waitForRun(caseId, 'completed');
  expect(await scalar(
    `SELECT count(*) FROM enterprise.communications
     WHERE sandbox_id = $1 AND recipient_customer_id = '30000000-0000-4000-8000-000000000008'`,
    [sandboxId],
  )).toBeGreaterThan(0);
  expect(await scalar(
    `SELECT count(*) FROM nexus.action_executions
     WHERE sandbox_id = $1 AND case_id = $2 AND state = 'succeeded'`,
    [sandboxId, caseId],
  )).toBe(1);
  expect(providerRequests).toEqual([]);
});
