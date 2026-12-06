import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FileBlobStore } from '@nexus/application/documents/blob-store';
import { DocumentSourceExpiredError } from '@nexus/application/documents/admission';
import { DocumentIntakeService } from '@nexus/application/documents/upload';
import { DiskUsageService } from '@nexus/application/lifecycle/disk-usage';
import { RetentionHoldService } from '@nexus/application/lifecycle/holds';
import {
  RetentionRunner,
  RetentionService,
  type RetentionBlobPort,
} from '@nexus/application/lifecycle/retention';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createDocumentStore } from '@nexus/db/repositories/documents';
import {
  createRetentionHoldStore,
  createRetentionRunStore,
  createStorageStatusStore,
} from '@nexus/db/repositories/retention';

const { Client: PgClient } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:integration F57`);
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
    application_name: 'f57-retention-test',
    connectionTimeoutMillis: 5000,
  };
}

function runtimeEnv(role: 'api' | 'worker'): NodeJS.ProcessEnv {
  const prefix = role === 'api' ? 'NEXUS_TEST_NEXUS_API' : 'NEXUS_TEST_NEXUS_WORKER';
  return {
    ...process.env,
    NEXUS_DB_HOST: requiredEnv('NEXUS_TEST_PG_HOST'),
    NEXUS_DB_PORT: requiredEnv('NEXUS_TEST_PG_PORT'),
    NEXUS_DB_NAME: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    [`NEXUS_${role.toUpperCase()}_DB_USER`]: requiredEnv(`${prefix}_USER`),
    [`NEXUS_${role.toUpperCase()}_DB_PASSWORD`]: requiredEnv(`${prefix}_PASSWORD`),
  };
}

let superuser: Client;
let apiPool: ReturnType<typeof createNexusPool>;
let workerPool: ReturnType<typeof createNexusPool>;
let blobRoot = '';
let blobStore: FileBlobStore;
let runner: RetentionRunner;
let service: RetentionService;
let holds: RetentionHoldService;
let storageStatus: DiskUsageService;
let downloads: DocumentIntakeService;

interface DocScenario {
  readonly blobId: string;
  readonly storageKey: string;
  readonly filePath: string;
  readonly documentId: string;
  readonly documentVersionId: string;
  readonly caseId: string | null;
  readonly sizeBytes: number;
  readonly sha256: string;
}

async function adjustUsedBytes(delta: number): Promise<void> {
  await superuser.query(
    `UPDATE nexus.blob_storage_state
     SET used_bytes = GREATEST(0, used_bytes + $1), updated_at = clock_timestamp()
     WHERE singleton = true`,
    [delta],
  );
}

async function createScenario(input: {
  readonly caseStatus?: 'investigating' | 'resolved';
  readonly documentStatus?: 'ready' | 'needs_review';
  readonly withCase?: boolean;
  readonly ageDays?: number;
}): Promise<DocScenario> {
  const blobId = randomUUID();
  const storageKey = randomUUID();
  const documentId = randomUUID();
  const documentVersionId = randomUUID();
  const caseId = input.withCase === false ? null : randomUUID();
  const content = Buffer.from(`retention fixture ${blobId}`);
  const sha256 = createHash('sha256').update(content).digest('hex');
  const sizeBytes = content.length;
  const filePath = path.join(blobRoot, 'blobs', storageKey.slice(0, 2), storageKey);
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  writeFileSync(filePath, content);
  const createdAt = new Date(
    Date.now() - (input.ageDays ?? 40) * 24 * 60 * 60 * 1000,
  ).toISOString();
  if (caseId !== null) {
    await superuser.query(
      `INSERT INTO nexus.cases
         (id, sandbox_id, title, summary, status, version, origin, created_at, updated_at)
       VALUES ($1, $2, 'Retention case', NULL, $3, 1, 'runtime', $4, $4)`,
      [caseId, SANDBOX_ID, input.caseStatus ?? 'investigating', createdAt],
    );
  }
  await superuser.query(
    `INSERT INTO nexus.blobs
       (id, sandbox_id, sha256, size_bytes, media_type, storage_key, state, created_at)
     VALUES ($1, $2, $3, $4, 'text/plain', $5, 'available', $6)`,
    [blobId, SANDBOX_ID, sha256, sizeBytes, storageKey, createdAt],
  );
  await superuser.query(
    `INSERT INTO nexus.documents
       (id, sandbox_id, case_id, status, version, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 1, $5, $5)`,
    [documentId, SANDBOX_ID, caseId, input.documentStatus ?? 'ready', createdAt],
  );
  await superuser.query(
    `INSERT INTO nexus.document_versions
       (id, sandbox_id, document_id, version_no, blob_id, filename, media_type,
        size_bytes, sha256, status, created_at)
     VALUES ($1, $2, $3, 1, $4, 'retention.txt', 'text/plain', $5, $6, $7, $8)`,
    [
      documentVersionId,
      SANDBOX_ID,
      documentId,
      blobId,
      sizeBytes,
      sha256,
      input.documentStatus ?? 'ready',
      createdAt,
    ],
  );
  await adjustUsedBytes(sizeBytes);
  return {
    blobId,
    storageKey,
    filePath,
    documentId,
    documentVersionId,
    caseId,
    sizeBytes,
    sha256,
  };
}

async function executeRun(
  mode: 'dry_run' | 'execute' = 'execute',
  batchSize = 100,
) {
  await service.request({
    idempotencyKey: randomUUID(),
    mode,
    batchSize,
    actorId: 'f57.admin',
  });
  const run = await runner.processOnce();
  expect(run).not.toBeNull();
  return run!;
}

async function blobState(blobId: string): Promise<string> {
  const result = await superuser.query<{ state: string }>(
    'SELECT state FROM nexus.blobs WHERE id = $1',
    [blobId],
  );
  return result.rows[0]?.state ?? 'missing';
}

async function usedBytes(): Promise<number> {
  const result = await superuser.query<{ used_bytes: string }>(
    'SELECT used_bytes FROM nexus.blob_storage_state WHERE singleton = true',
  );
  return Number(result.rows[0]?.used_bytes ?? '0');
}

beforeAll(async () => {
  superuser = new PgClient(
    pgConfig(requiredEnv('NEXUS_TEST_SUPERUSER_USER'), requiredEnv('NEXUS_TEST_SUPERUSER_PASSWORD')),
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
  blobRoot = mkdtempSync(path.join(tmpdir(), 'nexus-f57-blobs-'));
  blobStore = new FileBlobStore({ root: blobRoot });
  apiPool = createNexusPool('api', runtimeEnv('api'));
  workerPool = createNexusPool('worker', runtimeEnv('worker'));
  const db = createNexusDb(apiPool);
  const runStore = createRetentionRunStore(createNexusDb(workerPool));
  const retentionBlobs: RetentionBlobPort = {
    remove: (storageKey) => blobStore.removeStrict(storageKey),
  };
  runner = new RetentionRunner(runStore, retentionBlobs, {
    ownerId: 'f57-test',
    leaseMs: 0,
    policy: { rawBlobRetentionDays: 30, diagnosticRetentionDays: 30 },
  });
  service = new RetentionService(runStore);
  holds = new RetentionHoldService(createRetentionHoldStore(db));
  storageStatus = new DiskUsageService(
    createStorageStatusStore(db),
    { rawBlobRetentionDays: 30, diagnosticRetentionDays: 30 },
    1000 * 1000 * 1000,
  );
  downloads = new DocumentIntakeService(createDocumentStore(db), blobStore, {
    blobAdmissionBytes: 1_000_000,
  });
});

afterAll(async () => {
  await workerPool?.end();
  await apiPool?.end();
  await superuser?.end();
  if (blobRoot !== '') {
    rmSync(blobRoot, { recursive: true, force: true });
  }
});

describe('F57 reference-safe retention', () => {
  it('tombstones only an expired eligible blob, preserves its hash and provenance, and does not repeat', async () => {
    const scenario = await createScenario({ withCase: false });
    const evidenceId = randomUUID();
    await superuser.query(
      `INSERT INTO nexus.evidence
         (id, sandbox_id, case_id, kind, source_status, source_system, source_type,
          source_id, source_version, source_sandbox_id, content_hash, locator,
          captured_facts, missing_reason, captured_at)
       VALUES ($1, $2, NULL, 'document_page', 'available', 'nexus',
               'document_version', $3, 1, $2, $4, NULL, '{}'::jsonb, NULL,
               clock_timestamp())`,
      [evidenceId, SANDBOX_ID, scenario.documentVersionId, scenario.sha256],
    );
    const dry = await executeRun('dry_run');
    expect(dry.candidates).toBeGreaterThanOrEqual(1);

    const before = await usedBytes();
    const run = await executeRun('execute');
    expect(run.tombstoned).toBeGreaterThanOrEqual(1);
    expect(run.blobsDeleted).toBeGreaterThanOrEqual(1);
    expect(await blobState(scenario.blobId)).toBe('deleted');
    expect(existsSync(scenario.filePath)).toBe(false);
    expect(await usedBytes()).toBe(before - scenario.sizeBytes);
    const tombstone = await superuser.query<{
      sha256: string;
      size_bytes: string;
      deleted_at: Date | null;
    }>(
      'SELECT sha256, size_bytes::text, deleted_at FROM nexus.retention_tombstones WHERE blob_id = $1',
      [scenario.blobId],
    );
    expect(tombstone.rows[0]).toMatchObject({
      sha256: scenario.sha256,
      size_bytes: String(scenario.sizeBytes),
    });
    expect(tombstone.rows[0]?.deleted_at).not.toBeNull();
    const evidence = await superuser.query(
      'SELECT id FROM nexus.evidence WHERE id = $1',
      [evidenceId],
    );
    expect(evidence.rows).toHaveLength(1);
    const version = await superuser.query(
      'SELECT id FROM nexus.document_versions WHERE id = $1',
      [scenario.documentVersionId],
    );
    expect(version.rows).toHaveLength(1);
    await expect(downloads.download(scenario.documentId)).rejects.toBeInstanceOf(
      DocumentSourceExpiredError,
    );

    const afterFirst = await usedBytes();
    const repeated = await executeRun('execute');
    expect(repeated.candidates).toBe(0);
    expect(await usedBytes()).toBe(afterFirst);
  });

  it('rechecks eligibility inside the tombstone transaction when a hold appears late', async () => {
    const scenario = await createScenario({ withCase: false });
    const store = createRetentionRunStore(createNexusDb(workerPool));
    const cutoff = '2100-01-01T00:00:00.000Z';
    const candidate = (
      await store.listExpiredBlobCandidates(cutoff, 100)
    ).find((entry) => entry.blobId === scenario.blobId);
    if (!candidate) {
      throw new Error('The test blob was not selected as an eligible candidate');
    }
    const run = await service.request({
      idempotencyKey: randomUUID(),
      mode: 'execute',
      batchSize: 50,
      actorId: 'f57-recheck',
    });
    await holds.create({
      subjectType: 'blob',
      subjectId: scenario.blobId,
      reason: 'created after candidate selection',
      createdBy: 'f57-recheck',
    });
    try {
      const recorded = await store.recordTombstone(
        run.id,
        candidate,
        cutoff,
      );
      expect(recorded.eligible).toBe(false);
      expect(recorded.inserted).toBe(false);
      expect(await blobState(scenario.blobId)).toBe('available');
    } finally {
      await superuser.query(
        `DELETE FROM nexus.retention_holds WHERE subject_id = $1`,
        [scenario.blobId],
      );
      await superuser.query(
        `DELETE FROM nexus.retention_runs WHERE id = $1`,
        [run.id],
      );
      await superuser.query(
        `DELETE FROM nexus.document_versions WHERE blob_id = $1`,
        [scenario.blobId],
      );
      await superuser.query(
        `DELETE FROM nexus.documents WHERE id = $1`,
        [scenario.documentId],
      );
      await superuser.query(
        `DELETE FROM nexus.blobs WHERE id = $1`,
        [scenario.blobId],
      );
      await adjustUsedBytes(-scenario.sizeBytes);
    }
  });

  it('rechecks holds and finalizes a tombstone on the deletion-lock connection', async () => {
    const scenarios: DocScenario[] = [];
    let runId: string | null = null;
    let blockedTombstoneId: string | null = null;
    let allowedTombstoneId: string | null = null;
    let allowedFinalized = false;
    try {
      const blocked = await createScenario({ withCase: false });
      scenarios.push(blocked);
      const allowed = await createScenario({ withCase: false });
      scenarios.push(allowed);
      const store = createRetentionRunStore(createNexusDb(workerPool));
      const acquireLock = store.acquireDeletionLock?.bind(store);
      if (!acquireLock) {
        throw new Error('The retention store does not expose a deletion lock');
      }
      const cutoff = '2100-01-01T00:00:00.000Z';
      const candidates = await store.listExpiredBlobCandidates(cutoff, 100);
      const blockedCandidate = candidates.find(
        (entry) => entry.blobId === blocked.blobId,
      );
      const allowedCandidate = candidates.find(
        (entry) => entry.blobId === allowed.blobId,
      );
      if (!blockedCandidate || !allowedCandidate) {
        throw new Error(
          'The test blobs were not selected as eligible candidates',
        );
      }
      const run = await service.request({
        idempotencyKey: randomUUID(),
        mode: 'execute',
        batchSize: 50,
        actorId: 'f57-lock',
      });
      runId = run.id;
      const blockedTombstone = await store.recordTombstone(
        run.id,
        blockedCandidate,
        cutoff,
      );
      blockedTombstoneId = blockedTombstone.tombstoneId;
      const allowedTombstone = await store.recordTombstone(
        run.id,
        allowedCandidate,
        cutoff,
      );
      allowedTombstoneId = allowedTombstone.tombstoneId;
      if (!blockedTombstoneId || !allowedTombstoneId) {
        throw new Error('The test tombstones were not created');
      }
      await holds.create({
        subjectType: 'blob',
        subjectId: blocked.blobId,
        reason: 'late lock hold',
        createdBy: 'f57-lock',
      });
      const blockedLock = await acquireLock(SANDBOX_ID);
      try {
        expect(await blockedLock.isAllowed(blocked.blobId)).toBe(false);
        await blockedLock.markAttempt(blockedTombstoneId);
      } finally {
        await blockedLock.release();
      }
      const attempt = await superuser.query<{
        attempt_count: number;
        last_attempt_at: Date | null;
      }>(
        `SELECT attempt_count, last_attempt_at
         FROM nexus.retention_tombstones WHERE id = $1`,
        [blockedTombstoneId],
      );
      expect(attempt.rows[0]?.attempt_count).toBeGreaterThan(0);
      expect(attempt.rows[0]?.last_attempt_at).not.toBeNull();

      const usedBefore = await usedBytes();
      const allowedLock = await acquireLock(SANDBOX_ID);
      try {
        expect(await allowedLock.isAllowed(allowed.blobId)).toBe(true);
        const finalized = await allowedLock.finalizeTombstone(
          allowedTombstoneId,
        );
        expect(finalized.alreadyDeleted).toBe(false);
      } finally {
        await allowedLock.release();
      }
      allowedFinalized = true;
      expect(await usedBytes()).toBe(usedBefore - allowed.sizeBytes);
    } finally {
      if (scenarios[0]) {
        await superuser.query(
          `DELETE FROM nexus.retention_holds WHERE subject_id = $1`,
          [scenarios[0].blobId],
        );
      }
      if (blockedTombstoneId !== null || allowedTombstoneId !== null) {
        await superuser.query(
          `DELETE FROM nexus.retention_tombstones WHERE id = ANY($1::uuid[])`,
          [
            [
              blockedTombstoneId ?? '00000000-0000-4000-8000-000000000000',
              allowedTombstoneId ?? '00000000-0000-4000-8000-000000000000',
            ],
          ],
        );
      }
      if (runId !== null) {
        await superuser.query(`DELETE FROM nexus.retention_runs WHERE id = $1`, [
          runId,
        ]);
      }
      for (const scenario of scenarios) {
        await superuser.query(
          `DELETE FROM nexus.document_versions WHERE blob_id = $1`,
          [scenario.blobId],
        );
        await superuser.query(`DELETE FROM nexus.documents WHERE id = $1`, [
          scenario.documentId,
        ]);
        await superuser.query(`DELETE FROM nexus.blobs WHERE id = $1`, [
          scenario.blobId,
        ]);
      }
      const createdBytes = scenarios.reduce(
        (total, scenario) => total + scenario.sizeBytes,
        0,
      );
      const blockedBytes = scenarios[0]?.sizeBytes ?? 0;
      await adjustUsedBytes(
        allowedFinalized ? -blockedBytes : -createdBytes,
      );
    }
  });

  it('holds open cases, unknown executions, active holds and unprocessed documents', async () => {
    const openCase = await createScenario({ caseStatus: 'investigating' });
    const unknownCase = await createScenario({ caseStatus: 'resolved' });
    const heldBlob = await createScenario({ withCase: false });
    const unprocessed = await createScenario({
      withCase: false,
      documentStatus: 'needs_review',
    });

    await superuser.query('SET session_replication_role = replica');
    await superuser.query(
      `INSERT INTO nexus.action_executions
         (id, sandbox_id, case_id, proposal_id, action_revision_id, item_id,
          command_kind, execution_key, plan_hash, item_hash, state,
          authorization_basis, attempt_count, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'enterprise.message_customer',
               $7, $8, $9, 'unknown', 'human', 1, clock_timestamp(), clock_timestamp())`,
      [
        randomUUID(),
        SANDBOX_ID,
        unknownCase.caseId,
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        'a'.repeat(64),
        'b'.repeat(64),
      ],
    );
    await superuser.query('SET session_replication_role = origin');

    const hold = await holds.create({
      subjectType: 'blob',
      subjectId: heldBlob.blobId,
      reason: 'evidence legal hold',
      createdBy: 'f57.admin',
    });

    const dry = await executeRun('dry_run');
    expect(dry.candidates).toBeGreaterThanOrEqual(0);
    await executeRun('execute');

    expect(await blobState(openCase.blobId)).toBe('available');
    expect(await blobState(unknownCase.blobId)).toBe('available');
    expect(await blobState(heldBlob.blobId)).toBe('available');
    expect(await blobState(unprocessed.blobId)).toBe('available');

    await superuser.query(
      "UPDATE nexus.cases SET status = 'resolved', version = version + 1 WHERE id = $1",
      [openCase.caseId],
    );
    await superuser.query(
      "DELETE FROM nexus.action_executions WHERE case_id = $1 AND state = 'unknown'",
      [unknownCase.caseId],
    );
    await holds.release(hold.id);
    await superuser.query(
      "UPDATE nexus.documents SET status = 'ready', version = version + 1 WHERE id = $1",
      [unprocessed.documentId],
    );

    const eligible = await executeRun('dry_run');
    expect(eligible.candidates).toBeGreaterThanOrEqual(4);
    const executed = await executeRun('execute');
    expect(executed.blobsDeleted).toBeGreaterThanOrEqual(4);
    expect(await blobState(openCase.blobId)).toBe('deleted');
    expect(await blobState(unknownCase.blobId)).toBe('deleted');
    expect(await blobState(heldBlob.blobId)).toBe('deleted');
    expect(await blobState(unprocessed.blobId)).toBe('deleted');
  });

  it('finishes a tombstone whose blob deletion crashed, exactly once', async () => {
    // Clear any eligible leftovers so the byte assertion isolates this tombstone.
    await executeRun('execute');
    const scenario = await createScenario({ withCase: false });
    const tombstoneId = randomUUID();
    await superuser.query(
      `INSERT INTO nexus.retention_tombstones
         (id, run_id, sandbox_id, blob_id, document_version_id, storage_key,
          sha256, size_bytes, reason, tombstoned_at, deleted_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'expired_raw_blob',
               clock_timestamp(), NULL)`,
      [
        tombstoneId,
        randomUUID(),
        SANDBOX_ID,
        scenario.blobId,
        scenario.documentVersionId,
        scenario.storageKey,
        scenario.sha256,
        scenario.sizeBytes,
      ],
    );
    await superuser.query("UPDATE nexus.blobs SET state = 'deleted' WHERE id = $1", [
      scenario.blobId,
    ]);
    const before = await usedBytes();
    const run = await executeRun('execute');
    expect(run.blobsDeleted).toBeGreaterThanOrEqual(1);
    expect(existsSync(scenario.filePath)).toBe(false);
    expect(await usedBytes()).toBe(before - scenario.sizeBytes);
    const repeat = await executeRun('execute');
    expect(repeat.candidates).toBe(0);
    expect(await usedBytes()).toBe(before - scenario.sizeBytes);
  });

  it('rejects path traversal and denies deletion of audit, approval and spend rows', async () => {
    await expect(blobStore.remove('../../etc/passwd')).rejects.toThrow(
      'Invalid blob storage identifier',
    );
    const worker = new PgClient(
      pgConfig(
        requiredEnv('NEXUS_TEST_NEXUS_WORKER_USER'),
        requiredEnv('NEXUS_TEST_NEXUS_WORKER_PASSWORD'),
      ),
    );
    await worker.connect();
    try {
      for (const table of [
        'nexus.audit_events',
        'nexus.approval_decisions',
        'nexus.action_execution_receipts',
        'nexus.model_calls',
      ]) {
        await expect(
          worker.query(`DELETE FROM ${table} WHERE true`),
        ).rejects.toMatchObject({ code: '42501' });
      }
    } finally {
      await worker.end();
    }
  });

  it('cleans expired diagnostics while preserving traces linked to non-terminal runs', async () => {
    const oldTrace = randomUUID();
    const linkedTrace = randomUUID();
    const runId = randomUUID();
    await superuser.query(
      `INSERT INTO nexus.trace_events
         (id, sandbox_id, run_id, sequence, level, event, data, created_at)
       VALUES
         ($1, $2, NULL, 900001, 'info', 'retention.old', '{}'::jsonb,
          clock_timestamp() - interval '40 days'),
         ($3, $2, $4, 900002, 'info', 'retention.linked', '{}'::jsonb,
          clock_timestamp() - interval '40 days')`,
      [oldTrace, SANDBOX_ID, linkedTrace, runId],
    );
    await superuser.query('SET session_replication_role = replica');
    await superuser.query(
      `INSERT INTO nexus.workflow_runs
         (id, sandbox_id, case_id, inbox_id, trigger_event_id, trigger_event_type,
          definition_name, definition_version, status, ingress, ingress_hash,
          effective_at, wait_reason, policy_revision, model_revision, config_revision,
          prompt_revision, active_ms_limit, active_ms_used, deadline_at,
          cancel_requested, resume_cause, cancel_cause, partial_effects, last_error,
          version, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'nexus.case.created.v1', 'f57-test', 'v1',
               'running', '{}'::jsonb, $6, clock_timestamp(), NULL, 'test', 'none',
               'test', NULL, 300000, 0, clock_timestamp() + interval '1 hour', false,
               NULL, NULL, '[]'::jsonb, NULL, 0, clock_timestamp(), clock_timestamp())`,
      [runId, SANDBOX_ID, randomUUID(), randomUUID(), randomUUID(), 'c'.repeat(64)],
    );
    await superuser.query('SET session_replication_role = origin');

    const run = await executeRun('execute');
    expect(run.diagnosticsDeleted).toBeGreaterThanOrEqual(1);
    expect(
      (await superuser.query('SELECT id FROM nexus.trace_events WHERE id = $1', [oldTrace])).rows,
    ).toHaveLength(0);
    expect(
      (await superuser.query('SELECT id FROM nexus.trace_events WHERE id = $1', [linkedTrace])).rows,
    ).toHaveLength(1);
  });

  it('holds a blob whose case has a non-terminal workflow run (active plan)', async () => {
    await executeRun('execute');
    const scenario = await createScenario({ caseStatus: 'resolved' });
    const runId = randomUUID();
    await superuser.query('SET session_replication_role = replica');
    await superuser.query(
      `INSERT INTO nexus.workflow_runs
         (id, sandbox_id, case_id, inbox_id, trigger_event_id, trigger_event_type,
          definition_name, definition_version, status, ingress, ingress_hash,
          effective_at, wait_reason, policy_revision, model_revision, config_revision,
          prompt_revision, active_ms_limit, active_ms_used, deadline_at,
          cancel_requested, resume_cause, cancel_cause, partial_effects, last_error,
          version, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'nexus.case.created.v1', 'f57-active', 'v1',
               'queued', '{}'::jsonb, $6, clock_timestamp(), NULL, 'test', 'none',
               'test', NULL, 300000, 0, clock_timestamp() + interval '1 hour', false,
               NULL, NULL, '[]'::jsonb, NULL, 0, clock_timestamp(), clock_timestamp())`,
      [runId, SANDBOX_ID, scenario.caseId, randomUUID(), randomUUID(), 'd'.repeat(64)],
    );
    await superuser.query('SET session_replication_role = origin');

    await executeRun('execute');
    expect(await blobState(scenario.blobId)).toBe('available');

    await superuser.query(
      "UPDATE nexus.workflow_runs SET status = 'cancelled', version = version + 1 WHERE id = $1",
      [runId],
    );
    await executeRun('execute');
    expect(await blobState(scenario.blobId)).toBe('deleted');
  });

  it('honors sandbox, document and case retention holds', async () => {
    await executeRun('execute');
    const documentHold = await createScenario({ caseStatus: 'resolved' });
    const caseHold = await createScenario({ caseStatus: 'resolved' });
    const sandboxHold = await createScenario({ withCase: false });
    const docHold = await holds.create({
      subjectType: 'document',
      subjectId: documentHold.documentId,
      reason: 'document review hold',
      createdBy: 'f57.admin',
    });
    const linkedCaseHold = await holds.create({
      subjectType: 'case',
      subjectId: caseHold.caseId!,
      reason: 'case hold',
      createdBy: 'f57.admin',
    });
    const ownerHold = await holds.create({
      subjectType: 'sandbox',
      subjectId: SANDBOX_ID,
      reason: 'sandbox hold',
      createdBy: 'f57.admin',
    });

    await executeRun('execute');
    expect(await blobState(documentHold.blobId)).toBe('available');
    expect(await blobState(caseHold.blobId)).toBe('available');
    expect(await blobState(sandboxHold.blobId)).toBe('available');

    await holds.release(docHold.id);
    await holds.release(linkedCaseHold.id);
    await holds.release(ownerHold.id);
    await executeRun('execute');
    expect(await blobState(documentHold.blobId)).toBe('deleted');
    expect(await blobState(caseHold.blobId)).toBe('deleted');
    expect(await blobState(sandboxHold.blobId)).toBe('deleted');
  });

  it('continues the batch when one blob cannot be unlinked and keeps its bytes counted', async () => {
    await executeRun('execute');
    const scenario = await createScenario({ withCase: false });
    const other = await createScenario({ withCase: false });
    rmSync(scenario.filePath, { force: true });
    mkdirSync(scenario.filePath);
    writeFileSync(path.join(scenario.filePath, 'inner'), 'still here');
    const before = await usedBytes();
    const completed = await executeRun('execute');
    expect(completed.state).toBe('completed');
    expect(completed.receipt['failedDeletions']).toBe(1);
    expect(await blobState(other.blobId)).toBe('deleted');
    expect(await usedBytes()).toBe(before - other.sizeBytes);
    const tombstone = await superuser.query<{ deleted_at: Date | null }>(
      'SELECT deleted_at FROM nexus.retention_tombstones WHERE blob_id = $1',
      [scenario.blobId],
    );
    expect(tombstone.rows[0]?.deleted_at).toBeNull();

    rmSync(scenario.filePath, { recursive: true, force: true });
    const retried = await executeRun('execute');
    expect(retried.state).toBe('completed');
    expect(await usedBytes()).toBe(before - other.sizeBytes - scenario.sizeBytes);
    expect(await blobState(scenario.blobId)).toBe('deleted');
  });

  it('validates the admin storage controller contract and fails closed without its bundle', async () => {
    const { StorageController } = await import(
      '../../apps/api/src/admin/storage-controller.js'
    );
    const controller = new StorageController({
      disk: storageStatus,
      retention: service,
      holds,
    });
    const request = { auth: { userId: 'f57.admin' } } as never;
    await expect(controller.status()).resolves.toHaveProperty('status.usedBytes');
    await expect(controller.createHold(request, { subjectType: 'blob' })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
    await expect(
      controller.requestRun(request, randomUUID(), { mode: 'unknown' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(controller.readRun(randomUUID())).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(controller.releaseHold(randomUUID())).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    const unavailable = new StorageController(null);
    await expect(unavailable.status()).rejects.toMatchObject({
      code: 'DEPENDENCY_UNAVAILABLE',
    });
  });

  it('caps one run at a single total record budget across tombstones, candidates and diagnostics', async () => {
    await executeRun('execute');
    await createScenario({ withCase: false });
    await createScenario({ withCase: false });
    await createScenario({ withCase: false });
    const run = await executeRun('execute', 2);
    expect(run.state).toBe('completed');
    expect(run.receipt['batchSize']).toBe(2);
    const attempted =
      Number(run.receipt['recoveredTombstones'] ?? 0) +
      Number(run.receipt['candidateBlobs'] ?? 0) +
      Number(run.receipt['diagnosticsDeleted'] ?? 0);
    expect(attempted).toBeLessThanOrEqual(2);
    expect(Number(run.receipt['candidateBlobs'] ?? 0)).toBeGreaterThan(0);
    await executeRun('execute');
  });

  it('keeps reclaiming new candidates while an older tombstone stays undeletable', async () => {
    await executeRun('execute');
    const stuck = await createScenario({ withCase: false });
    const good = await createScenario({ withCase: false });
    rmSync(stuck.filePath, { force: true });
    mkdirSync(stuck.filePath);
    writeFileSync(path.join(stuck.filePath, 'inner'), 'stuck');

    const first = await executeRun('execute', 2);
    expect(first.state).toBe('completed');
    expect(first.receipt['failedDeletions']).toBe(1);
    expect(await blobState(good.blobId)).toBe('available');

    const second = await executeRun('execute', 2);
    expect(second.state).toBe('completed');
    expect(await blobState(good.blobId)).toBe('deleted');
    const stuckTombstone = await superuser.query<{ attempt_count: number }>(
      'SELECT attempt_count FROM nexus.retention_tombstones WHERE blob_id = $1',
      [stuck.blobId],
    );
    expect(stuckTombstone.rows[0]?.attempt_count).toBeGreaterThanOrEqual(2);

    rmSync(stuck.filePath, { recursive: true, force: true });
    await executeRun('execute');
    expect(await blobState(stuck.blobId)).toBe('deleted');
  });

  it('reclaims a candidate at batchSize 1 and keeps candidate throughput with a stuck tombstone', async () => {
    await executeRun('execute');
    const stuck = await createScenario({ withCase: false });
    rmSync(stuck.filePath, { force: true });
    mkdirSync(stuck.filePath);
    writeFileSync(path.join(stuck.filePath, 'inner'), 'stuck');

    const firstCandidate = await createScenario({ withCase: false });
    const smallFirst = await executeRun('execute', 1);
    expect(smallFirst.receipt['recoveredTombstones']).toBe(0);
    expect(smallFirst.receipt['failedDeletions']).toBe(1);
    const smallSecond = await executeRun('execute', 1);
    expect(smallSecond.receipt['recoveredTombstones']).toBe(0);
    expect(await blobState(firstCandidate.blobId)).toBe('deleted');

    const backlog = await Promise.all([
      createScenario({ withCase: false }),
      createScenario({ withCase: false }),
      createScenario({ withCase: false }),
    ]);
    const throughput = await executeRun('execute', 5);
    expect(throughput.receipt['candidateBlobs']).toBe(3);
    expect(throughput.receipt['blobsDeleted']).toBe(3);
    for (const scenario of backlog) {
      expect(await blobState(scenario.blobId)).toBe('deleted');
    }

    rmSync(stuck.filePath, { recursive: true, force: true });
    await executeRun('execute');
    expect(await blobState(stuck.blobId)).toBe('deleted');
  });

  it('reports the admission cap, used bytes, tombstones and holds without deleting anything on status', async () => {
    const status = await storageStatus.status();
    expect(status.admissionCapBytes).toBe(1_000_000_000);
    expect(status.rawBlobRetentionDays).toBe(30);
    expect(status.tombstoneCount).toBeGreaterThanOrEqual(1);
    expect(status.usedBytes).toBeGreaterThanOrEqual(0);
    expect(Array.isArray(status.latestRuns)).toBe(true);
  });
});
