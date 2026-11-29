import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import type { Client } from 'pg';
import { RoleSchema, type ActionPlanItem, type Role } from '@nexus/contracts';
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
const invoiceId = '62000000-0000-4000-8000-000000000002';
const testPassword = 'f35-e2e-password-only';
const webPort = requiredEnv('NEXUS_E2E_PORT');
const webOrigin = `http://127.0.0.1:${webPort}`;
const blobRoot = path.resolve('.data/e2e-blobs');
const invoiceFixture = path.join(
  root,
  'fixtures/documents/intake/invoice-3002-missing-number.txt',
);
const simulatorEntry = path.join(root, 'apps/enterprise-sim/dist/main.js');
const extractorEntry = path.join(root, 'apps/document-extractor/dist/main.js');
const workerEntry = path.join(root, 'apps/worker/dist/main.js');

const USERS = [
  { username: 'f35.operator', displayName: 'F35 Operator', roles: ['operator', 'viewer'] },
  {
    username: 'f35.finance',
    displayName: 'F35 Finance Approver',
    roles: ['approver_finance', 'viewer'],
  },
  { username: 'f35.viewer', displayName: 'F35 Viewer', roles: ['viewer'] },
] as const;

interface ProposalRevision {
  readonly proposalId: string;
  readonly revisionId: string;
  readonly requiredRoles: readonly string[];
  readonly items: readonly ActionPlanItem[];
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:e2e F35`);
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
    application_name: 'f35-document-center',
    connectionTimeoutMillis: 5000,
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

async function startWorker(
  simulatorBaseUrl: string,
  extractorBaseUrl: string,
): Promise<SpawnedProcess> {
  const started = await spawnReady(
    'worker',
    workerEntry,
    workerEnv(simulatorBaseUrl, extractorBaseUrl),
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
  await page.getByRole('button', { name: 'Sign out' }).last().click();
  await expect(page).toHaveURL(`${webOrigin}/login`);
  await signIn(page, username);
}

let superuser: Client;
let seedPool: ReturnType<typeof createNexusPool> | null = null;
let simulator: SpawnedProcess | null = null;
let extractor: SpawnedProcess | null = null;
let worker: SpawnedProcess | null = null;
let caseId = '';
let documentId = '';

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
      actorId: 'f35-test',
      requestId: randomUUID(),
      correlationId: randomUUID(),
    });
    const publish = new KnowledgePublishService(knowledgeStore, policySource);
    await publish.publish({
      sandboxId,
      documentId: ingested.document.id,
      actorId: 'f35-test',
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

async function runStatusForCase(id: string): Promise<string | null> {
  const result = await superuser.query<{ status: string }>(
    `SELECT status FROM nexus.workflow_runs
     WHERE sandbox_id = $1 AND case_id = $2
     ORDER BY created_at DESC, id DESC LIMIT 1`,
    [sandboxId, id],
  );
  return result.rows[0]?.status ?? null;
}

async function latestRevision(id: string): Promise<ProposalRevision | null> {
  const result = await superuser.query<{
    proposal_id: string;
    revision_id: string;
    required_roles: string[];
    items: ActionPlanItem[];
  }>(
    `SELECT proposal.id AS proposal_id,
            revision.id AS revision_id,
            revision.required_roles,
            revision.items
     FROM nexus.action_proposals AS proposal
     JOIN nexus.action_revisions AS revision
       ON revision.sandbox_id = proposal.sandbox_id
      AND revision.id = proposal.current_revision_id
     WHERE proposal.sandbox_id = $1 AND proposal.case_id = $2
     ORDER BY proposal.created_at DESC, proposal.id DESC
     LIMIT 1`,
    [sandboxId, id],
  );
  const row = result.rows[0];
  if (!row) {
    return null;
  }
  return {
    proposalId: row.proposal_id,
    revisionId: row.revision_id,
    requiredRoles: row.required_roles,
    items: row.items,
  };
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
  throw new Error(`Timed out waiting for ${label}`);
}

async function selectQueueCase(page: Page, id: string): Promise<void> {
  const table = page.getByTestId('approval-table').last();
  const row = table.locator('tbody tr').filter({ hasText: id });
  await expect(row).toHaveCount(1);
  await row.getByTestId('approval-select').click();
  await expect(page.getByTestId('proposal-review').last()).toBeVisible();
}

async function approveInUi(page: Page, reason: string): Promise<void> {
  await page.getByTestId('decision-reason').last().fill(reason);
  await page.getByTestId('decision-confirm').last().check();
  await page.getByTestId('decision-submit').last().click();
}

async function uploadViaUi(page: Page, filePath: string): Promise<void> {
  await page.goto('/documents');
  await expect(page.getByTestId('document-center').last()).toBeVisible();
  await page.getByTestId('document-upload-input').last().setInputFiles(filePath);
  await page.getByTestId('document-upload-submit').last().click();
  await expect(page.getByTestId('document-upload-notice').last()).toBeVisible();
}

async function uploadBufferViaUi(
  page: Page,
  buffer: Buffer,
  filename: string,
): Promise<void> {
  await page.goto('/documents');
  await expect(page.getByTestId('document-center').last()).toBeVisible();
  await page.getByTestId('document-upload-input').last().setInputFiles({
    name: filename,
    mimeType: 'text/plain',
    buffer,
  });
  await page.getByTestId('document-upload-submit').last().click();
  await expect(page.getByTestId('document-upload-notice').last()).toBeVisible();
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
     VALUES ($1, 'F35 sandbox', 'active', '2026-11-02T09:00:00Z', 1,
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
  const extractorStarted = await startExtractor();
  extractor = extractorStarted.process;
  worker = await startWorker(simulatorStarted.baseUrl, extractorStarted.baseUrl);
});

test.afterAll(async () => {
  await worker?.stop();
  await extractor?.stop();
  await simulator?.stop();
  await seedPool?.end();
  await superuser?.end();
});

test('completes B through the document center, correction, reanalysis and finance approval', async ({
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

  await signIn(page, 'f35.operator');
  await page.goto('/demo');
  await expect(page.getByTestId('demo-launcher')).toBeVisible();
  await page.getByTestId('demo-launch-b-invoice-reconciliation').click();
  await expect(page.getByTestId('demo-notice')).toContainText('Launch recorded');

  const launched = await waitFor(async () => {
    const result = await superuser.query<{ case_id: string; document_id: string }>(
      `SELECT case_id, document_id FROM nexus.demo_launches
       WHERE sandbox_id = $1 AND scenario_id = 'b-invoice-reconciliation'
       ORDER BY created_at DESC LIMIT 1`,
      [sandboxId],
    );
    return result.rows[0] ?? null;
  }, 'B demo launch');
  caseId = launched.case_id;

  const attached = await superuser.query<{ id: string }>(
    `SELECT id FROM nexus.documents WHERE sandbox_id = $1 AND case_id = $2`,
    [sandboxId, caseId],
  );
  expect(attached.rows).toHaveLength(1);
  documentId = attached.rows[0]!.id;

  await waitFor(async () => {
    const status = await runStatusForCase(caseId);
    if (status === 'failed') {
      const diagnostics = await superuser.query(
        `SELECT run.wait_reason, run.last_error,
                (SELECT json_agg(json_build_object('step', step.step_key, 'status', step.status,
                                                   'error', step.error_class))
                 FROM nexus.workflow_steps AS step WHERE step.run_id = run.id) AS steps
         FROM nexus.workflow_runs AS run
         WHERE run.sandbox_id = $1 AND run.case_id = $2
         ORDER BY run.created_at DESC LIMIT 1`,
        [sandboxId, caseId],
      );
      throw new Error(
        `B run failed before review: ${JSON.stringify(diagnostics.rows)}; worker=${worker?.output() ?? 'none'}`,
      );
    }
    return status === 'waiting_input' ? status : null;
  }, 'reconciliation review wait');

  const revisionOne = await superuser.query<{ revision_number: number; review_required: boolean }>(
    `SELECT revision_number, review_required
     FROM nexus.document_extraction_revisions
     WHERE sandbox_id = $1 AND document_id = $2
     ORDER BY revision_number DESC LIMIT 1`,
    [sandboxId, documentId],
  );
  expect(revisionOne.rows[0]?.revision_number).toBe(1);
  expect(revisionOne.rows[0]?.review_required).toBe(true);
  expect(await scalar(
    `SELECT count(*) FROM nexus.document_extraction_fields
     WHERE sandbox_id = $1 AND field = 'invoice_number' AND value IS NULL`,
    [sandboxId],
  )).toBeGreaterThanOrEqual(1);

  await page.goto(`/documents/${documentId}`);
  await expect(page.getByTestId('document-detail')).toBeVisible();
  await expect(page.getByTestId('extracted-fields')).toBeVisible();
  await expect(page.getByTestId('field-invoice_number')).toContainText('not extracted');
  await expect(page.getByTestId('extraction-review')).toContainText('Review required');

  await page.getByTestId('field-source-supplier_name').click();
  await expect(page.getByTestId('source-highlight')).toHaveText('Nordic Peripherals AB');
  await expect(page.getByTestId('source-location')).toContainText('page 1');

  await page.getByTestId('field-source-supplier_name').click();
  await page.getByTestId('correction-invoice_number').fill('INV-2026-3002');
  await page.getByTestId('correction-reason').fill(
    'Verified the invoice number from the supplier remittance note before reconciliation.',
  );
  await page.getByTestId('correction-submit').click();
  await expect(page.getByTestId('correction-notice')).toBeVisible();
  await expect(page.getByTestId('extraction-revision')).toContainText('Revision 2');
  await expect(page.getByTestId('extraction-review')).toContainText('No review is required');
  await expect(page.getByTestId('field-invoice_number')).toContainText('INV-2026-3002');

  const stale = await page.evaluate(
    async (input) => {
      const csrf = await fetch('/api/v1/auth/csrf', {
        cache: 'no-store',
        credentials: 'same-origin',
      });
      const token = ((await csrf.json()) as { csrfToken?: string }).csrfToken ?? '';
      const response = await fetch(`/api/v1/documents/${input.documentId}/extraction`, {
        method: 'PATCH',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': token,
          'if-match': '1',
        },
        body: JSON.stringify({
          reason: 'Stale revision must not overwrite the corrected extraction.',
          fields: [{ field: 'invoice_number', value: 'INV-2026-9999', reason: 'stale test' }],
        }),
      });
      return { status: response.status, body: await response.json().catch(() => null) };
    },
    { documentId },
  );
  expect(stale.status).toBe(409);
  expect((stale.body as { code?: string } | null)?.code).toBe('STALE_STATE');

  await page.getByTestId('resume-submit').click();

  await waitFor(async () => {
    const status = await runStatusForCase(caseId);
    if (status === 'failed') {
      throw new Error(`B run failed after resume; worker=${worker?.output() ?? 'none'}`);
    }
    return status === 'waiting_approval' ? status : null;
  }, 'finance approval wait').catch(async (error: unknown) => {
    const diagnostics = await superuser.query(
      `SELECT run.status, run.wait_reason, run.last_error,
              (SELECT json_agg(json_build_object('step', step.step_key, 'status', step.status,
                                                 'error', step.error_class))
               FROM nexus.workflow_steps AS step WHERE step.run_id = run.id) AS steps,
              (SELECT json_agg(json_build_object('event', trace.event, 'data', trace.data))
               FROM (SELECT event, data FROM nexus.trace_events
                     WHERE run_id = run.id ORDER BY sequence DESC LIMIT 8) AS trace) AS trace
       FROM nexus.workflow_runs AS run
       WHERE run.sandbox_id = $1 AND run.case_id = $2
       ORDER BY run.created_at DESC LIMIT 1`,
      [sandboxId, caseId],
    );
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}; run=${JSON.stringify(diagnostics.rows)}; worker=${worker?.output() ?? 'none'}`,
    );
  });

  const revision = await waitFor(async () => latestRevision(caseId), 'B proposal revision');
  expect(revision.requiredRoles).toContain('approver_finance');
  expect(revision.items).toHaveLength(1);
  expect(revision.items[0]?.payload.kind).toBe('enterprise.mark_invoice_reconciled');

  const report = await superuser.query<{ outcome: string; discrepancies: string }>(
    `SELECT captured_facts->'report'->>'outcome' AS outcome,
            captured_facts->'report'->>'discrepancies' AS discrepancies
     FROM nexus.evidence
     WHERE sandbox_id = $1 AND case_id = $2 AND kind = 'reconciliation_report'
     ORDER BY captured_at DESC, id DESC LIMIT 1`,
    [sandboxId, caseId],
  );
  expect(report.rows[0]?.outcome).toBe('reconciled');

  await page.goto(`/cases/${caseId}`);
  await expect(page.getByTestId('case-workbench').last()).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Reconciliation' })).toBeVisible();
  await page.getByRole('tab', { name: 'Reconciliation' }).click();
  await expect(page.getByTestId('reconciliation-panel')).toBeVisible();
  await expect(page.getByTestId('reconciliation-invoice')).toContainText('INV-2026-3002');
  await expect(page.getByTestId('discrepancy-empty')).toBeVisible();

  await switchUser(page, 'f35.finance');
  await page.goto('/approvals');
  await expect(page.getByTestId('approval-center').last()).toBeVisible();
  await selectQueueCase(page, caseId);
  await approveInUi(page, 'Finance approves the deterministic exact-match reconciliation.');
  await expect(page.getByTestId('approval-notice').last()).toBeVisible();

  await waitFor(async () => {
    const status = await runStatusForCase(caseId);
    if (status === 'failed') {
      const diagnostics = await superuser.query(
        `SELECT run.status, run.last_error,
                (SELECT json_agg(json_build_object('step', step.step_key, 'status', step.status,
                                                   'error', step.error_class))
                 FROM nexus.workflow_steps AS step WHERE step.run_id = run.id) AS steps
         FROM nexus.workflow_runs AS run
         WHERE run.sandbox_id = $1 AND run.case_id = $2
         ORDER BY run.created_at DESC LIMIT 1`,
        [sandboxId, caseId],
      );
      throw new Error(
        `B run failed after finance approval; run=${JSON.stringify(diagnostics.rows)}; worker=${worker?.output() ?? 'none'}`,
      );
    }
    return status === 'completed' ? status : null;
  }, 'completed reconciliation');

  const invoice = await superuser.query<{ status: string; version: number }>(
    `SELECT status, version FROM enterprise.invoices WHERE sandbox_id = $1 AND id = $2`,
    ['00000000-0000-4000-8000-000000000001', invoiceId],
  );
  expect(invoice.rows[0]?.status).toBe('reconciled');
  const execution = await superuser.query<{ state: string }>(
    `SELECT state FROM nexus.action_executions
     WHERE sandbox_id = $1 AND case_id = $2`,
    [sandboxId, caseId],
  );
  expect(execution.rows.map((row) => row.state)).toEqual(['succeeded']);
  expect(await scalar(
    `SELECT count(*) FROM enterprise.command_receipts
     WHERE sandbox_id = $1 AND command_kind = 'enterprise.mark_invoice_reconciled'`,
    ['00000000-0000-4000-8000-000000000001'],
  )).toBe(1);

  await switchUser(page, 'f35.operator');
  await page.goto(`/cases/${caseId}`);
  await page.getByRole('tab', { name: 'History' }).click();
  await expect(page.getByTestId('case-history')).toContainText('completed');
  expect(externalRequests).toEqual([]);
});

test('handles duplicates, unauthorized correction, hostile content, mobile keyboard navigation and OCR labels', async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signIn(page, 'f35.operator');

  // Duplicate bytes are flagged and linked, never silently re-posted.
  await uploadViaUi(page, invoiceFixture);
  await expect(page.getByTestId('document-upload-notice')).toContainText('identical bytes');
  const duplicateCount = await scalar(
    `SELECT count(*) FROM nexus.document_versions
     WHERE sandbox_id = $1 AND filename = 'invoice-3002-missing-number.txt'`,
    [sandboxId],
  );
  expect(duplicateCount).toBe(2);

  // Hostile filename and content: display name is sanitized and the text is inert.
  const hostile = Buffer.from(
    '<script>window.__f35Xss = 1</script>\nHostile raw text fixture for the inert viewer.\n',
    'utf8',
  );
  await uploadBufferViaUi(page, hostile, 'evil <img src=x onerror=alert(1)>.txt');
  await page.goto('/documents');
  const hostileRow = page.getByTestId('document-table').locator('tbody tr').filter({
    hasText: 'evil',
  });
  await expect(hostileRow).toHaveCount(1);
  await expect(hostileRow).not.toContainText('../');
  const hostileId = await waitFor(async () => {
    const result = await superuser.query<{ id: string }>(
      `SELECT v.document_id AS id FROM nexus.document_versions AS v
       WHERE v.sandbox_id = $1 AND v.filename LIKE 'evil%'
       ORDER BY v.created_at DESC LIMIT 1`,
      [sandboxId],
    );
    return result.rows[0]?.id ?? null;
  }, 'hostile document');
  await waitFor(async () => {
    const result = await superuser.query<{ status: string }>(
      `SELECT status FROM nexus.documents WHERE sandbox_id = $1 AND id = $2`,
      [sandboxId, hostileId],
    );
    return result.rows[0]?.status === 'ready' ? 'ready' : null;
  }, 'hostile document extraction');
  await page.goto(`/documents/${hostileId}`);
  await expect(page.getByTestId('source-viewer')).toBeVisible();
  await expect(page.getByTestId('source-page-1')).toContainText('<script>');
  expect(await page.evaluate(() => (window as unknown as { __f35Xss?: number }).__f35Xss)).toBeUndefined();

  // A viewer cannot correct an extraction, and a stale revision cannot overwrite it.
  await switchUser(page, 'f35.viewer');
  const forbidden = await page.evaluate(
    async (input) => {
      const csrf = await fetch('/api/v1/auth/csrf', {
        cache: 'no-store',
        credentials: 'same-origin',
      });
      const token = ((await csrf.json()) as { csrfToken?: string }).csrfToken ?? '';
      const response = await fetch(`/api/v1/documents/${input.documentId}/extraction`, {
        method: 'PATCH',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': token,
          'if-match': '2',
        },
        body: JSON.stringify({
          reason: 'Viewer correction must be rejected.',
          fields: [{ field: 'invoice_number', value: 'INV-2026-0000', reason: 'unauthorized' }],
        }),
      });
      return response.status;
    },
    { documentId },
  );
  expect(forbidden).toBe(403);

  // The scan fixture is visible with honest OCR/replay wording but is not launchable here.
  await page.goto('/demo');
  await expect(page.getByTestId('demo-scenario-b-scan-invoice-reconciliation')).toBeVisible();
  await expect(page.getByTestId('demo-scenario-b-scan-invoice-reconciliation')).toContainText(
    'Tesseract',
  );
  await expect(
    page.getByTestId('demo-launch-b-scan-invoice-reconciliation'),
  ).toHaveCount(0);

  // Mobile width and keyboard-activatable source navigation on the corrected invoice.
  await page.setViewportSize({ width: 390, height: 844 });
  await switchUser(page, 'f35.operator');
  await page.goto(`/documents/${documentId}`);
  await expect(page.getByTestId('extracted-fields')).toBeVisible();
  const sourceButton = page.getByTestId('field-source-supplier_name');
  await sourceButton.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('source-highlight')).toHaveText('Nordic Peripherals AB');
  await expect(page.getByTestId('source-viewer')).toBeVisible();
});
