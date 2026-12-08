import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import {
  ExecutionContextSchema,
  KnowledgeIndexBatchSchema,
  KnowledgeIndexJobConflictError,
  KnowledgeQueryJobSchema,
  KnowledgeSearchResponseSchema,
  type ExecutionContext,
  type KnowledgeDocumentKind,
  type KnowledgeIndexBatch,
  type KnowledgeQueryJob,
} from '@nexus/contracts';
import type { NexusDb } from '../connection.js';
import type {
  KnowledgeIndexBatchClaim,
  KnowledgeIndexBatchStore,
} from '@nexus/application/knowledge/index-batches';
import type {
  KnowledgeQueryJobRecord,
  KnowledgeQueryJobStore,
} from '@nexus/application/knowledge/query-jobs';
import type { KnowledgeAdmissionRecord } from '@nexus/application/knowledge/operations';

interface AdmissionRow {
  id: string;
  sandbox_id: string;
  operation_kind: string;
  mode: string;
  state: string;
  max_microusd: string;
  input_hash: string;
  provenance: string;
  config_revision_id: string | null;
  config_revision: string;
  config_hash: string;
  config_content: unknown;
  prompt_hashes: unknown;
  price_identity: string;
  config_expires_at: Date | string | null;
  admitted_at: Date | string | null;
  expires_at: Date | string;
}

interface BatchRow {
  id: string;
  sandbox_id: string;
  admission_id: string;
  budget_account_id: string | null;
  mode: string;
  state: string;
  rebuild: boolean;
  max_microusd: string;
  identity_space: string;
  identity_model: string;
  identity_dimensions: number;
  document_ids: unknown;
  embedded_chunks: number;
  activated: boolean;
  execution_context: unknown;
  input_hash: string;
  idempotency_key: string;
  attempt_count: number;
  max_attempts: number;
  error_class: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  finished_at: Date | string | null;
}

interface QueryRow {
  id: string;
  sandbox_id: string;
  admission_id: string;
  budget_account_id: string | null;
  mode: string;
  state: string;
  max_microusd: string;
  query_text: string;
  query_limit: number;
  policy_id: string | null;
  document_kind: string | null;
  effective_at: Date | string | null;
  result: unknown;
  execution_context: unknown;
  input_hash: string;
  idempotency_key: string;
  attempt_count: number;
  max_attempts: number;
  error_class: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  finished_at: Date | string | null;
}

function asRows<T>(result: { rows: unknown[] }): T[] {
  return result.rows as T[];
}

function iso(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function nullableIso(value: Date | string | null): string | null {
  return value === null ? null : iso(value);
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function mapAdmission(row: AdmissionRow): KnowledgeAdmissionRecord {
  return {
    admissionId: row.id,
    sandboxId: row.sandbox_id,
    operationKind: row.operation_kind as KnowledgeAdmissionRecord['operationKind'],
    mode: row.mode as KnowledgeAdmissionRecord['mode'],
    state: row.state,
    maxMicrousd: row.max_microusd,
    inputHash: row.input_hash,
    provenance: row.provenance,
    admittedAt: iso(row.admitted_at ?? new Date(0)),
    expiresAt: iso(row.expires_at),
    config: {
      revisionId: row.config_revision_id,
      configRevision: row.config_revision,
      configHash: row.config_hash,
      configContent: record(row.config_content),
      promptHashes: stringArray(row.prompt_hashes),
      priceIdentity: row.price_identity,
      expiresAt: nullableIso(row.config_expires_at),
    },
  };
}

function mapBatch(row: BatchRow): KnowledgeIndexBatch {
  return KnowledgeIndexBatchSchema.parse({
    id: row.id,
    sandboxId: row.sandbox_id,
    admissionId: row.admission_id,
    mode: row.mode,
    state: row.state,
    rebuild: row.rebuild,
    maxMicrousd: row.max_microusd,
    identity: {
      space: row.identity_space,
      model: row.identity_model,
      dimensions: row.identity_dimensions,
    },
    documentIds: stringArray(row.document_ids),
    embeddedChunks: row.embedded_chunks,
    activated: row.activated,
    attemptCount: row.attempt_count,
    maxAttempts: row.max_attempts,
    errorClass: row.error_class,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    finishedAt: nullableIso(row.finished_at),
  });
}

function mapQueryJob(row: QueryRow): KnowledgeQueryJob {
  return KnowledgeQueryJobSchema.parse({
    id: row.id,
    sandboxId: row.sandbox_id,
    admissionId: row.admission_id,
    mode: row.mode,
    state: row.state,
    limit: row.query_limit,
    result:
      row.result === null
        ? null
        : KnowledgeSearchResponseSchema.parse(row.result),
    errorClass: row.error_class,
    attemptCount: row.attempt_count,
    maxAttempts: row.max_attempts,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    finishedAt: nullableIso(row.finished_at),
  });
}

async function resolveActiveSandboxId(db: NexusDb): Promise<string | null> {
  const rows = asRows<{ sandbox_id: string }>(
    await db.execute(sql`
      SELECT sandbox_id FROM nexus.active_sandbox LIMIT 1
    `),
  );
  return rows[0]?.sandbox_id ?? null;
}

async function findAdmission(
  db: NexusDb,
  sandboxId: string,
  admissionId: string,
): Promise<KnowledgeAdmissionRecord | null> {
  const rows = asRows<AdmissionRow>(
    await db.execute(sql`
      SELECT id, sandbox_id, operation_kind, mode, state,
             max_microusd::text AS max_microusd, input_hash, provenance,
             config_revision_id, config_revision, config_hash, config_content,
             prompt_hashes, price_identity, config_expires_at,
             admitted_at, expires_at
      FROM nexus.operation_admissions
      WHERE sandbox_id = ${sandboxId} AND id = ${admissionId}
      LIMIT 1
    `),
  );
  return rows[0] ? mapAdmission(rows[0]) : null;
}

export function createKnowledgeIndexBatchStore(
  db: NexusDb,
): KnowledgeIndexBatchStore {
  return {
    resolveActiveSandboxId: () => resolveActiveSandboxId(db),

    findAdmission: (sandboxId, admissionId) =>
      findAdmission(db, sandboxId, admissionId),

    async publishedDocumentIds(sandboxId, requested) {
      const rows = asRows<{ id: string }>(
        await db.execute(sql`
          SELECT DISTINCT d.id
          FROM nexus.knowledge_documents AS d
          JOIN nexus.knowledge_versions AS v
            ON v.sandbox_id = d.sandbox_id AND v.document_id = d.id
          WHERE d.sandbox_id = ${sandboxId}
            AND v.state = 'published'
          ORDER BY d.id ASC
        `),
      );
      const published = rows.map((row) => row.id);
      if (requested === undefined) {
        return { documentIds: published, missing: [] };
      }
      const known = new Set(published);
      return {
        documentIds: [...new Set(requested)],
        missing: [...new Set(requested)].filter((id) => !known.has(id)),
      };
    },

    async latestBatch(sandboxId) {
      const rows = asRows<BatchRow>(
        await db.execute(sql`
          SELECT * FROM nexus.knowledge_index_batches
          WHERE sandbox_id = ${sandboxId}
          ORDER BY created_at DESC
          LIMIT 1
        `),
      );
      return rows[0] ? mapBatch(rows[0]) : null;
    },

    async createBatch(input) {
      return db.transaction(async (tx) => {
        await tx.execute(sql`
          SELECT 1 FROM nexus.operation_admissions
          WHERE id = ${input.admission.admissionId}
          FOR UPDATE
        `);
        const existingByAdmission = asRows<BatchRow>(
          await tx.execute(sql`
            SELECT * FROM nexus.knowledge_index_batches
            WHERE sandbox_id = ${input.sandboxId}
              AND admission_id = ${input.admission.admissionId}
            LIMIT 1
          `),
        );
        if (existingByAdmission[0]) {
          if (existingByAdmission[0].input_hash !== input.inputHash) {
            throw new KnowledgeIndexJobConflictError(
              'ADMISSION_ALREADY_USED',
              'The execution admission was already used for a different indexing request',
            );
          }
          return { batch: mapBatch(existingByAdmission[0]), idempotent: true };
        }
        const existingByKey = asRows<BatchRow>(
          await tx.execute(sql`
            SELECT * FROM nexus.knowledge_index_batches
            WHERE sandbox_id = ${input.sandboxId}
              AND idempotency_key = ${input.idempotencyKey}
            LIMIT 1
          `),
        );
        if (existingByKey[0]) {
          if (existingByKey[0].input_hash !== input.inputHash) {
            throw new KnowledgeIndexJobConflictError(
              'IDEMPOTENCY_MISMATCH',
              'The idempotency key was already used for a different indexing request',
            );
          }
          return { batch: mapBatch(existingByKey[0]), idempotent: true };
        }
        const active = asRows<{ id: string }>(
          await tx.execute(sql`
            SELECT id FROM nexus.knowledge_index_batches
            WHERE sandbox_id = ${input.sandboxId}
              AND state IN ('queued','running')
            LIMIT 1
          `),
        );
        if (active[0]) {
          throw new KnowledgeIndexJobConflictError(
            'DUPLICATE_BATCH',
            'An indexing batch is already queued or running for this sandbox',
          );
        }
        let row: BatchRow | undefined;
        try {
          row = asRows<BatchRow>(
            await tx.execute(sql`
              INSERT INTO nexus.knowledge_index_batches (
                id, sandbox_id, admission_id, mode, state, rebuild,
                max_microusd, identity_space, identity_model,
                identity_dimensions, document_ids, execution_context,
                input_hash, idempotency_key, attempt_count, max_attempts,
                created_at, updated_at
              ) VALUES (
                ${randomUUID()}, ${input.sandboxId}, ${input.admission.admissionId},
                ${input.admission.mode}, 'queued', ${input.rebuild},
                ${input.admission.maxMicrousd}::bigint,
                ${input.identity.space}, ${input.identity.model},
                ${input.identity.dimensions},
                ${JSON.stringify(input.documentIds)}::jsonb,
                ${JSON.stringify(input.executionContext)}::jsonb,
                ${input.inputHash}, ${input.idempotencyKey}, 0, 3,
                clock_timestamp(), clock_timestamp()
              )
              RETURNING *
            `),
          )[0];
        } catch (error) {
          const message = error instanceof Error ? error.message : '';
          if (message.includes('active_key')) {
            throw new KnowledgeIndexJobConflictError(
              'DUPLICATE_BATCH',
              'An indexing batch is already queued or running for this sandbox',
            );
          }
          if (message.includes('idempotency_key')) {
            throw new KnowledgeIndexJobConflictError(
              'IDEMPOTENCY_MISMATCH',
              'The idempotency key was already used for a different indexing request',
            );
          }
          throw error;
        }
        if (row === undefined) {
          throw new Error('The indexing batch was not stored');
        }
        return { batch: mapBatch(row), idempotent: false };
      });
    },

    async claimNext(ownerId, leaseMs) {
      return db.transaction(async (tx) => {
        await tx.execute(sql`
          UPDATE nexus.knowledge_index_batches
          SET state = 'failed', error_class = 'LEASE_EXPIRED',
              finished_at = clock_timestamp(), updated_at = clock_timestamp()
          WHERE state = 'running'
            AND lease_expires_at < clock_timestamp()
            AND attempt_count >= max_attempts
        `);
        const rows = asRows<BatchRow>(
          await tx.execute(sql`
            UPDATE nexus.knowledge_index_batches
            SET state = 'running', lease_owner = ${ownerId},
                lease_expires_at = clock_timestamp() + (${leaseMs} * interval '1 millisecond'),
                attempt_count = attempt_count + 1,
                updated_at = clock_timestamp()
            WHERE id = (
              SELECT id FROM nexus.knowledge_index_batches
              WHERE (state = 'queued' OR (state = 'running' AND lease_expires_at < clock_timestamp()))
                AND attempt_count < max_attempts
              ORDER BY created_at
              FOR UPDATE SKIP LOCKED
              LIMIT 1
            )
            RETURNING *
          `),
        );
        const row = rows[0];
        if (!row) {
          return null;
        }
        const batch = mapBatch(row);
        const executionContext: ExecutionContext = ExecutionContextSchema.parse(
          row.execution_context,
        );
        return { batch, executionContext } satisfies KnowledgeIndexBatchClaim;
      });
    },

    async prepareRebuild(claim, ownerId) {
      return db.transaction(async (tx) => {
        const batchRows = asRows<{ target_generation: number | null }>(
          await tx.execute(sql`
            SELECT target_generation FROM nexus.knowledge_index_batches
            WHERE id = ${claim.batch.id} AND lease_owner = ${ownerId}
              AND state = 'running'
            FOR UPDATE
          `),
        );
        const batch = batchRows[0];
        if (!batch) {
          throw new Error('The indexing rebuild claim is no longer owned');
        }
        if (batch.target_generation !== null) {
          return batch.target_generation;
        }
        const states = asRows<{
          active_generation: number | null;
          building_generation: number | null;
        }>(
          await tx.execute(sql`
            SELECT active_generation, building_generation
            FROM nexus.knowledge_index_state
            WHERE sandbox_id = ${claim.batch.sandboxId}
            FOR UPDATE
          `),
        );
        const generation =
          Math.max(
            states[0]?.active_generation ?? 0,
            states[0]?.building_generation ?? 0,
          ) + 1;
        await tx.execute(sql`
          INSERT INTO nexus.knowledge_index_state (
            sandbox_id, active_generation, active_space, active_model,
            active_dimensions, building_generation, building_space,
            building_model, building_dimensions, updated_at
          ) VALUES (
            ${claim.batch.sandboxId}, NULL, NULL, NULL, NULL,
            ${generation}, ${claim.batch.identity.space},
            ${claim.batch.identity.model}, ${claim.batch.identity.dimensions},
            clock_timestamp()
          )
          ON CONFLICT (sandbox_id) DO UPDATE SET
            building_generation = EXCLUDED.building_generation,
            building_space = EXCLUDED.building_space,
            building_model = EXCLUDED.building_model,
            building_dimensions = EXCLUDED.building_dimensions,
            updated_at = clock_timestamp()
        `);
        await tx.execute(sql`
          UPDATE nexus.knowledge_index_batches
          SET target_generation = ${generation}, updated_at = clock_timestamp()
          WHERE id = ${claim.batch.id}
        `);
        return generation;
      });
    },

    async ensureBudgetAccount(claim) {
      return db.transaction(async (tx) => {
        const current = asRows<{ budget_account_id: string | null }>(
          await tx.execute(sql`
            SELECT budget_account_id FROM nexus.knowledge_index_batches
            WHERE id = ${claim.batch.id}
            LIMIT 1
          `),
        );
        if (current[0]?.budget_account_id) {
          return current[0].budget_account_id;
        }
        const inserted = asRows<{ id: string }>(
          await tx.execute(sql`
            INSERT INTO nexus.budget_accounts (
              id, sandbox_id, owner_kind, owner_id, parent_account_id, depth,
              cap_microusd, used_microusd, reserved_microusd, state,
              created_at, updated_at
            ) VALUES (
              ${randomUUID()}, ${claim.batch.sandboxId}, 'indexing',
              ${claim.batch.id}, NULL, 0, ${claim.batch.maxMicrousd}::bigint,
              0, 0, 'active', clock_timestamp(), clock_timestamp()
            )
            ON CONFLICT (sandbox_id, owner_kind, owner_id) DO NOTHING
            RETURNING id
          `),
        );
        const accountId =
          inserted[0]?.id ??
          asRows<{ id: string }>(
            await tx.execute(sql`
              SELECT id FROM nexus.budget_accounts
              WHERE sandbox_id = ${claim.batch.sandboxId}
                AND owner_kind = 'indexing'
                AND owner_id = ${claim.batch.id}
              LIMIT 1
            `),
          )[0]?.id;
        if (accountId === undefined) {
          throw new Error('The indexing budget account could not be created');
        }
        const bound = asRows<{ id: string }>(
          await tx.execute(sql`
            UPDATE nexus.operation_admissions AS admission
            SET budget_account_id = ${accountId}
            WHERE admission.sandbox_id = ${claim.batch.sandboxId}
              AND admission.id = ${claim.batch.admissionId}
              AND (admission.budget_account_id IS NULL
                   OR admission.budget_account_id = ${accountId})
              AND NOT EXISTS (
                SELECT 1
                FROM nexus.operation_admissions AS other
                WHERE other.sandbox_id = admission.sandbox_id
                  AND other.budget_account_id = ${accountId}
                  AND other.id <> admission.id
              )
            RETURNING admission.id
          `),
        );
        if (bound.length !== 1) {
          throw new Error(
            'The indexing admission is already bound to another budget account',
          );
        }
        await tx.execute(sql`
          UPDATE nexus.knowledge_index_batches
          SET budget_account_id = ${accountId}, updated_at = clock_timestamp()
          WHERE id = ${claim.batch.id}
        `);
        return accountId;
      });
    },

    async heartbeat(batchId, ownerId, leaseMs) {
      const rows = asRows<{ id: string }>(
        await db.execute(sql`
          UPDATE nexus.knowledge_index_batches
          SET lease_expires_at = clock_timestamp() + (${leaseMs} * interval '1 millisecond'),
              updated_at = clock_timestamp()
          WHERE id = ${batchId} AND lease_owner = ${ownerId} AND state = 'running'
          RETURNING id
        `),
      );
      return rows.length === 1;
    },

    async recordProgress(input) {
      const rows = asRows<{ id: string }>(
        await db.execute(sql`
          UPDATE nexus.knowledge_index_batches
          SET embedded_chunks = embedded_chunks + ${input.embeddedDelta},
              updated_at = clock_timestamp()
          WHERE id = ${input.batchId} AND lease_owner = ${input.ownerId}
            AND state = 'running'
          RETURNING id
        `),
      );
      return rows.length === 1;
    },

    async complete(input) {
      const rows = asRows<{ id: string }>(
        await db.execute(sql`
          UPDATE nexus.knowledge_index_batches
          SET state = 'succeeded', activated = ${input.activated},
              error_class = NULL, lease_owner = NULL, lease_expires_at = NULL,
              finished_at = clock_timestamp(), updated_at = clock_timestamp()
          WHERE id = ${input.batchId} AND lease_owner = ${input.ownerId}
            AND state = 'running'
          RETURNING id
        `),
      );
      return rows.length === 1;
    },

    async fail(input) {
      await db.transaction(async (tx) => {
        const rows = asRows<{
          attempt_count: number;
          max_attempts: number;
        }>(
          await tx.execute(sql`
            SELECT attempt_count, max_attempts
            FROM nexus.knowledge_index_batches
            WHERE id = ${input.batchId} AND lease_owner = ${input.ownerId}
              AND state = 'running'
            LIMIT 1
          `),
        );
        const batch = rows[0];
        if (!batch) {
          return;
        }
        const retry = input.retryable && batch.attempt_count < batch.max_attempts;
        await tx.execute(sql`
          UPDATE nexus.knowledge_index_batches
          SET state = ${retry ? 'queued' : 'failed'},
              error_class = ${input.errorClass},
              lease_owner = NULL, lease_expires_at = NULL,
              finished_at = ${retry ? null : sql`clock_timestamp()`},
              updated_at = clock_timestamp()
          WHERE id = ${input.batchId}
        `);
      });
    },
  };
}

export function createKnowledgeQueryJobStore(
  db: NexusDb,
): KnowledgeQueryJobStore {
  return {
    resolveActiveSandboxId: () => resolveActiveSandboxId(db),

    findAdmission: (sandboxId, admissionId) =>
      findAdmission(db, sandboxId, admissionId),

    async createJob(input) {
      return db.transaction(async (tx) => {
        await tx.execute(sql`
          SELECT 1 FROM nexus.operation_admissions
          WHERE id = ${input.admission.admissionId}
          FOR UPDATE
        `);
        const existingByAdmission = asRows<QueryRow>(
          await tx.execute(sql`
            SELECT * FROM nexus.knowledge_query_jobs
            WHERE sandbox_id = ${input.sandboxId}
              AND admission_id = ${input.admission.admissionId}
            LIMIT 1
          `),
        );
        if (existingByAdmission[0]) {
          if (existingByAdmission[0].input_hash !== input.inputHash) {
            throw new KnowledgeIndexJobConflictError(
              'ADMISSION_ALREADY_USED',
              'The execution admission was already used for a different hybrid query',
            );
          }
          return {
            job: mapQueryJob(existingByAdmission[0]),
            idempotent: true,
          };
        }
        const existingByKey = asRows<QueryRow>(
          await tx.execute(sql`
            SELECT * FROM nexus.knowledge_query_jobs
            WHERE sandbox_id = ${input.sandboxId}
              AND idempotency_key = ${input.idempotencyKey}
            LIMIT 1
          `),
        );
        if (existingByKey[0]) {
          if (existingByKey[0].input_hash !== input.inputHash) {
            throw new KnowledgeIndexJobConflictError(
              'IDEMPOTENCY_MISMATCH',
              'The idempotency key was already used for a different hybrid query',
            );
          }
          return {
            job: mapQueryJob(existingByKey[0]),
            idempotent: true,
          };
        }
        let row: QueryRow | undefined;
        try {
          row = asRows<QueryRow>(
            await tx.execute(sql`
              INSERT INTO nexus.knowledge_query_jobs (
                id, sandbox_id, admission_id, mode, state, max_microusd,
                query_text, query_limit, policy_id, document_kind,
                effective_at, execution_context, input_hash,
                idempotency_key, attempt_count, max_attempts,
                created_at, updated_at
              ) VALUES (
                ${randomUUID()}, ${input.sandboxId},
                ${input.admission.admissionId}, ${input.admission.mode},
                'queued', ${input.admission.maxMicrousd}::bigint,
                ${input.query}, ${input.limit}, ${input.policyId},
                ${input.kind}, ${input.effectiveAt},
                ${JSON.stringify(input.executionContext)}::jsonb,
                ${input.inputHash}, ${input.idempotencyKey}, 0, 3,
                clock_timestamp(), clock_timestamp()
              )
              RETURNING *
            `),
          )[0];
        } catch (error) {
          const message = error instanceof Error ? error.message : '';
          if (message.includes('idempotency_key')) {
            throw new KnowledgeIndexJobConflictError(
              'IDEMPOTENCY_MISMATCH',
              'The idempotency key was already used for a different hybrid query',
            );
          }
          throw error;
        }
        if (row === undefined) {
          throw new Error('The hybrid query job was not stored');
        }
        return { job: mapQueryJob(row), idempotent: false };
      });
    },

    async getJob(sandboxId, jobId) {
      const rows = asRows<QueryRow>(
        await db.execute(sql`
          SELECT * FROM nexus.knowledge_query_jobs
          WHERE sandbox_id = ${sandboxId} AND id = ${jobId}
          LIMIT 1
        `),
      );
      return rows[0] ? mapQueryJob(rows[0]) : null;
    },

    async claimNext(ownerId, leaseMs) {
      return db.transaction(async (tx) => {
        await tx.execute(sql`
          UPDATE nexus.knowledge_query_jobs
          SET state = 'failed', error_class = 'LEASE_EXPIRED',
              finished_at = clock_timestamp(), updated_at = clock_timestamp()
          WHERE state = 'running'
            AND lease_expires_at < clock_timestamp()
            AND attempt_count >= max_attempts
        `);
        const rows = asRows<QueryRow>(
          await tx.execute(sql`
            UPDATE nexus.knowledge_query_jobs
            SET state = 'running', lease_owner = ${ownerId},
                lease_expires_at = clock_timestamp() + (${leaseMs} * interval '1 millisecond'),
                attempt_count = attempt_count + 1,
                updated_at = clock_timestamp()
            WHERE id = (
              SELECT id FROM nexus.knowledge_query_jobs
              WHERE (state = 'queued' OR (state = 'running' AND lease_expires_at < clock_timestamp()))
                AND attempt_count < max_attempts
              ORDER BY created_at
              FOR UPDATE SKIP LOCKED
              LIMIT 1
            )
            RETURNING *
          `),
        );
        const row = rows[0];
        if (!row) {
          return null;
        }
        return {
          job: mapQueryJob(row),
          maxMicrousd: row.max_microusd,
          query: row.query_text,
          policyId: row.policy_id,
          kind: row.document_kind as KnowledgeDocumentKind | null,
          effectiveAt: nullableIso(row.effective_at),
          executionContext: ExecutionContextSchema.parse(row.execution_context),
        } satisfies KnowledgeQueryJobRecord;
      });
    },

    async ensureBudgetAccount(record) {
      return db.transaction(async (tx) => {
        const current = asRows<{ budget_account_id: string | null }>(
          await tx.execute(sql`
            SELECT budget_account_id FROM nexus.knowledge_query_jobs
            WHERE id = ${record.job.id}
            LIMIT 1
          `),
        );
        if (current[0]?.budget_account_id) {
          return current[0].budget_account_id;
        }
        const inserted = asRows<{ id: string }>(
          await tx.execute(sql`
            INSERT INTO nexus.budget_accounts (
              id, sandbox_id, owner_kind, owner_id, parent_account_id, depth,
              cap_microusd, used_microusd, reserved_microusd, state,
              created_at, updated_at
            ) VALUES (
              ${randomUUID()}, ${record.job.sandboxId}, 'indexing',
              ${record.job.id}, NULL, 0, ${record.maxMicrousd}::bigint,
              0, 0, 'active', clock_timestamp(), clock_timestamp()
            )
            ON CONFLICT (sandbox_id, owner_kind, owner_id) DO NOTHING
            RETURNING id
          `),
        );
        const accountId =
          inserted[0]?.id ??
          asRows<{ id: string }>(
            await tx.execute(sql`
              SELECT id FROM nexus.budget_accounts
              WHERE sandbox_id = ${record.job.sandboxId}
                AND owner_kind = 'indexing'
                AND owner_id = ${record.job.id}
              LIMIT 1
            `),
          )[0]?.id;
        if (accountId === undefined) {
          throw new Error('The query budget account could not be created');
        }
        const bound = asRows<{ id: string }>(
          await tx.execute(sql`
            UPDATE nexus.operation_admissions AS admission
            SET budget_account_id = ${accountId}
            WHERE admission.sandbox_id = ${record.job.sandboxId}
              AND admission.id = ${record.job.admissionId}
              AND (admission.budget_account_id IS NULL
                   OR admission.budget_account_id = ${accountId})
              AND NOT EXISTS (
                SELECT 1
                FROM nexus.operation_admissions AS other
                WHERE other.sandbox_id = admission.sandbox_id
                  AND other.budget_account_id = ${accountId}
                  AND other.id <> admission.id
              )
            RETURNING admission.id
          `),
        );
        if (bound.length !== 1) {
          throw new Error(
            'The query admission is already bound to another budget account',
          );
        }
        await tx.execute(sql`
          UPDATE nexus.knowledge_query_jobs
          SET budget_account_id = ${accountId}, updated_at = clock_timestamp()
          WHERE id = ${record.job.id}
        `);
        return accountId;
      });
    },

    async heartbeat(jobId, ownerId, leaseMs) {
      const rows = asRows<{ id: string }>(
        await db.execute(sql`
          UPDATE nexus.knowledge_query_jobs
          SET lease_expires_at = clock_timestamp() + (${leaseMs} * interval '1 millisecond'),
              updated_at = clock_timestamp()
          WHERE id = ${jobId} AND lease_owner = ${ownerId} AND state = 'running'
          RETURNING id
        `),
      );
      return rows.length === 1;
    },

    async complete(input) {
      const rows = asRows<{ id: string }>(
        await db.execute(sql`
          UPDATE nexus.knowledge_query_jobs
          SET state = 'succeeded', result = ${JSON.stringify(input.result)}::jsonb,
              error_class = NULL, lease_owner = NULL, lease_expires_at = NULL,
              finished_at = clock_timestamp(), updated_at = clock_timestamp()
          WHERE id = ${input.jobId} AND lease_owner = ${input.ownerId}
            AND state = 'running'
          RETURNING id
        `),
      );
      return rows.length === 1;
    },

    async fail(input) {
      await db.transaction(async (tx) => {
        const rows = asRows<{
          attempt_count: number;
          max_attempts: number;
        }>(
          await tx.execute(sql`
            SELECT attempt_count, max_attempts
            FROM nexus.knowledge_query_jobs
            WHERE id = ${input.jobId} AND lease_owner = ${input.ownerId}
              AND state = 'running'
            LIMIT 1
          `),
        );
        const job = rows[0];
        if (!job) {
          return;
        }
        const retry = input.retryable && job.attempt_count < job.max_attempts;
        await tx.execute(sql`
          UPDATE nexus.knowledge_query_jobs
          SET state = ${retry ? 'queued' : 'failed'},
              error_class = ${input.errorClass},
              lease_owner = NULL, lease_expires_at = NULL,
              finished_at = ${retry ? null : sql`clock_timestamp()`},
              updated_at = clock_timestamp()
          WHERE id = ${input.jobId}
        `);
      });
    },
  };
}
