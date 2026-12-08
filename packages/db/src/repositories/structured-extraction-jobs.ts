import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import {
  StructuredExtractionConflictError,
  StructuredExtractionJobSchema,
  StructuredExtractionNotFoundError,
  StructuredExtractionUnavailableError,
  StructuredExtractionValidationError,
  type StructuredExtractionJob,
} from '@nexus/contracts';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import type { NexusDb } from '../connection.js';
import type {
  DocumentVisionSourceStore,
  VisionSourceRecord,
} from '@nexus/application/documents/crops';
import type { StructuredExtractionStore } from '@nexus/application/documents/structured-extraction';
import { createOperationAdmissionStore } from './operation-admissions.js';

interface JobRow {
  id: string;
  sandbox_id: string;
  document_id: string;
  document_version_id: string;
  admission_id: string;
  budget_account_id: string | null;
  mode: string;
  state: string;
  max_microusd: string;
  parser_status: string;
  input_hash: string;
  idempotency_key: string;
  attempt_count: number;
  max_attempts: number;
  revision_id: string | null;
  review_required: boolean | null;
  review_reason: string | null;
  vision_status: string | null;
  vision_reason: string | null;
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

function mapJob(row: JobRow): StructuredExtractionJob {
  return StructuredExtractionJobSchema.parse({
    id: row.id,
    sandboxId: row.sandbox_id,
    documentId: row.document_id,
    documentVersionId: row.document_version_id,
    admissionId: row.admission_id,
    mode: row.mode,
    state: row.state,
    maxMicrousd: row.max_microusd,
    parserStatus: row.parser_status,
    attemptCount: row.attempt_count,
    maxAttempts: row.max_attempts,
    revisionId: row.revision_id,
    reviewRequired: row.review_required,
    reviewReason: row.review_reason,
    visionStatus: row.vision_status,
    visionReason: row.vision_reason,
    errorClass: row.error_class,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    finishedAt: nullableIso(row.finished_at),
  });
}

class UniqueJobConflict extends Error {
  constructor(readonly constraint: string) {
    super(constraint);
    this.name = 'UniqueJobConflict';
  }
}

export function createStructuredExtractionStore(
  db: NexusDb,
): StructuredExtractionStore & DocumentVisionSourceStore {
  return {
    async resolveActiveSandboxId() {
      const rows = asRows<{ sandbox_id: string }>(
        await db.execute(sql`
          SELECT sandbox_id FROM nexus.active_sandbox LIMIT 1
        `),
      );
      return rows[0]?.sandbox_id ?? null;
    },

    async createJob(input) {
      try {
        return await db.transaction(async (tx) => {
          const documents = asRows<{
            id: string;
            case_id: string | null;
            status: string;
            version_id: string;
            version_status: string;
            parser_version: string | null;
            media_type: string;
          }>(
            await tx.execute(sql`
              SELECT d.id, d.case_id, d.status,
                     v.id AS version_id, v.status AS version_status,
                     v.parser_version, v.media_type
              FROM nexus.documents AS d
              JOIN nexus.document_versions AS v
                ON v.sandbox_id = d.sandbox_id AND v.document_id = d.id
              WHERE d.sandbox_id = ${input.sandboxId}
                AND d.id = ${input.documentId}
              ORDER BY v.version_no DESC
              LIMIT 1
            `),
          );
          const document = documents[0];
          if (document === undefined) {
            throw new StructuredExtractionNotFoundError(
              'The document was not found',
            );
          }
          if (document.case_id !== null) {
            throw new StructuredExtractionConflictError(
              'DOCUMENT_OWNED_BY_CASE',
              'This document belongs to a case run; use the case workflow and its admitted budget instead of a standalone extraction',
            );
          }
          if (
            !(
              (document.status === 'ready' && document.version_status === 'ready') ||
              (document.status === 'needs_review' &&
                document.version_status === 'needs_review' &&
                (document.media_type === 'image/png' ||
                  document.media_type === 'image/jpeg'))
            )
          ) {
            throw new StructuredExtractionValidationError(
              'The document is not parsed enough for structured extraction',
            );
          }
          const admissions = asRows<{
            id: string;
            max_microusd: string;
            mode: string;
            operation_kind: string;
          }>(
            await tx.execute(sql`
              SELECT id, max_microusd::text AS max_microusd, mode, operation_kind
              FROM nexus.operation_admissions
              WHERE sandbox_id = ${input.sandboxId}
                AND id = ${input.admissionId}
                AND state = 'admitted'
                AND operation_kind = 'document'
                AND expires_at > clock_timestamp()
              LIMIT 1
            `),
          );
          const admission = admissions[0];
          if (admission === undefined) {
            throw new StructuredExtractionNotFoundError(
              'The document execution admission is not valid',
            );
          }
          const inputHash = canonicalJsonSha256({
            kind: 'nexus.structured-extraction.input.v1',
            documentId: document.id,
            documentVersionId: document.version_id,
            parserVersion: document.parser_version ?? 'unknown',
            admissionId: admission.id,
          });
          const existingByAdmission = asRows<JobRow>(
            await tx.execute(sql`
              SELECT * FROM nexus.structured_extraction_jobs
              WHERE sandbox_id = ${input.sandboxId}
                AND admission_id = ${admission.id}
              LIMIT 1
            `),
          );
          if (existingByAdmission[0]) {
            if (existingByAdmission[0].input_hash !== inputHash) {
              throw new StructuredExtractionConflictError(
                'ADMISSION_ALREADY_USED',
                'The execution admission was already used for a different document extraction',
              );
            }
            if (existingByAdmission[0].idempotency_key !== input.idempotencyKey) {
              throw new StructuredExtractionConflictError(
                'DUPLICATE_JOB',
                'A structured extraction already uses this execution admission',
              );
            }
            return { job: mapJob(existingByAdmission[0]), idempotent: true };
          }
          const existingByKey = asRows<JobRow>(
            await tx.execute(sql`
              SELECT * FROM nexus.structured_extraction_jobs
              WHERE sandbox_id = ${input.sandboxId}
                AND idempotency_key = ${input.idempotencyKey}
              LIMIT 1
            `),
          );
          if (existingByKey[0]) {
            if (existingByKey[0].input_hash !== inputHash) {
              throw new StructuredExtractionConflictError(
                'IDEMPOTENCY_MISMATCH',
                'The idempotency key was already used for a different document admission',
              );
            }
            return { job: mapJob(existingByKey[0]), idempotent: true };
          }
          const active = asRows<JobRow>(
            await tx.execute(sql`
              SELECT * FROM nexus.structured_extraction_jobs
              WHERE sandbox_id = ${input.sandboxId}
                AND document_id = ${document.id}
                AND state IN ('queued','running')
              LIMIT 1
            `),
          );
          if (active[0]) {
            throw new StructuredExtractionConflictError(
              'DUPLICATE_JOB',
              'A structured extraction is already queued or running for this document',
            );
          }
          let row: JobRow | undefined;
          try {
            row = asRows<JobRow>(
              await tx.execute(sql`
                INSERT INTO nexus.structured_extraction_jobs (
                  id, sandbox_id, document_id, document_version_id,
                  admission_id, mode, state, max_microusd, parser_status,
                  input_hash, idempotency_key, attempt_count, max_attempts,
                  created_at, updated_at
                ) VALUES (
                  ${randomUUID()}, ${input.sandboxId}, ${document.id},
                  ${document.version_id}, ${admission.id}, ${admission.mode},
                  'queued', ${admission.max_microusd}::bigint,
                  ${document.status}, ${inputHash}, ${input.idempotencyKey},
                  0, 3, clock_timestamp(), clock_timestamp()
                )
                RETURNING *
              `),
            )[0];
          } catch (error) {
            const message = error instanceof Error ? error.message : '';
            if (message.includes('idempotency_key')) {
              throw new UniqueJobConflict('idempotency_key');
            }
            if (message.includes('active_document_key')) {
              throw new UniqueJobConflict('document');
            }
            if (
              message.includes('admission_key') ||
              message.includes('admission_id')
            ) {
              throw new UniqueJobConflict('admission');
            }
            throw error;
          }
          if (row === undefined) {
            throw new StructuredExtractionUnavailableError(
              'The structured extraction job was not stored',
            );
          }
          return { job: mapJob(row), idempotent: false };
        });
      } catch (error) {
        if (
          error instanceof UniqueJobConflict &&
          error.constraint === 'admission'
        ) {
          throw new StructuredExtractionConflictError(
            'ADMISSION_ALREADY_USED',
            'The execution admission was already used for another document extraction',
          );
        }
        if (error instanceof UniqueJobConflict && error.constraint === 'document') {
          throw new StructuredExtractionConflictError(
            'DUPLICATE_JOB',
            'A structured extraction is already queued or running for this document',
          );
        }
        if (error instanceof UniqueJobConflict) {
          throw new StructuredExtractionConflictError(
            'IDEMPOTENCY_MISMATCH',
            'The idempotency key was already used for a different document admission',
          );
        }
        throw error;
      }
    },

    async latestForDocument(sandboxId, documentId) {
      const rows = asRows<JobRow>(
        await db.execute(sql`
          SELECT * FROM nexus.structured_extraction_jobs
          WHERE sandbox_id = ${sandboxId} AND document_id = ${documentId}
          ORDER BY created_at DESC
          LIMIT 1
        `),
      );
      return rows[0] ? mapJob(rows[0]) : null;
    },

    async usageForDocument(sandboxId, documentId) {
      const rows = asRows<{
        calls: number;
        settled_microusd: string;
        reserved_microusd: string;
        uncertain_microusd: string;
        model: string | null;
        config_revision: string | null;
      }>(
        await db.execute(sql`
          SELECT count(*)::int AS calls,
                 coalesce(sum(call.settled_microusd), 0)::text AS settled_microusd,
                 coalesce(sum(call.reserved_microusd) FILTER (WHERE call.state = 'reserved'), 0)::text AS reserved_microusd,
                 coalesce(sum(call.reserved_microusd) FILTER (WHERE call.state = 'uncertain'), 0)::text AS uncertain_microusd,
                 max(call.model) AS model,
                 max(call.config_revision) AS config_revision
          FROM nexus.model_calls AS call
          WHERE call.sandbox_id = ${sandboxId}
            AND call.operation_owner_kind = 'document'
            AND call.operation_owner_id IN (
              SELECT job.id::text
              FROM nexus.structured_extraction_jobs AS job
              WHERE job.sandbox_id = ${sandboxId}
                AND job.document_id = ${documentId}
            )
        `),
      );
      const row = rows[0];
      return row === undefined
        ? null
        : {
            calls: Number(row.calls),
            settledMicrousd: String(row.settled_microusd),
            reservedMicrousd: String(row.reserved_microusd),
            uncertainMicrousd: String(row.uncertain_microusd),
            model: row.model,
            configRevision: row.config_revision,
          };
    },

    async claimNext(ownerId, leaseMs) {
      return db.transaction(async (tx) => {
        await tx.execute(sql`
          UPDATE nexus.structured_extraction_jobs
          SET state = 'failed', error_class = 'LEASE_EXPIRED',
              finished_at = clock_timestamp(), updated_at = clock_timestamp()
          WHERE state = 'running'
            AND lease_expires_at < clock_timestamp()
            AND attempt_count >= max_attempts
        `);
        const rows = asRows<JobRow>(
          await tx.execute(sql`
            UPDATE nexus.structured_extraction_jobs
            SET state = 'running', lease_owner = ${ownerId},
                lease_expires_at = clock_timestamp() + (${leaseMs} * interval '1 millisecond'),
                attempt_count = attempt_count + 1,
                updated_at = clock_timestamp()
            WHERE id = (
              SELECT id FROM nexus.structured_extraction_jobs
              WHERE (state = 'queued' OR (state = 'running' AND lease_expires_at < clock_timestamp()))
                AND attempt_count < max_attempts
              ORDER BY created_at
              FOR UPDATE SKIP LOCKED
              LIMIT 1
            )
            RETURNING *
          `),
        );
        return rows[0] ? mapJob(rows[0]) : null;
      });
    },

    async ensureBudgetAccount(job) {
      return db.transaction(async (tx) => {
        const current = asRows<{ budget_account_id: string | null }>(
          await tx.execute(sql`
            SELECT budget_account_id FROM nexus.structured_extraction_jobs
            WHERE id = ${job.id}
            FOR UPDATE
          `),
        );
        if (current[0]?.budget_account_id) {
          return current[0].budget_account_id;
        }
        // Every standalone extraction attempts its own admission, so the
        // account is owned by the job. Sharing one account per document let
        // successive admissions (and their modes/maxima) collide.
        const inserted = asRows<{ id: string }>(
          await tx.execute(sql`
            INSERT INTO nexus.budget_accounts (
              id, sandbox_id, owner_kind, owner_id, parent_account_id, depth,
              cap_microusd, used_microusd, reserved_microusd, state,
              created_at, updated_at
            ) VALUES (
              ${randomUUID()}, ${job.sandboxId}, 'document', ${job.id},
              NULL, 0, ${job.maxMicrousd}::bigint, 0, 0, 'active',
              clock_timestamp(), clock_timestamp()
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
              WHERE sandbox_id = ${job.sandboxId}
                AND owner_kind = 'document'
                AND owner_id = ${job.id}
              LIMIT 1
            `),
          )[0]?.id;
        if (accountId === undefined) {
          throw new StructuredExtractionUnavailableError(
            'The document budget account could not be created',
          );
        }
        const bound = asRows<{ id: string }>(
          await tx.execute(sql`
            UPDATE nexus.operation_admissions AS admission
            SET budget_account_id = ${accountId}
            WHERE admission.sandbox_id = ${job.sandboxId}
              AND admission.id = ${job.admissionId}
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
          throw new StructuredExtractionUnavailableError(
            'The extraction admission is already bound to another budget account',
          );
        }
        await tx.execute(sql`
          UPDATE nexus.structured_extraction_jobs
          SET budget_account_id = ${accountId}, updated_at = clock_timestamp()
          WHERE id = ${job.id}
        `);
        return accountId;
      });
    },

    async loadExecutionContextForAdmission(admissionId) {
      const admissions = createOperationAdmissionStore(db);
      const loaded = await admissions.loadAdmissionExecutionContext(admissionId);
      return loaded?.context ?? null;
    },

    async heartbeat(jobId, ownerId, leaseMs) {
      const rows = asRows<{ id: string }>(
        await db.execute(sql`
          UPDATE nexus.structured_extraction_jobs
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
          UPDATE nexus.structured_extraction_jobs
          SET state = 'succeeded', revision_id = ${input.revision.id},
              review_required = ${input.revision.reviewRequired},
              review_reason = ${input.revision.reviewReason},
              vision_status = ${input.visionStatus},
              vision_reason = ${input.visionReason},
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
            FROM nexus.structured_extraction_jobs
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
          UPDATE nexus.structured_extraction_jobs
          SET state = ${retry ? 'queued' : 'failed'},
              error_class = ${input.errorClass},
              vision_status = COALESCE(${input.visionStatus}, vision_status),
              vision_reason = COALESCE(${input.visionReason}, vision_reason),
              lease_owner = NULL, lease_expires_at = NULL,
              finished_at = ${retry ? null : sql`clock_timestamp()`},
              updated_at = clock_timestamp()
          WHERE id = ${input.jobId}
        `);
      });
    },

    async loadVisionSource(sandboxId, documentVersionId) {
      const rows = asRows<{
        storage_key: string;
        media_type: string;
        size_bytes: number;
      }>(
        await db.execute(sql`
          SELECT b.storage_key, v.media_type, v.size_bytes
          FROM nexus.document_versions AS v
          JOIN nexus.blobs AS b
            ON b.sandbox_id = v.sandbox_id AND b.id = v.blob_id
          WHERE v.sandbox_id = ${sandboxId}
            AND v.id = ${documentVersionId}
            AND b.state = 'available'
          LIMIT 1
        `),
      );
      const row = rows[0];
      if (!row) {
        return null;
      }
      return {
        storageKey: row.storage_key,
        mediaType: row.media_type as VisionSourceRecord['mediaType'],
        sizeBytes: row.size_bytes,
      } satisfies VisionSourceRecord;
    },
  };
}
