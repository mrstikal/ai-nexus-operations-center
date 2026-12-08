import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import type { Client } from 'pg';
import {
  RoleSchema,
  type ActionPlanItem,
  type Role,
} from '@nexus/contracts';
import { computePlanHash } from '@nexus/application/actions/revision-hash';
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
import {
  INITIAL_ENTERPRISE_SANDBOX,
  seedEnterpriseSupply,
} from '@nexus/enterprise-db/seed';

const { Client: PgClient } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const sandboxId = '00000000-0000-4000-8000-000000000001';
const sourcePurchaseOrderId = '50000000-0000-4000-8000-000000000001';
const testPassword = 'f24-e2e-password-only';
const webPort = requiredEnv('NEXUS_E2E_PORT');
const webOrigin = `http://127.0.0.1:${webPort}`;
const blobRoot = path.resolve('.data/e2e-blobs');
const simulatorEntry = path.join(root, 'apps/enterprise-sim/dist/main.js');
const extractorEntry = path.join(root, 'apps/document-extractor/dist/main.js');
const workerEntry = path.join(root, 'apps/worker/dist/main.js');

const USERS = [
  { username: 'f24.operator', displayName: 'F24 Operator', roles: ['operator', 'viewer'] },
  { username: 'f24.ops', displayName: 'F24 Ops Approver', roles: ['approver_ops', 'viewer'] },
  {
    username: 'f24.finance',
    displayName: 'F24 Finance Approver',
    roles: ['approver_finance', 'viewer'],
  },
  { username: 'f24.viewer', displayName: 'F24 Viewer', roles: ['viewer'] },
] as const;

interface ProposalRevision {
  readonly proposalId: string;
  readonly revisionId: string;
  readonly planHash: string;
  readonly aggregateImpactMinor: string | null;
  readonly requiredRoles: readonly string[];
  readonly policyRevision: string;
  readonly policyContentHash: string;
  readonly items: readonly ActionPlanItem[];
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:e2e F24`);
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
    application_name: 'f24-first-vertical',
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

async function startWorker(simulatorBaseUrl: string, extractorBaseUrl: string): Promise<SpawnedProcess> {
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
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(`${webOrigin}/login`);
  await signIn(page, username);
}

async function csrfToken(page: Page): Promise<string> {
  const response = await page.evaluate(async () => {
    const result = await fetch('/api/v1/auth/csrf', {
      cache: 'no-store',
      credentials: 'same-origin',
    });
    return (await result.json()) as { csrfToken?: string };
  });
  return response.csrfToken ?? '';
}

let superuser: Client;
let seedPool: ReturnType<typeof createNexusPool> | null = null;
let simulator: SpawnedProcess | null = null;
let extractor: SpawnedProcess | null = null;
let worker: SpawnedProcess | null = null;
let simulatorBaseUrl = '';
let extractorBaseUrl = '';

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
      actorId: 'f24-test',
      requestId: randomUUID(),
      correlationId: randomUUID(),
    });
    const publish = new KnowledgePublishService(knowledgeStore, policySource);
    await publish.publish({
      sandboxId,
      documentId: ingested.document.id,
      actorId: 'f24-test',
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

async function latestRevision(caseId: string): Promise<ProposalRevision | null> {
  const result = await superuser.query<{
    proposal_id: string;
    revision_id: string;
    plan_hash: string;
    aggregate_impact_minor: string | null;
    required_roles: string[];
    policy_revision: string;
    policy_content_hash: string;
    items: ActionPlanItem[];
  }>(
    `SELECT proposal.id AS proposal_id,
            revision.id AS revision_id,
            revision.plan_hash,
            revision.aggregate_impact_minor::text AS aggregate_impact_minor,
            revision.required_roles,
            revision.policy_revision,
            revision.policy_content_hash,
            revision.items
     FROM nexus.action_proposals AS proposal
     JOIN nexus.action_revisions AS revision
       ON revision.sandbox_id = proposal.sandbox_id
      AND revision.id = proposal.current_revision_id
     WHERE proposal.sandbox_id = $1 AND proposal.case_id = $2
     ORDER BY proposal.created_at DESC, proposal.id DESC
     LIMIT 1`,
    [sandboxId, caseId],
  );
  const row = result.rows[0];
  if (!row) {
    return null;
  }
  return {
    proposalId: row.proposal_id,
    revisionId: row.revision_id,
    planHash: row.plan_hash,
    aggregateImpactMinor: row.aggregate_impact_minor,
    requiredRoles: row.required_roles,
    policyRevision: row.policy_revision,
    policyContentHash: row.policy_content_hash,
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

async function selectQueueCase(page: Page, caseId: string): Promise<void> {
  const row = page.getByTestId('approval-table').locator('tbody tr').filter({ hasText: caseId });
  await expect(row).toHaveCount(1);
  await row.getByTestId('approval-select').click();
  await expect(page.getByTestId('proposal-review').last()).toBeVisible();
}

async function approveInUi(page: Page, reason: string): Promise<void> {
  await page.getByTestId('decision-reason').fill(reason);
  await page.getByTestId('decision-confirm').check();
  await page.getByTestId('decision-submit').click();
}

async function uploadDocument(
  page: Page,
  filePath: string,
  filename: string,
): Promise<{ status: number; documentId: string | null }> {
  const base64 = readFileSync(filePath).toString('base64');
  const token = await csrfToken(page);
  return page.evaluate(
    async (input) => {
      const binary = atob(input.base64);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
      }
      const form = new FormData();
      form.append('file', new Blob([bytes], { type: 'text/plain' }), input.filename);
      const response = await fetch('/api/v1/documents', {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: {
          'x-csrf-token': input.token,
          'idempotency-key': input.key,
        },
        body: form,
      });
      const body = (await response.json().catch(() => null)) as
        | { document?: { documentId?: string } }
        | null;
      return {
        status: response.status,
        documentId: body?.document?.documentId ?? null,
      };
    },
    { base64, filename, token, key: randomUUID() },
  );
}

async function createCaseFromDocument(
  page: Page,
  documentId: string,
  title: string,
): Promise<{ status: number; caseId: string | null }> {
  const token = await csrfToken(page);
  return page.evaluate(
    async (input) => {
      const response = await fetch('/api/v1/cases', {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': input.token,
          'idempotency-key': input.key,
        },
        body: JSON.stringify({
          title: input.title,
          summary: 'F24 ambiguous supplier identity escalation',
          source: { type: 'document', documentId: input.documentId },
        }),
      });
      const body = (await response.json().catch(() => null)) as
        | { case?: { id?: string }; eventId?: string }
        | null;
      return { status: response.status, caseId: body?.case?.id ?? null };
    },
    { documentId, title, token, key: randomUUID() },
  );
}

test.describe.configure({ mode: 'serial', timeout: 300_000 });

async function escalateUnknownPurchaseOrder(page: Page, title: string): Promise<string> {
  await signIn(page, 'f24.operator');
  const uploaded = await uploadDocument(
    page,
    path.join(root, 'fixtures/documents/intake/supplier-delay-unknown-po.txt'),
    'supplier-delay-unknown-po.txt',
  );
  expect(uploaded.status).toBe(201);
  expect(uploaded.documentId).not.toBeNull();
  const created = await createCaseFromDocument(page, uploaded.documentId!, title);
  expect(created.status).toBe(202);
  expect(created.caseId).not.toBeNull();
  const caseId = created.caseId!;

  await waitFor(async () => {
    const result = await superuser.query<{ status: string }>(
      `SELECT status FROM nexus.cases WHERE sandbox_id = $1 AND id = $2`,
      [sandboxId, caseId],
    );
    return result.rows[0]?.status === 'needs_input' ? 'needs_input' : null;
  }, 'needs_input escalation');
  expect(await runStatusForCase(caseId)).toBe('waiting_input');

  await page.goto(`/cases/${caseId}`);
  await expect(page.getByTestId('case-workbench').last()).toBeVisible();
  await page.getByRole('tab', { name: 'Actions' }).click();
  await expect(page.getByTestId('input-form')).toBeVisible();
  await expect(page.getByTestId('input-form')).toContainText('Purchase order number');

  expect(await scalar(
    `SELECT count(*) FROM nexus.action_proposals WHERE sandbox_id = $1 AND case_id = $2`,
    [sandboxId, caseId],
  )).toBe(0);
  expect(await scalar(
    `SELECT count(*) FROM nexus.action_executions WHERE sandbox_id = $1 AND case_id = $2`,
    [sandboxId, caseId],
  )).toBe(0);
  return caseId;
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
     VALUES ($1, 'F24 sandbox', 'active', '2026-11-02T09:00:00Z', 1,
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
  const extractorStarted = await startExtractor();
  extractor = extractorStarted.process;
  extractorBaseUrl = extractorStarted.baseUrl;
  worker = await startWorker(simulatorBaseUrl, extractorBaseUrl);
});

test.afterAll(async () => {
  await worker?.stop();
  await extractor?.stop();
  await simulator?.stop();
  await seedPool?.end();
  await superuser?.end();
});

test('completes the replay supply vertical in the browser with real effects and whole-plan approvals', async ({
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

  const startedAt = Date.now();
  const launchKeys: string[] = [];
  let launchBody: string | null = null;
  page.on('request', (request) => {
    if (
      request.method() === 'POST' &&
      /\/api\/v1\/demo\/scenarios\/[^/]+\/launch$/.test(new URL(request.url()).pathname)
    ) {
      const key = request.headers()['idempotency-key'];
      if (typeof key === 'string') {
        launchKeys.push(key);
        launchBody = request.postData();
      }
    }
  });

  await signIn(page, 'f24.operator');
  await page.goto('/demo');
  await expect(page.getByTestId('demo-launcher')).toBeVisible();
  await page.getByTestId('demo-launch-a-supplier-delay').click();
  await expect(page.getByTestId('demo-notice')).toContainText('Launch recorded');

  const launched = await waitFor(async () => {
    const result = await superuser.query<{ case_id: string }>(
      `SELECT case_id FROM nexus.demo_launches
       WHERE sandbox_id = $1 AND scenario_id = 'a-supplier-delay'
       ORDER BY created_at DESC LIMIT 1`,
      [sandboxId],
    );
    return result.rows[0]?.case_id ?? null;
  }, 'demo launch');
  const caseId = launched;
  expect(launchKeys).toHaveLength(1);
  const launchKey = launchKeys[0]!;

  await page.getByTestId('demo-launch-status').first().getByRole('link', { name: /Open case/ }).click();
  await expect(page).toHaveURL(`${webOrigin}/cases/${caseId}`);
  await expect(page.getByTestId('case-workbench').last()).toBeVisible();

  await waitFor(async () => {
    const status = await runStatusForCase(caseId);
    return status === 'waiting_approval' ? status : null;
  }, 'approval wait').catch(async (error: unknown) => {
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

  const revision = await waitFor(async () => latestRevision(caseId), 'whole-plan revision');
  const purchaseOrdersInPlan = revision.items.filter(
    (item) => item.payload.kind === 'enterprise.create_purchase_order',
  );
  const messagesInPlan = revision.items.filter(
    (item) => item.payload.kind === 'enterprise.send_message',
  );
  expect(purchaseOrdersInPlan.length).toBe(2);
  expect(messagesInPlan.length).toBe(1);
  expect(revision.requiredRoles).toContain('approver_ops');
  expect(revision.requiredRoles).toContain('approver_finance');
  expect(computePlanHash({
    items: revision.items,
    policyRevision: revision.policyRevision,
    policyContentHash: revision.policyContentHash,
  })).toBe(revision.planHash);

  let payloadSum = 0n;
  for (const item of purchaseOrdersInPlan) {
    const payload = item.payload as {
      kind: 'enterprise.create_purchase_order';
      lines: ReadonlyArray<{ quantity: number; unitPriceMinor: string }>;
      expediteChargeMinor: string;
    };
    for (const line of payload.lines) {
      payloadSum += BigInt(line.quantity) * BigInt(line.unitPriceMinor);
    }
    payloadSum += BigInt(payload.expediteChargeMinor);
  }
  expect(revision.aggregateImpactMinor).not.toBeNull();
  expect(BigInt(revision.aggregateImpactMinor!)).toBe(payloadSum);
  expect(payloadSum).toBeGreaterThan(50_000n);

  const baselinePurchaseOrders = await scalar(
    `SELECT count(*) FROM enterprise.purchase_orders
     WHERE sandbox_id = $1 AND source_purchase_order_id = $2`,
    [INITIAL_ENTERPRISE_SANDBOX.id, sourcePurchaseOrderId],
  );
  const baselineMessages = await scalar(
    `SELECT count(*) FROM enterprise.communications
     WHERE sandbox_id = $1 AND recipient_customer_id IS NOT NULL`,
    [INITIAL_ENTERPRISE_SANDBOX.id],
  );

  await worker?.stop();
  worker = null;
  expect(await runStatusForCase(caseId)).toBe('waiting_approval');
  expect(await scalar(
    `SELECT count(*) FROM nexus.action_executions WHERE sandbox_id = $1 AND case_id = $2`,
    [sandboxId, caseId],
  )).toBe(0);
  worker = await startWorker(simulatorBaseUrl, extractorBaseUrl);
  expect(await runStatusForCase(caseId)).toBe('waiting_approval');

  await switchUser(page, 'f24.ops');
  await page.goto('/approvals');
  await expect(page.getByTestId('approval-center').last()).toBeVisible();
  await selectQueueCase(page, caseId);
  await approveInUi(page, 'Operations approves the two-purchase-order replacement plan.');
  await expect(page.getByTestId('approval-notice').last()).toContainText('approver_finance');

  await switchUser(page, 'f24.finance');
  await page.goto('/approvals');
  await expect(page.getByTestId('approval-center').last()).toBeVisible();
  await selectQueueCase(page, caseId);
  await approveInUi(page, 'Finance approves the aggregate additional commitment.');
  await expect(page.getByTestId('approval-notice').last()).toBeVisible();

  await waitFor(async () => {
    const status = await runStatusForCase(caseId);
    if (status === 'failed') {
      throw new Error('The supply run failed after approval');
    }
    return status === 'completed' ? status : null;
  }, 'completed run');

  const executionStates = await superuser.query<{ state: string; count: string }>(
    `SELECT state, count(*)::text AS count FROM nexus.action_executions
     WHERE sandbox_id = $1 AND case_id = $2 GROUP BY state`,
    [sandboxId, caseId],
  );
  expect(executionStates.rows).toEqual([{ state: 'succeeded', count: String(revision.items.length) }]);

  expect(await scalar(
    `SELECT count(*) FROM enterprise.purchase_orders
     WHERE sandbox_id = $1 AND source_purchase_order_id = $2`,
    [INITIAL_ENTERPRISE_SANDBOX.id, sourcePurchaseOrderId],
  )).toBe(baselinePurchaseOrders + 2);
  expect(await scalar(
    `SELECT count(*) FROM enterprise.communications
     WHERE sandbox_id = $1 AND recipient_customer_id IS NOT NULL`,
    [INITIAL_ENTERPRISE_SANDBOX.id],
  )).toBe(baselineMessages + 1);

  const modelCalls = await superuser.query<{
    count: string;
    non_replay: string;
    settled_nonzero: string;
  }>(
    `SELECT count(*)::text AS count,
            count(*) FILTER (WHERE provider <> 'replay' OR mode <> 'replay')::text AS non_replay,
            count(*) FILTER (WHERE coalesce(settled_microusd, 0) <> 0)::text AS settled_nonzero
     FROM nexus.model_calls
     WHERE sandbox_id = $1 AND workflow_run_id = (
       SELECT id FROM nexus.workflow_runs WHERE sandbox_id = $1 AND case_id = $2
       ORDER BY created_at DESC LIMIT 1
     )`,
    [sandboxId, caseId],
  );
  expect(Number(modelCalls.rows[0]?.count ?? '0')).toBeGreaterThanOrEqual(3);
  expect(modelCalls.rows[0]?.non_replay).toBe('0');
  expect(modelCalls.rows[0]?.settled_nonzero).toBe('0');

  await switchUser(page, 'f24.operator');
  await page.goto(`/cases/${caseId}`);
  await expect(page.getByTestId('case-workbench').last()).toBeVisible();
  await expect(page.getByTestId('case-overview').last()).toContainText(revision.planHash.slice(0, 16));
  await page.getByRole('tab', { name: 'History' }).click();
  await expect(page.getByTestId('case-history')).toContainText('action.execution_succeeded');
  await expect(page.getByTestId('case-history')).toContainText('completed');

  const duplicate = await page.evaluate(
    async (input) => {
      const csrf = await fetch('/api/v1/auth/csrf', {
        cache: 'no-store',
        credentials: 'same-origin',
      });
      const token = ((await csrf.json()) as { csrfToken?: string }).csrfToken ?? '';
      const response = await fetch('/api/v1/demo/scenarios/a-supplier-delay/launch', {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': token,
          'idempotency-key': input.key,
        },
        body: input.body,
      });
      return {
        status: response.status,
        body: (await response.json().catch(() => null)) as Record<string, unknown> | null,
      };
    },
    { key: launchKey, body: launchBody ?? '{}' },
  );
  expect(duplicate.status).toBe(200);
  expect(duplicate.body?.['deduplicated']).toBe(true);
  expect(duplicate.body?.['caseId']).toBe(caseId);

  const conflict = await page.evaluate(
    async (input) => {
      const csrf = await fetch('/api/v1/auth/csrf', {
        cache: 'no-store',
        credentials: 'same-origin',
      });
      const token = ((await csrf.json()) as { csrfToken?: string }).csrfToken ?? '';
      const response = await fetch('/api/v1/demo/scenarios/a-supplier-delay/launch', {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': token,
          'idempotency-key': input.key,
        },
        body: '{}',
      });
      return { status: response.status };
    },
    { key: randomUUID() },
  );
  expect(conflict.status).toBe(409);
  expect(await scalar(
    `SELECT count(*) FROM enterprise.purchase_orders
     WHERE sandbox_id = $1 AND source_purchase_order_id = $2`,
    [INITIAL_ENTERPRISE_SANDBOX.id, sourcePurchaseOrderId],
  )).toBe(baselinePurchaseOrders + 2);
  expect(await scalar(
    `SELECT count(*) FROM nexus.action_executions WHERE sandbox_id = $1 AND case_id = $2`,
    [sandboxId, caseId],
  )).toBe(revision.items.length);

  expect(externalRequests).toEqual([]);
  const elapsedMs = Date.now() - startedAt;
  console.log(`F24_HAPPY_PATH_MS=${elapsedMs}`);
  expect(elapsedMs).toBeLessThan(300_000);
});

test('escalates an unknown purchase order to needs_input without a business write', async ({
  page,
}) => {
  test.setTimeout(180_000);
  await escalateUnknownPurchaseOrder(page, 'Unknown purchase order escalation');
  expect(await scalar(
    `SELECT count(*) FROM enterprise.communications
     WHERE sandbox_id = $1 AND recipient_customer_id IS NOT NULL`,
    [INITIAL_ENTERPRISE_SANDBOX.id],
  )).toBeGreaterThanOrEqual(1);
});

test('admits the second A fixture through extraction and a whole-plan proposal without a business write', async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signIn(page, 'f24.operator');
  await page.goto('/demo');
  await expect(page.getByTestId('demo-launcher')).toBeVisible();
  await page.getByTestId('demo-launch-a-supplier-delay-rhine').click();
  await expect(page.getByTestId('demo-notice')).toContainText('Launch recorded');

  const caseId = await waitFor(async () => {
    const result = await superuser.query<{ case_id: string }>(
      `SELECT case_id FROM nexus.demo_launches
       WHERE sandbox_id = $1 AND scenario_id = 'a-supplier-delay-rhine'
       ORDER BY created_at DESC LIMIT 1`,
      [sandboxId],
    );
    return result.rows[0]?.case_id ?? null;
  }, 'second demo launch');

  await waitFor(async () => {
    const status = await runStatusForCase(caseId);
    if (status === 'failed') {
      throw new Error('The second A fixture failed before the approval wait');
    }
    return status === 'waiting_approval' ? status : null;
  }, 'second approval wait');

  const revision = await waitFor(async () => latestRevision(caseId), 'second whole-plan revision');
  expect(revision.requiredRoles).toContain('approver_ops');
  expect(revision.items.length).toBeGreaterThanOrEqual(1);
  expect(computePlanHash({
    items: revision.items,
    policyRevision: revision.policyRevision,
    policyContentHash: revision.policyContentHash,
  })).toBe(revision.planHash);
  expect(await scalar(
    `SELECT count(*) FROM nexus.action_executions WHERE sandbox_id = $1 AND case_id = $2`,
    [sandboxId, caseId],
  )).toBe(0);

  const modelCalls = await superuser.query<{ non_replay: string }>(
    `SELECT count(*) FILTER (WHERE provider <> 'replay' OR mode <> 'replay')::text AS non_replay
     FROM nexus.model_calls
     WHERE sandbox_id = $1 AND workflow_run_id = (
       SELECT id FROM nexus.workflow_runs WHERE sandbox_id = $1 AND case_id = $2
       ORDER BY created_at DESC LIMIT 1
     )`,
    [sandboxId, caseId],
  );
  expect(modelCalls.rows[0]?.non_replay).toBe('0');
});

test('serves a fourth case in the same worker process without exhausting the run attempt budget', async ({
  page,
}) => {
  test.setTimeout(180_000);
  await escalateUnknownPurchaseOrder(page, 'Second unknown purchase order escalation');
});
