import {
  bigint,
  index,
  integer,
  jsonb,
  pgSchema,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const nexusSchema = pgSchema('nexus');

export const retentionHolds = nexusSchema.table(
  'retention_holds',
  {
    id: uuid('id').primaryKey(),
    subjectType: text('subject_type').notNull(),
    subjectId: uuid('subject_id').notNull(),
    reason: text('reason').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    releasedAt: timestamp('released_at', { withTimezone: true }),
  },
  (table) => [
    index('retention_holds_subject_idx').on(
      table.subjectType,
      table.subjectId,
      table.releasedAt,
    ),
  ],
);

export const retentionTombstones = nexusSchema.table(
  'retention_tombstones',
  {
    id: uuid('id').primaryKey(),
    runId: uuid('run_id').notNull(),
    sandboxId: uuid('sandbox_id').notNull(),
    blobId: uuid('blob_id').notNull(),
    documentVersionId: uuid('document_version_id'),
    storageKey: text('storage_key').notNull(),
    sha256: text('sha256').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    reason: text('reason').notNull(),
    tombstonedAt: timestamp('tombstoned_at', { withTimezone: true }).notNull(),
    attemptCount: integer('attempt_count').notNull(),
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('retention_tombstones_blob_key').on(table.blobId),
  ],
);

export const retentionRuns = nexusSchema.table(
  'retention_runs',
  {
    id: uuid('id').primaryKey(),
    idempotencyKey: uuid('idempotency_key').notNull(),
    requestedBy: text('requested_by').notNull(),
    mode: text('mode').notNull(),
    state: text('state').notNull(),
    batchSize: integer('batch_size').notNull(),
    candidates: integer('candidates').notNull(),
    tombstoned: integer('tombstoned').notNull(),
    blobsDeleted: integer('blobs_deleted').notNull(),
    diagnosticsDeleted: integer('diagnostics_deleted').notNull(),
    failureDetail: text('failure_detail'),
    receipt: jsonb('receipt').notNull(),
    leaseOwner: text('lease_owner'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    version: integer('version').notNull(),
  },
  (table) => [
    index('retention_runs_pending_idx').on(table.state, table.createdAt),
    uniqueIndex('retention_runs_idempotency_key').on(table.idempotencyKey),
  ],
);
