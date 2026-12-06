import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import type {
  RetentionHold,
  RetentionRun,
  StorageStatus,
} from '@nexus/contracts';
import {
  RetentionHoldNotFoundError,
  RetentionHoldSchema,
  RetentionRunSchema,
  RetentionValidationError,
  StorageStatusSchema,
} from '@nexus/contracts';
import type { NexusDb } from '../connection.js';
import type { RetentionHoldStore } from '@nexus/application/lifecycle/holds';
import type {
  RetentionRunStore,
} from '@nexus/application/lifecycle/retention';
import type { StorageStatusStore } from '@nexus/application/lifecycle/disk-usage';

function asRows<T>(result: { rows: unknown[] }): T[] {
  return result.rows as T[];
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

interface HoldRow {
  id: string;
  subject_type: string;
  subject_id: string;
  reason: string;
  created_by: string;
  created_at: Date | string;
  released_at: Date | string | null;
}

interface RunRow {
  id: string;
  mode: string;
  state: string;
  batch_size: number;
  candidates: number;
  tombstoned: number;
  blobs_deleted: number;
  diagnostics_deleted: number;
  failure_detail: string | null;
  receipt: unknown;
  created_at: Date | string;
  completed_at: Date | string | null;
}

function holdFromRow(row: HoldRow): RetentionHold {
  return RetentionHoldSchema.parse({
    id: row.id,
    subjectType: row.subject_type,
    subjectId: row.subject_id,
    reason: row.reason,
    createdBy: row.created_by,
    createdAt: iso(row.created_at),
    releasedAt: row.released_at === null ? null : iso(row.released_at),
  });
}

function runFromRow(row: RunRow): RetentionRun {
  return RetentionRunSchema.parse({
    id: row.id,
    mode: row.mode,
    state: row.state,
    batchSize: row.batch_size,
    candidates: row.candidates,
    tombstoned: row.tombstoned,
    blobsDeleted: row.blobs_deleted,
    diagnosticsDeleted: row.diagnostics_deleted,
    failureDetail: row.failure_detail,
    receipt: row.receipt ?? {},
    createdAt: iso(row.created_at),
    completedAt: row.completed_at === null ? null : iso(row.completed_at),
  });
}

function blobProtectionFilter() {
  return sql`
    NOT EXISTS (
      SELECT 1
      FROM nexus.document_versions AS version
      JOIN nexus.documents AS document
        ON document.sandbox_id = version.sandbox_id
       AND document.id = version.document_id
      LEFT JOIN nexus.cases AS linked_case
        ON linked_case.sandbox_id = document.sandbox_id
       AND linked_case.id = document.case_id
      WHERE version.blob_id = blob.id
        AND (
          (linked_case.id IS NULL
            AND document.status NOT IN ('ready', 'rejected', 'failed'))
          OR (linked_case.id IS NOT NULL
            AND linked_case.status NOT IN ('resolved', 'escalated', 'cancelled'))
        )
    )
    AND NOT EXISTS (
      SELECT 1
      FROM nexus.document_versions AS version
      JOIN nexus.documents AS document
        ON document.sandbox_id = version.sandbox_id
       AND document.id = version.document_id
      WHERE version.blob_id = blob.id
        AND document.case_id IS NOT NULL
        AND (
          EXISTS (
            SELECT 1 FROM nexus.workflow_runs AS run
            WHERE run.sandbox_id = document.sandbox_id
              AND run.case_id = document.case_id
              AND run.status NOT IN ('completed', 'failed', 'cancelled')
          )
          OR EXISTS (
            SELECT 1 FROM nexus.action_executions AS execution
            WHERE execution.sandbox_id = document.sandbox_id
              AND execution.case_id = document.case_id
              AND execution.state IN ('pending', 'in_progress', 'unknown')
          )
        )
    )
    AND NOT EXISTS (
      SELECT 1 FROM nexus.retention_holds AS hold
      WHERE hold.released_at IS NULL
        AND (
          (hold.subject_type = 'blob' AND hold.subject_id = blob.id)
          OR (hold.subject_type = 'sandbox' AND hold.subject_id = blob.sandbox_id)
          OR (
            hold.subject_type = 'document'
            AND hold.subject_id IN (
              SELECT version.document_id FROM nexus.document_versions AS version
              WHERE version.blob_id = blob.id
            )
          )
          OR (
            hold.subject_type = 'case'
            AND hold.subject_id IN (
              SELECT document.case_id
              FROM nexus.document_versions AS version
              JOIN nexus.documents AS document
                ON document.sandbox_id = version.sandbox_id
               AND document.id = version.document_id
              WHERE version.blob_id = blob.id AND document.case_id IS NOT NULL
            )
          )
        )
    )
  `;
}

function eligibleBlobFilter(cutoff: string) {
  return sql`
    blob.state = 'available'
    AND blob.created_at < ${cutoff}
    AND ${blobProtectionFilter()}
  `;
}

export function createRetentionHoldStore(db: NexusDb): RetentionHoldStore {
  async function loadHold(id: string): Promise<RetentionHold | null> {
    const result = await db.execute(sql`
      SELECT id, subject_type, subject_id, reason, created_by, created_at, released_at
      FROM nexus.retention_holds WHERE id = ${id} LIMIT 1
    `);
    const row = asRows<HoldRow>(result)[0];
    return row ? holdFromRow(row) : null;
  }

  return {
    async createHold(input) {
      const id = randomUUID();
      const result = await db.transaction(async (tx) => {
        // Serialize a new hold with tombstone creation for the same sandbox.
        // The tombstone transaction takes the same lock and rechecks
        // eligibility before it marks or removes a blob.
        const subjectRows = asRows<{ sandbox_id: string | null }>(
          await tx.execute(sql`
            SELECT CASE ${input.subjectType}
              WHEN 'blob' THEN (SELECT sandbox_id FROM nexus.blobs WHERE id = ${input.subjectId})
              WHEN 'document' THEN (SELECT sandbox_id FROM nexus.documents WHERE id = ${input.subjectId})
              WHEN 'case' THEN (SELECT sandbox_id FROM nexus.cases WHERE id = ${input.subjectId})
              WHEN 'sandbox' THEN ${input.subjectId}::uuid
              ELSE NULL
            END AS sandbox_id
          `),
        );
        const lockKey = `retention-hold:${subjectRows[0]?.sandbox_id ?? input.subjectId}`;
        await tx.execute(sql`
          SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))
        `);
        return tx.execute(sql`
          INSERT INTO nexus.retention_holds (
            id, subject_type, subject_id, reason, created_by, created_at
          ) VALUES (
            ${id}, ${input.subjectType}, ${input.subjectId}, ${input.reason},
            ${input.createdBy}, clock_timestamp()
          )
          RETURNING id, subject_type, subject_id, reason, created_by, created_at, released_at
        `);
      });
      const row = asRows<HoldRow>(result)[0];
      if (!row) {
        throw new RetentionValidationError('The retention hold could not be persisted');
      }
      return holdFromRow(row);
    },

    async releaseHold(id) {
      const result = await db.execute(sql`
        UPDATE nexus.retention_holds
        SET released_at = clock_timestamp()
        WHERE id = ${id} AND released_at IS NULL
        RETURNING id, subject_type, subject_id, reason, created_by, created_at, released_at
      `);
      const row = asRows<HoldRow>(result)[0];
      if (row) {
        return holdFromRow(row);
      }
      const existing = await loadHold(id);
      if (!existing) {
        throw new RetentionHoldNotFoundError();
      }
      return existing;
    },

    findHold: loadHold,

    async listHolds(includeReleased) {
      const result = await db.execute(sql`
        SELECT id, subject_type, subject_id, reason, created_by, created_at, released_at
        FROM nexus.retention_holds
        ${includeReleased ? sql`` : sql`WHERE released_at IS NULL`}
        ORDER BY created_at DESC, id DESC
        LIMIT 100
      `);
      return asRows<HoldRow>(result).map(holdFromRow);
    },
  };
}

export function createRetentionRunStore(db: NexusDb): RetentionRunStore {
  async function loadRun(id: string): Promise<RetentionRun | null> {
    const result = await db.execute(sql`
      SELECT * FROM nexus.retention_runs WHERE id = ${id} LIMIT 1
    `);
    const row = asRows<RunRow>(result)[0];
    return row ? runFromRow(row) : null;
  }

  return {
    async createRun(input) {
      const existing = asRows<{ id: string }>(
        await db.execute(
          sql`SELECT id FROM nexus.retention_runs WHERE idempotency_key = ${input.idempotencyKey} LIMIT 1`,
        ),
      )[0];
      if (existing) {
        const run = await loadRun(existing.id);
        if (!run) {
          throw new RetentionValidationError('The retention run is unavailable');
        }
        return run;
      }
      const id = randomUUID();
      try {
        await db.execute(sql`
          INSERT INTO nexus.retention_runs (
            id, idempotency_key, requested_by, mode, state, batch_size, candidates,
            tombstoned, blobs_deleted, diagnostics_deleted, receipt, created_at, version
          ) VALUES (
            ${id}, ${input.idempotencyKey}, ${input.actorId}, ${input.mode}, 'pending',
            ${input.batchSize}, 0, 0, 0, 0, '{}'::jsonb, clock_timestamp(), 0
          )
        `);
      } catch (error) {
        if ((error as { code?: string }).code === '23505') {
          const raced = asRows<{ id: string }>(
            await db.execute(
              sql`SELECT id FROM nexus.retention_runs WHERE idempotency_key = ${input.idempotencyKey} LIMIT 1`,
            ),
          )[0];
          if (raced) {
            const run = await loadRun(raced.id);
            if (run) {
              return run;
            }
          }
        }
        throw error;
      }
      const created = await loadRun(id);
      if (!created) {
        throw new RetentionValidationError('The retention run could not be persisted');
      }
      return created;
    },

    findRun: loadRun,

    async latestRuns(limit) {
      const result = await db.execute(sql`
        SELECT * FROM nexus.retention_runs ORDER BY created_at DESC, id DESC LIMIT ${limit}
      `);
      return asRows<RunRow>(result).map(runFromRow);
    },

    async claimNextRun(ownerId, leaseMs) {
      const result = asRows<{ id: string }>(
        await db.execute(sql`
          WITH candidate AS (
            SELECT id FROM nexus.retention_runs
            WHERE state = 'pending'
               OR (state = 'running'
                   AND (lease_expires_at IS NULL
                        OR lease_expires_at < clock_timestamp()
                        OR lease_owner = ${ownerId}))
            ORDER BY created_at ASC, id ASC
            LIMIT 1
            FOR UPDATE SKIP LOCKED
          )
          UPDATE nexus.retention_runs AS run
          SET state = 'running',
              lease_owner = ${ownerId},
              lease_expires_at = clock_timestamp() + (${leaseMs}::text || ' milliseconds')::interval,
              version = run.version + 1
          FROM candidate
          WHERE run.id = candidate.id
          RETURNING run.id
        `),
      );
      return result[0] ? loadRun(result[0].id) : null;
    },

    async renewLease(id, ownerId, leaseMs) {
      const result = asRows<{ id: string }>(
        await db.execute(sql`
          UPDATE nexus.retention_runs
          SET lease_expires_at = clock_timestamp() + (${leaseMs}::text || ' milliseconds')::interval
          WHERE id = ${id} AND state = 'running' AND lease_owner = ${ownerId}
          RETURNING id
        `),
      );
      return result.length === 1;
    },

    async listExpiredBlobCandidates(cutoff, limit) {
      const result = await db.execute(sql`
        SELECT blob.id AS blob_id, blob.sandbox_id, blob.storage_key, blob.sha256,
               blob.size_bytes,
               (
                 SELECT version.id FROM nexus.document_versions AS version
                 WHERE version.blob_id = blob.id
                 ORDER BY version.version_no DESC
                 LIMIT 1
               ) AS document_version_id
        FROM nexus.blobs AS blob
        WHERE ${eligibleBlobFilter(cutoff)}
        ORDER BY blob.created_at ASC, blob.id ASC
        LIMIT ${limit}
      `);
      return asRows<{
        blob_id: string;
        sandbox_id: string;
        storage_key: string;
        sha256: string;
        size_bytes: string | number;
        document_version_id: string | null;
      }>(result).map((row) => ({
        blobId: row.blob_id,
        sandboxId: row.sandbox_id,
        storageKey: row.storage_key,
        sha256: row.sha256,
        sizeBytes: Number(row.size_bytes),
        documentVersionId: row.document_version_id,
      }));
    },

    async countEligibleBlobs(cutoff) {
      const result = asRows<{ count: string }>(
        await db.execute(sql`
          SELECT count(*)::text AS count FROM nexus.blobs AS blob
          WHERE ${eligibleBlobFilter(cutoff)}
        `),
      );
      return Number(result[0]?.count ?? '0');
    },

    async listPendingTombstones(limit) {
      const result = await db.execute(sql`
        SELECT id, blob_id, sandbox_id, storage_key, size_bytes FROM nexus.retention_tombstones
        WHERE deleted_at IS NULL
        ORDER BY last_attempt_at ASC NULLS FIRST, tombstoned_at ASC, id ASC
        LIMIT ${limit}
      `);
      return asRows<{
        id: string;
        blob_id: string;
        sandbox_id: string;
        storage_key: string;
        size_bytes: string | number;
      }>(result).map((row) => ({
        id: row.id,
        blobId: row.blob_id,
        sandboxId: row.sandbox_id,
        storageKey: row.storage_key,
        sizeBytes: Number(row.size_bytes),
      }));
    },

    async markTombstoneAttempt(id) {
      await db.execute(sql`
        UPDATE nexus.retention_tombstones
        SET attempt_count = attempt_count + 1, last_attempt_at = clock_timestamp()
        WHERE id = ${id} AND deleted_at IS NULL
      `);
    },

    async acquireDeletionLock(sandboxId) {
      const client = await (db as unknown as { $client: Pool }).$client.connect();
      const lockKey = `retention-hold:${sandboxId}`;
      try {
        await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [
          lockKey,
        ]);
      } catch (error) {
        client.release(
          error instanceof Error ? error : new Error(String(error)),
        );
        throw error;
      }
      let released = false;
      return {
        async isAllowed(blobId) {
          const result = await client.query(
            `SELECT 1
             FROM nexus.blobs AS blob
             WHERE blob.sandbox_id = $1 AND blob.id = $2
               AND NOT EXISTS (
                 SELECT 1
                 FROM nexus.document_versions AS version
                 JOIN nexus.documents AS document
                   ON document.sandbox_id = version.sandbox_id
                  AND document.id = version.document_id
                 LEFT JOIN nexus.cases AS linked_case
                   ON linked_case.sandbox_id = document.sandbox_id
                  AND linked_case.id = document.case_id
                 WHERE version.blob_id = blob.id
                   AND (
                     (linked_case.id IS NULL
                       AND document.status NOT IN ('ready', 'rejected', 'failed'))
                     OR (linked_case.id IS NOT NULL
                       AND linked_case.status NOT IN ('resolved', 'escalated', 'cancelled'))
                   )
               )
               AND NOT EXISTS (
                 SELECT 1
                 FROM nexus.document_versions AS version
                 JOIN nexus.documents AS document
                   ON document.sandbox_id = version.sandbox_id
                  AND document.id = version.document_id
                 WHERE version.blob_id = blob.id
                   AND document.case_id IS NOT NULL
                   AND (
                     EXISTS (
                       SELECT 1 FROM nexus.workflow_runs AS run
                       WHERE run.sandbox_id = document.sandbox_id
                         AND run.case_id = document.case_id
                         AND run.status NOT IN ('completed', 'failed', 'cancelled')
                     )
                     OR EXISTS (
                       SELECT 1 FROM nexus.action_executions AS execution
                       WHERE execution.sandbox_id = document.sandbox_id
                         AND execution.case_id = document.case_id
                         AND execution.state IN ('pending', 'in_progress', 'unknown')
                     )
                   )
               )
               AND NOT EXISTS (
                 SELECT 1 FROM nexus.retention_holds AS hold
                 WHERE hold.released_at IS NULL
                   AND (
                     (hold.subject_type = 'blob' AND hold.subject_id = blob.id)
                     OR (hold.subject_type = 'sandbox' AND hold.subject_id = blob.sandbox_id)
                     OR (
                       hold.subject_type = 'document'
                       AND hold.subject_id IN (
                         SELECT version.document_id FROM nexus.document_versions AS version
                         WHERE version.blob_id = blob.id
                       )
                     )
                     OR (
                       hold.subject_type = 'case'
                       AND hold.subject_id IN (
                         SELECT document.case_id
                         FROM nexus.document_versions AS version
                         JOIN nexus.documents AS document
                           ON document.sandbox_id = version.sandbox_id
                          AND document.id = version.document_id
                         WHERE version.blob_id = blob.id AND document.case_id IS NOT NULL
                       )
                     )
                   )
               )
             LIMIT 1`,
            [sandboxId, blobId],
          );
          return (result.rowCount ?? 0) > 0;
        },
        async finalizeTombstone(tombstoneId) {
          await client.query('BEGIN');
          try {
            const rows = await client.query(
              `SELECT size_bytes, deleted_at FROM nexus.retention_tombstones
               WHERE id = $1 FOR UPDATE`,
              [tombstoneId],
            );
            const row = rows.rows[0] as
              | { size_bytes: string | number; deleted_at: Date | null }
              | undefined;
            if (!row) {
              throw new RetentionNotFoundError();
            }
            const sizeBytes = Number(row.size_bytes);
            if (row.deleted_at !== null) {
              await client.query('COMMIT');
              return { alreadyDeleted: true, sizeBytes };
            }
            await client.query(
              `UPDATE nexus.retention_tombstones
               SET deleted_at = clock_timestamp() WHERE id = $1`,
              [tombstoneId],
            );
            await client.query(
              `UPDATE nexus.blob_storage_state
               SET used_bytes = GREATEST(0, used_bytes - $1),
                   updated_at = clock_timestamp()
               WHERE singleton = true`,
              [sizeBytes],
            );
            await client.query('COMMIT');
            return { alreadyDeleted: false, sizeBytes };
          } catch (error) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw error;
          }
        },
        async markAttempt(tombstoneId) {
          await client.query(
            `UPDATE nexus.retention_tombstones
             SET attempt_count = attempt_count + 1,
                 last_attempt_at = clock_timestamp()
             WHERE id = $1 AND deleted_at IS NULL`,
            [tombstoneId],
          );
        },
        async release() {
          if (released) {
            return;
          }
          released = true;
          let unlockError: Error | undefined;
          try {
            await client.query(
              'SELECT pg_advisory_unlock(hashtextextended($1, 0))',
              [lockKey],
            );
          } catch (error) {
            unlockError =
              error instanceof Error ? error : new Error(String(error));
          } finally {
            // Destroy the connection when the unlock could not be confirmed,
            // so a session-level advisory lock cannot leak back into the pool.
            client.release(unlockError);
          }
        },
      };
    },

    async recordTombstone(runId, candidate, cutoff) {
      return db.transaction(async (tx) => {
        // Holds and tombstone creation serialize on the same sandbox key, and
        // eligibility is re-evaluated inside this transaction so a hold or
        // case/document link created after candidate selection blocks deletion.
        await tx.execute(sql`
          SELECT pg_advisory_xact_lock(
            hashtextextended(${`retention-hold:${candidate.sandboxId}`}, 0)
          )
        `);
        const eligible = asRows<{ id: string }>(
          await tx.execute(sql`
            SELECT blob.id
            FROM nexus.blobs AS blob
            WHERE blob.sandbox_id = ${candidate.sandboxId}
              AND blob.id = ${candidate.blobId}
              AND ${eligibleBlobFilter(cutoff)}
            FOR UPDATE
          `),
        );
        if (eligible.length !== 1) {
          return { inserted: false, tombstoneId: null, eligible: false };
        }
        const inserted = asRows<{ id: string }>(
          await tx.execute(sql`
            INSERT INTO nexus.retention_tombstones (
              id, run_id, sandbox_id, blob_id, document_version_id, storage_key,
              sha256, size_bytes, reason, tombstoned_at
            ) VALUES (
              ${randomUUID()}, ${runId}, ${candidate.sandboxId}, ${candidate.blobId},
              ${candidate.documentVersionId}, ${candidate.storageKey},
              ${candidate.sha256}, ${candidate.sizeBytes}, 'expired_raw_blob',
              clock_timestamp()
            )
            ON CONFLICT (blob_id) DO NOTHING
            RETURNING id
          `),
        )[0];
        await tx.execute(sql`
          UPDATE nexus.blobs SET state = 'deleted'
          WHERE id = ${candidate.blobId} AND state = 'available'
        `);
        if (inserted) {
          return { inserted: true, tombstoneId: inserted.id, eligible: true };
        }
        const existing = asRows<{ id: string }>(
          await tx.execute(
            sql`SELECT id FROM nexus.retention_tombstones WHERE blob_id = ${candidate.blobId}`,
          ),
        )[0];
        if (!existing) {
          throw new RetentionValidationError('The retention tombstone is missing');
        }
        return { inserted: false, tombstoneId: existing.id, eligible: true };
      });
    },

    async finalizeTombstone(tombstoneId) {
      return db.transaction(async (tx) => {
        const rows = asRows<{ size_bytes: string | number; deleted_at: Date | null }>(
          await tx.execute(sql`
            SELECT size_bytes, deleted_at FROM nexus.retention_tombstones
            WHERE id = ${tombstoneId} FOR UPDATE
          `),
        );
        const row = rows[0];
        if (!row) {
          throw new RetentionNotFoundError();
        }
        const sizeBytes = Number(row.size_bytes);
        if (row.deleted_at !== null) {
          return { alreadyDeleted: true, sizeBytes };
        }
        await tx.execute(sql`
          UPDATE nexus.retention_tombstones SET deleted_at = clock_timestamp()
          WHERE id = ${tombstoneId}
        `);
        await tx.execute(sql`
          UPDATE nexus.blob_storage_state
          SET used_bytes = GREATEST(0, used_bytes - ${sizeBytes}),
              updated_at = clock_timestamp()
          WHERE singleton = true
        `);
        return { alreadyDeleted: false, sizeBytes };
      });
    },

    async deleteExpiredDiagnostics(cutoff, limit) {
      const result = await db.execute(sql`
        DELETE FROM nexus.trace_events
        WHERE id IN (
          SELECT trace.id FROM nexus.trace_events AS trace
          WHERE trace.created_at < ${cutoff}
            AND (
              trace.run_id IS NULL
              OR NOT EXISTS (
                SELECT 1 FROM nexus.workflow_runs AS run
                WHERE run.id = trace.run_id
                  AND run.status NOT IN ('completed', 'failed', 'cancelled')
              )
            )
          ORDER BY trace.created_at ASC
          LIMIT ${limit}
        )
      `);
      return result.rowCount ?? 0;
    },

    async countExpiredDiagnostics(cutoff) {
      const result = asRows<{ count: string }>(
        await db.execute(sql`
          SELECT count(*)::text AS count FROM nexus.trace_events AS trace
          WHERE trace.created_at < ${cutoff}
            AND (
              trace.run_id IS NULL
              OR NOT EXISTS (
                SELECT 1 FROM nexus.workflow_runs AS run
                WHERE run.id = trace.run_id
                  AND run.status NOT IN ('completed', 'failed', 'cancelled')
              )
            )
        `),
      );
      return Number(result[0]?.count ?? '0');
    },

    async completeRun(input) {
      const result = asRows<RunRow>(
        await db.execute(sql`
          UPDATE nexus.retention_runs
          SET state = 'completed',
              candidates = ${input.candidates},
              tombstoned = ${input.tombstoned},
              blobs_deleted = ${input.blobsDeleted},
              diagnostics_deleted = ${input.diagnosticsDeleted},
              receipt = ${JSON.stringify(input.receipt)}::jsonb,
              lease_owner = NULL,
              lease_expires_at = NULL,
              completed_at = clock_timestamp(),
              version = version + 1
          WHERE id = ${input.id}
            AND state = 'running'
            AND lease_owner = ${input.ownerId}
          RETURNING *
        `),
      );
      const row = result[0];
      if (!row) {
        throw new RetentionValidationError(
          'The retention run lease was lost before completion',
        );
      }
      return runFromRow(row);
    },

    async failRun(id, ownerId, detail) {
      await db.execute(sql`
        UPDATE nexus.retention_runs
        SET state = 'failed', failure_detail = ${detail},
            lease_owner = NULL, lease_expires_at = NULL,
            completed_at = clock_timestamp(), version = version + 1
        WHERE id = ${id}
          AND state = 'running'
          AND lease_owner = ${ownerId}
      `);
    },
  };
}

class RetentionNotFoundError extends Error {
  constructor() {
    super('The retention tombstone does not exist');
  }
}

export function createStorageStatusStore(db: NexusDb): StorageStatusStore {
  return {
    async storageStatus(input): Promise<StorageStatus> {
      const stateRows = asRows<{ used_bytes: string | number }>(
        await db.execute(
          sql`SELECT used_bytes FROM nexus.blob_storage_state WHERE singleton = true`,
        ),
      );
      const counts = asRows<{
        available_count: string;
        available_bytes: string;
        tombstone_count: string;
        pending_tombstones: string;
      }>(
        await db.execute(sql`
          SELECT
            (SELECT count(*)::text FROM nexus.blobs WHERE state = 'available') AS available_count,
            (SELECT COALESCE(sum(size_bytes), 0)::text FROM nexus.blobs WHERE state = 'available') AS available_bytes,
            (SELECT count(*)::text FROM nexus.retention_tombstones) AS tombstone_count,
            (SELECT count(*)::text FROM nexus.retention_tombstones WHERE deleted_at IS NULL) AS pending_tombstones
        `),
      )[0];
      const eligible = asRows<{ count: string }>(
        await db.execute(sql`
          SELECT count(*)::text AS count FROM nexus.blobs AS blob
          WHERE ${eligibleBlobFilter(input.rawBlobCutoff)}
        `),
      );
      const diagnostics = asRows<{ count: string }>(
        await db.execute(sql`
          SELECT count(*)::text AS count FROM nexus.trace_events AS trace
          WHERE trace.created_at < ${input.diagnosticCutoff}
            AND (
              trace.run_id IS NULL
              OR NOT EXISTS (
                SELECT 1 FROM nexus.workflow_runs AS run
                WHERE run.id = trace.run_id
                  AND run.status NOT IN ('completed', 'failed', 'cancelled')
              )
            )
        `),
      );
      const holds = asRows<HoldRow>(
        await db.execute(sql`
          SELECT id, subject_type, subject_id, reason, created_by, created_at, released_at
          FROM nexus.retention_holds
          WHERE released_at IS NULL
          ORDER BY created_at DESC, id DESC
          LIMIT ${input.holdLimit}
        `),
      ).map(holdFromRow);
      const runs = asRows<RunRow>(
        await db.execute(sql`
          SELECT * FROM nexus.retention_runs ORDER BY created_at DESC, id DESC LIMIT ${input.runLimit}
        `),
      ).map(runFromRow);
      return StorageStatusSchema.parse({
        admissionCapBytes: input.admissionCapBytes,
        usedBytes: Number(stateRows[0]?.used_bytes ?? '0'),
        availableBlobCount: Number(counts?.available_count ?? '0'),
        availableBlobBytes: Number(counts?.available_bytes ?? '0'),
        tombstoneCount: Number(counts?.tombstone_count ?? '0'),
        pendingTombstones: Number(counts?.pending_tombstones ?? '0'),
        eligibleBlobCount: Number(eligible[0]?.count ?? '0'),
        expiredDiagnosticCount: Number(diagnostics[0]?.count ?? '0'),
        rawBlobRetentionDays: input.rawBlobRetentionDays,
        diagnosticRetentionDays: input.diagnosticRetentionDays,
        holds,
        latestRuns: runs,
      });
    },
  };
}
