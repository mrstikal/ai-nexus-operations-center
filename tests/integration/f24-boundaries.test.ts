import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createSupplyTriggerMap,
  createSupplyWorkflowDefinition,
  SUPPLY_TRIGGER_EVENT,
} from '@nexus/application/scenarios/supply/steps';
import type { WorkflowDefinition } from '@nexus/application/workflows/definitions';
import { WorkflowDefinitionRegistry } from '@nexus/application/workflows/definitions';
import { WorkflowRunner } from '@nexus/application/workflows/runner';
import { RunModelCaps } from '@nexus/ai/budgets';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createSupplyWorkflowStore } from '@nexus/db/repositories/supply-workflow';
import { createWorkflowJournal } from '@nexus/db/repositories/workflows';
import {
  applyMigrations as applyEnterpriseMigrations,
  loadMigrations as loadEnterpriseMigrations,
} from '@nexus/enterprise-db/migrate';

const { Client: PgClient } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const sandboxId = '00000000-0000-4000-8000-000000000001';
const sourcePoId = '50000000-0000-4000-8000-000000000001';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:integration F24`);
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
    application_name: 'f24-boundaries',
    connectionTimeoutMillis: 5000,
  };
}

function walkSourceFiles(directory: string, result: string[] = []): string[] {
  if (!existsSync(directory)) {
    return result;
  }
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (
      entry.isDirectory() &&
      ['node_modules', 'dist', '.next', 'coverage', 'test-results'].includes(entry.name)
    ) {
      continue;
    }
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(absolute, result);
    } else if (/\.[cm]?[jt]sx?$/.test(entry.name)) {
      result.push(absolute);
    }
  }
  return result;
}

function collectSpecifiers(file: string): string[] {
  const text = readFileSync(file, 'utf8');
  const specifiers: string[] = [];
  const pattern = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    specifiers.push(match[1]!);
  }
  return specifiers;
}

function isForbidden(specifier: string, prefixes: readonly string[]): boolean {
  return prefixes.some(
    (prefix) =>
      specifier === prefix ||
      specifier.startsWith(`${prefix}/`) ||
      (prefix.endsWith('/') && specifier.startsWith(prefix)),
  );
}

function violations(
  directory: string,
  prefixes: readonly string[],
): Array<{ file: string; specifier: string }> {
  const found: Array<{ file: string; specifier: string }> = [];
  for (const file of walkSourceFiles(path.join(root, directory))) {
    for (const specifier of collectSpecifiers(file)) {
      if (isForbidden(specifier, prefixes)) {
        found.push({
          file: path.relative(root, file).split(path.sep).join('/'),
          specifier,
        });
      }
    }
  }
  return found;
}

let superuser: Client;
let apiClient: Client;
let workerClient: Client;
let enterpriseClient: Client;
let workerPool: ReturnType<typeof createNexusPool> | null = null;
let workerDb: ReturnType<typeof createNexusDb> | null = null;
let runner: WorkflowRunner | null = null;

beforeAll(async () => {
  superuser = new PgClient(
    pgConfig(
      requiredEnv('NEXUS_TEST_SUPERUSER_USER'),
      requiredEnv('NEXUS_TEST_SUPERUSER_PASSWORD'),
    ),
  );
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
  await superuser.connect();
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
  } finally {
    await enterpriseMigrator.end();
    await migrator.end();
  }
  await superuser.query(
    `INSERT INTO nexus.sandboxes
       (id, name, status, business_effective_at, version, created_at, updated_at)
     VALUES ($1, 'F24 boundary sandbox', 'active', '2026-11-02T09:00:00Z', 1,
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
  apiClient = new PgClient(
    pgConfig(
      requiredEnv('NEXUS_TEST_NEXUS_API_USER'),
      requiredEnv('NEXUS_TEST_NEXUS_API_PASSWORD'),
    ),
  );
  workerClient = new PgClient(
    pgConfig(
      requiredEnv('NEXUS_TEST_NEXUS_WORKER_USER'),
      requiredEnv('NEXUS_TEST_NEXUS_WORKER_PASSWORD'),
    ),
  );
  enterpriseClient = new PgClient(
    pgConfig(
      requiredEnv('NEXUS_TEST_ENTERPRISE_APP_USER'),
      requiredEnv('NEXUS_TEST_ENTERPRISE_APP_PASSWORD'),
    ),
  );
  await apiClient.connect();
  await workerClient.connect();
  await enterpriseClient.connect();
  await resetRuntimePool();
}, 180_000);

async function resetRuntimePool(): Promise<void> {
  await runner?.stop();
  runner = null;
  await workerPool?.end();
  workerPool = createNexusPool('worker', {
    NEXUS_DB_HOST: requiredEnv('NEXUS_TEST_PG_HOST'),
    NEXUS_DB_PORT: requiredEnv('NEXUS_TEST_PG_PORT'),
    NEXUS_DB_NAME: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    NEXUS_WORKER_DB_USER: requiredEnv('NEXUS_TEST_NEXUS_WORKER_USER'),
    NEXUS_WORKER_DB_PASSWORD: requiredEnv('NEXUS_TEST_NEXUS_WORKER_PASSWORD'),
  });
  workerDb = createNexusDb(workerPool);
}

afterAll(async () => {
  await runner?.stop();
  await workerPool?.end();
  await enterpriseClient?.end();
  await workerClient?.end();
  await apiClient?.end();
  await superuser?.end();
});

beforeEach(async () => {
  await superuser.query(
    `TRUNCATE TABLE
       nexus.workflow_runs, nexus.action_proposals, nexus.evidence,
       nexus.audit_events, nexus.cases
     CASCADE`,
  );
  await superuser.query(`DELETE FROM nexus.event_inbox`);
});

function stubDefinition(): WorkflowDefinition {
  return createSupplyWorkflowDefinition({
    store: createSupplyWorkflowStore(workerDb!),
    enterprise: {} as never,
    retriever: {} as never,
    gateway: {} as never,
    reviewer: {} as never,
    policySource: {} as never,
    proposals: {} as never,
    executor: {} as never,
    extraction: null,
  });
}

function makeRunner(ownerId: string): WorkflowRunner {
  return new WorkflowRunner({
    journal: createWorkflowJournal(workerDb!),
    registry: new WorkflowDefinitionRegistry([stubDefinition()]),
    triggerMap: createSupplyTriggerMap(),
    ownerId,
    leaseMs: 30_000,
    heartbeatMs: 5_000,
    maxParallel: 1,
  });
}

async function runUntilWaiting(label: string): Promise<void> {
  const current = runner!;
  await current.schedulePendingInbox();
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    await current.runOnce();
    const result = await superuser.query<{ status: string }>(
      `SELECT status FROM nexus.workflow_runs
       WHERE sandbox_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [sandboxId],
    );
    if (result.rows[0]?.status === 'waiting_input') {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function seedCaseForWait(input: {
  readonly title?: string;
  readonly includeDeliveryDate?: boolean;
  readonly reviewRequired?: boolean;
  readonly reviewReason?: string;
} = {}): Promise<string> {
  const caseId = randomUUID();
  const documentId = randomUUID();
  const documentVersionId = randomUUID();
  const revisionId = randomUUID();
  const blobId = randomUUID();
  const blobSha = randomUUID().replaceAll('-', '').padEnd(64, '0');
  const text = 'SUPPLIER DELAY NOTICE\nSupplier: Baltic Components OU\n';
  await superuser.query(
    `INSERT INTO nexus.blobs (
       id, sandbox_id, sha256, size_bytes, media_type, storage_key, state, created_at
     ) VALUES ($1, $2, $3, $4, 'text/plain', $5, 'available', clock_timestamp())`,
    [blobId, sandboxId, blobSha, Buffer.byteLength(text), randomUUID()],
  );
  await superuser.query(
    `INSERT INTO nexus.cases (
       id, sandbox_id, title, summary, status, version, terminal_reason, created_at, updated_at
     ) VALUES ($1, $2, $3, NULL, 'investigating', 1, NULL,
               clock_timestamp(), clock_timestamp())`,
    [caseId, sandboxId, input.title ?? 'F24 restart wait case'],
  );
  await superuser.query(
    `INSERT INTO nexus.documents (id, sandbox_id, case_id, status, version, created_at, updated_at)
     VALUES ($1, $2, $3, 'ready', 1, clock_timestamp(), clock_timestamp())`,
    [documentId, sandboxId, caseId],
  );
  await superuser.query(
    `INSERT INTO nexus.document_versions (
       id, sandbox_id, document_id, version_no, blob_id, filename, media_type,
       size_bytes, sha256, status, page_count, parser_version, created_at
     ) VALUES ($1, $2, $3, 1, $4, 'supply-notice.txt', 'text/plain', $5, $6,
               'ready', 1, 'f16-v1', clock_timestamp())`,
    [documentVersionId, sandboxId, documentId, blobId, Buffer.byteLength(text), 'a'.repeat(64)],
  );
  await superuser.query(
    `INSERT INTO nexus.document_page_texts (
       id, sandbox_id, document_version_id, page_no, text, char_count, created_at
     ) VALUES ($1, $2, $3, 1, $4, $5, clock_timestamp())`,
    [randomUUID(), sandboxId, documentVersionId, text, [...text].length],
  );
  await superuser.query(
    `INSERT INTO nexus.document_extraction_revisions (
       id, sandbox_id, document_id, document_version_id, revision_number, kind,
       revision_status, authored_by_kind, authored_by_id, supersedes_revision_id,
       review_required, review_reason, request_reason, created_at
     ) VALUES ($1, $2, $3, $4, 1, 'supply_exception', 'extracted', 'model',
               'replay-v1', NULL, $5, $6, NULL, clock_timestamp())`,
    [
      revisionId,
      sandboxId,
      documentId,
      documentVersionId,
      input.reviewRequired ?? false,
      input.reviewReason ?? null,
    ],
  );
  const fields: Array<readonly [string, string]> = [
    ['supplier_name', 'Baltic Components OU'],
    ['purchase_order_number', 'PO-2026-1001'],
  ];
  if (input.includeDeliveryDate === true) {
    fields.push(['delivery_date', '2026-11-20T00:00:00.000Z']);
  }
  for (const [field, value] of fields) {
    await superuser.query(
      `INSERT INTO nexus.document_extraction_fields (
         id, sandbox_id, revision_id, field, value, status, source_page,
         source_start, source_end, alternatives, evidence_id, created_at
       ) VALUES ($1, $2, $3, $4, $5, 'extracted', 1, 0, $6, NULL, NULL,
                 clock_timestamp())`,
      [randomUUID(), sandboxId, revisionId, field, value, value.length],
    );
  }
  const eventId = randomUUID();
  await superuser.query(
    `INSERT INTO nexus.event_inbox (
       id, sandbox_id, consumer_name, event_id, event_type, producer,
       correlation_id, causation_id, occurred_at, envelope, dispatch_state,
       attempt_count, next_attempt_at, received_at, updated_at
     ) VALUES ($1, $2, 'nexus.worker.events.v1', $3, $4, 'api', 'f24-test', NULL,
               clock_timestamp(), $5::jsonb, 'pending', 0, clock_timestamp(),
               clock_timestamp(), clock_timestamp())`,
    [
      randomUUID(),
      sandboxId,
      eventId,
      SUPPLY_TRIGGER_EVENT,
      JSON.stringify({
        eventId,
        eventType: SUPPLY_TRIGGER_EVENT,
        schemaVersion: 1,
        occurredAt: new Date().toISOString(),
        sandboxId,
        correlationId: 'f24-test',
        causationId: null,
        producer: 'api',
        payload: { caseId, title: input.title ?? 'F24 restart wait case' },
      }),
    ],
  );
  return caseId;
}

describe('F24 architecture and integration boundaries', () => {
  it('keeps workspace imports inside the approved dependency directions', () => {
    const boundaryCheck = spawnSync('node', ['tools/check-boundaries.mjs'], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(
      boundaryCheck.status,
      `${boundaryCheck.stdout}\n${boundaryCheck.stderr}`,
    ).toBe(0);

    const enterpriseDbOutsideSimulator = [
      ...violations('apps', ['@nexus/enterprise-db']),
      ...violations('packages', ['@nexus/enterprise-db']),
    ].filter((violation) => !violation.file.startsWith('apps/enterprise-sim/'));
    expect(enterpriseDbOutsideSimulator).toEqual([]);

    expect(
      violations('apps/web', [
        '@nexus/application',
        '@nexus/ai',
        '@nexus/db',
        '@nexus/enterprise-db',
        '@nexus/integrations',
        '@nexus/messaging',
        '@nexus/observability',
        '@nestjs/',
        'drizzle-orm',
        'pg',
      ]),
    ).toEqual([]);

    expect(
      violations('packages/domain/src', [
        '@nestjs/',
        '@nexus/application',
        '@nexus/ai',
        '@nexus/db',
        '@nexus/enterprise-db',
        '@nexus/integrations',
        '@nexus/messaging',
        'drizzle-orm',
        'pg',
        'openai',
        '@openrouter/',
      ]),
    ).toEqual([]);

    expect(
      violations('packages/application/src', [
        '@nestjs/',
        '@nexus/ai',
        '@nexus/db',
        '@nexus/enterprise-db',
        '@nexus/integrations',
        '@nexus/messaging',
        'drizzle-orm',
        'pg',
      ]),
    ).toEqual([]);
  });

  it('denies cross-schema reads and keeps audit, evidence and workflow writes role-scoped', async () => {
    const api = await apiClient.query<{
      enterprise_usage: boolean;
      audit_update: boolean;
      audit_delete: boolean;
      evidence_update: boolean;
      job_insert: boolean;
      step_insert: boolean;
      model_insert: boolean;
    }>(
      `SELECT
         has_schema_privilege(current_user, 'enterprise', 'USAGE') AS enterprise_usage,
         has_table_privilege(current_user, 'nexus.audit_events', 'UPDATE') AS audit_update,
         has_table_privilege(current_user, 'nexus.audit_events', 'DELETE') AS audit_delete,
         has_table_privilege(current_user, 'nexus.evidence', 'UPDATE') AS evidence_update,
         has_table_privilege(current_user, 'nexus.workflow_jobs', 'INSERT') AS job_insert,
         has_table_privilege(current_user, 'nexus.workflow_steps', 'INSERT') AS step_insert,
         has_table_privilege(current_user, 'nexus.model_calls', 'INSERT') AS model_insert`,
    );
    expect(api.rows[0]).toEqual({
      enterprise_usage: false,
      audit_update: false,
      audit_delete: false,
      evidence_update: false,
      job_insert: true,
      step_insert: false,
      model_insert: false,
    });

    const worker = await workerClient.query<{
      enterprise_usage: boolean;
      audit_update: boolean;
      audit_delete: boolean;
      evidence_update: boolean;
      model_insert: boolean;
    }>(
      `SELECT
         has_schema_privilege(current_user, 'enterprise', 'USAGE') AS enterprise_usage,
         has_table_privilege(current_user, 'nexus.audit_events', 'UPDATE') AS audit_update,
         has_table_privilege(current_user, 'nexus.audit_events', 'DELETE') AS audit_delete,
         has_table_privilege(current_user, 'nexus.evidence', 'UPDATE') AS evidence_update,
         has_table_privilege(current_user, 'nexus.model_calls', 'INSERT') AS model_insert`,
    );
    expect(worker.rows[0]).toEqual({
      enterprise_usage: false,
      audit_update: false,
      audit_delete: false,
      evidence_update: false,
      model_insert: true,
    });

    await expect(
      apiClient.query(`SELECT count(*) FROM enterprise.purchase_orders`),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      workerClient.query(`SELECT count(*) FROM enterprise.purchase_orders`),
    ).rejects.toMatchObject({ code: '42501' });

    const enterprise = await enterpriseClient.query<{ nexus_usage: boolean }>(
      `SELECT has_schema_privilege(current_user, 'nexus', 'USAGE') AS nexus_usage`,
    );
    expect(enterprise.rows[0]?.nexus_usage).toBe(false);
    expect(
      await superuser
        .query<{ count: number }>(
          `SELECT count(*)::int AS count FROM enterprise.purchase_orders
           WHERE sandbox_id = $1 AND source_purchase_order_id = $2`,
          ['00000000-0000-4000-8000-000000000101', sourcePoId],
        )
        .then((result) => result.rows[0]?.count ?? 0),
    ).toBe(0);
  });

  it('keeps a human wait durable across a worker restart without duplicating jobs or steps', async () => {
    const caseId = await seedCaseForWait();
    runner = makeRunner(`f24-runner-${randomUUID()}`);
    await runUntilWaiting('human input wait');

    const firstRun = await superuser.query<{
      id: string;
      status: string;
      wait_reason: { kind?: string; prompt?: string } | null;
    }>(
      `SELECT id, status, wait_reason FROM nexus.workflow_runs
       WHERE sandbox_id = $1 AND case_id = $2 ORDER BY created_at DESC LIMIT 1`,
      [sandboxId, caseId],
    );
    expect(firstRun.rows[0]?.status).toBe('waiting_input');
    expect(firstRun.rows[0]?.wait_reason?.kind).toBe('human_input');
    expect(firstRun.rows[0]?.wait_reason?.prompt).toContain('delivery_date');
    const runId = firstRun.rows[0]!.id;
    const before = await superuser.query<{
      steps: string;
      waiting: string;
      jobs: string;
    }>(
      `SELECT
         (SELECT count(*)::text FROM nexus.workflow_steps WHERE run_id = $1) AS steps,
         (SELECT count(*)::text FROM nexus.workflow_steps
          WHERE run_id = $1 AND status = 'waiting') AS waiting,
         (SELECT count(*)::text FROM nexus.workflow_jobs WHERE run_id = $1) AS jobs`,
      [runId],
    );
    expect(before.rows[0]?.waiting).toBe('1');
    expect(before.rows[0]?.jobs).toBe('1');
    const stepsBefore = Number(before.rows[0]?.steps ?? '0');
    expect(stepsBefore).toBeGreaterThan(0);
    const caseStatus = await superuser.query<{ status: string }>(
      `SELECT status FROM nexus.cases WHERE sandbox_id = $1 AND id = $2`,
      [sandboxId, caseId],
    );
    expect(caseStatus.rows[0]?.status).toBe('needs_input');

    await runner.stop();
    runner = null;
    await workerPool?.end();
    workerPool = null;
    workerDb = null;
    await new Promise((resolve) => setTimeout(resolve, 250));
    await resetRuntimePool();

    runner = makeRunner(`f24-runner-restarted-${randomUUID()}`);
    await runner.runOnce();
    const after = await superuser.query<{
      status: string;
      steps: string;
      waiting: string;
      jobs: string;
    }>(
      `SELECT run.status,
              (SELECT count(*)::text FROM nexus.workflow_steps WHERE run_id = $1) AS steps,
              (SELECT count(*)::text FROM nexus.workflow_steps
               WHERE run_id = $1 AND status = 'waiting') AS waiting,
              (SELECT count(*)::text FROM nexus.workflow_jobs WHERE run_id = $1) AS jobs
       FROM nexus.workflow_runs AS run WHERE run.id = $1`,
      [runId],
    );
    expect(after.rows[0]).toMatchObject({
      status: 'waiting_input',
      waiting: '1',
      jobs: '1',
    });
    expect(Number(after.rows[0]?.steps ?? '0')).toBe(stepsBefore);
  }, 60_000);

  it('scopes model attempt counters to each workflow run', () => {
    const caps = new RunModelCaps({
      maxPhysicalAttempts: 6,
      maxToolRounds: 2,
      maxToolCalls: 12,
    });
    for (const runId of ['run-a', 'run-b', 'run-c']) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        caps.consumePhysicalAttempt(runId);
      }
    }
    expect(caps.snapshotFor('run-a').physicalAttemptsUsed).toBe(3);
    expect(caps.snapshotFor('run-b').physicalAttemptsUsed).toBe(3);
    expect(caps.snapshotFor('run-c').physicalAttemptsUsed).toBe(3);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      caps.consumePhysicalAttempt('run-a');
    }
    expect(() => caps.consumePhysicalAttempt('run-a')).toThrow();
    expect(caps.snapshotFor('run-b').physicalAttemptsUsed).toBe(3);

    for (let attempt = 0; attempt < 6; attempt += 1) {
      caps.consumePhysicalAttempt('run-d');
    }
    expect(() => caps.consumePhysicalAttempt('run-d')).toThrow();
  });

  it('blocks a review-required extraction before calculation or proposal', async () => {
    const caseId = await seedCaseForWait({
      title: 'F24 review-required extraction',
      includeDeliveryDate: true,
      reviewRequired: true,
      reviewReason: 'CONTRADICTORY_DATE',
    });
    runner = makeRunner(`f24-review-runner-${randomUUID()}`);
    await runUntilWaiting('review wait');

    const run = await superuser.query<{
      id: string;
      wait_reason: { kind?: string; prompt?: string } | null;
    }>(
      `SELECT id, wait_reason FROM nexus.workflow_runs
       WHERE sandbox_id = $1 AND case_id = $2 ORDER BY created_at DESC LIMIT 1`,
      [sandboxId, caseId],
    );
    expect(run.rows[0]?.wait_reason?.kind).toBe('human_input');
    expect(run.rows[0]?.wait_reason?.prompt).toContain('CONTRADICTORY_DATE');
    expect(await superuser
      .query<{ count: number }>(
        `SELECT count(*)::int AS count FROM nexus.action_proposals
         WHERE sandbox_id = $1 AND case_id = $2`,
        [sandboxId, caseId],
      )
      .then((result) => result.rows[0]?.count ?? 0)).toBe(0);
    expect(await superuser
      .query<{ status: string }>(
        `SELECT status FROM nexus.workflow_steps
         WHERE run_id = $1 AND step_key = 'calculate'`,
        [run.rows[0]!.id],
      )
      .then((result) => result.rows[0]?.status ?? 'missing')).toBe('pending');
  }, 60_000);
});
