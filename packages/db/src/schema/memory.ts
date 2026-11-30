import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgSchema,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { MemoryApplicability } from '@nexus/contracts';
import { cases, sandboxes } from './cases.js';
import { evidence } from './evidence.js';

export const nexusSchema = pgSchema('nexus');

export const memoryEntries = nexusSchema.table(
  'memory_entries',
  {
    id: uuid('id').primaryKey(),
    sandboxId: uuid('sandbox_id')
      .notNull()
      .references(() => sandboxes.id),
    caseId: uuid('case_id').notNull(),
    state: text('state').notNull(),
    currentRevisionId: uuid('current_revision_id'),
    reviewDueAt: timestamp('review_due_at', { withTimezone: true }),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    approvedById: text('approved_by_id'),
    requestedById: text('requested_by_id'),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedReason: text('revoked_reason'),
    version: integer('version').notNull(),
    idempotencyKey: uuid('idempotency_key'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('memory_entries_sandbox_id_id_key').on(
      table.sandboxId,
      table.id,
    ),
    uniqueIndex('memory_entries_sandbox_case_key').on(
      table.sandboxId,
      table.caseId,
    ),
    index('memory_entries_sandbox_state_idx').on(
      table.sandboxId,
      table.state,
      table.reviewDueAt,
    ),
    foreignKey({
      columns: [table.sandboxId, table.caseId],
      foreignColumns: [cases.sandboxId, cases.id],
    }),
    check(
      'memory_entries_state_check',
      sql`${table.state} IN ('candidate','approved','expired','revoked')`,
    ),
    check(
      'memory_entries_version_check',
      sql`${table.version} BETWEEN 1 AND 2147483647`,
    ),
    check(
      'memory_entries_approved_check',
      sql`${table.state} <> 'approved'
        OR (${table.reviewDueAt} IS NOT NULL
          AND ${table.approvedAt} IS NOT NULL
          AND ${table.approvedById} IS NOT NULL)`,
    ),
    check(
      'memory_entries_revoked_check',
      sql`${table.state} <> 'revoked' OR ${table.revokedAt} IS NOT NULL`,
    ),
  ],
);

export const memoryRevisions = nexusSchema.table(
  'memory_revisions',
  {
    id: uuid('id').primaryKey(),
    sandboxId: uuid('sandbox_id').notNull(),
    entryId: uuid('entry_id').notNull(),
    revisionNumber: integer('revision_number').notNull(),
    summary: text('summary').notNull(),
    applicability: jsonb('applicability')
      .$type<MemoryApplicability>()
      .notNull(),
    outcome: text('outcome').notNull(),
    sourceCaseVersion: integer('source_case_version').notNull(),
    sourceHash: text('source_hash').notNull(),
    authoredByKind: text('authored_by_kind').notNull(),
    authoredById: text('authored_by_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('memory_revisions_sandbox_id_id_key').on(
      table.sandboxId,
      table.id,
    ),
    uniqueIndex('memory_revisions_entry_revision_key').on(
      table.sandboxId,
      table.entryId,
      table.revisionNumber,
    ),
    index('memory_revisions_entry_idx').on(
      table.sandboxId,
      table.entryId,
      table.revisionNumber,
    ),
    foreignKey({
      columns: [table.sandboxId, table.entryId],
      foreignColumns: [memoryEntries.sandboxId, memoryEntries.id],
    }),
    check(
      'memory_revisions_revision_check',
      sql`${table.revisionNumber} BETWEEN 1 AND 1000000`,
    ),
    check(
      'memory_revisions_summary_check',
      sql`char_length(${table.summary}) BETWEEN 1 AND 4000`,
    ),
    check(
      'memory_revisions_outcome_check',
      sql`${table.outcome} IN ('resolved','escalated','cancelled')`,
    ),
    check(
      'memory_revisions_source_hash_check',
      sql`${table.sourceHash} ~ '^[a-f0-9]{64}$'`,
    ),
    check(
      'memory_revisions_author_check',
      sql`${table.authoredByKind} IN ('human','system')
        AND char_length(${table.authoredById}) BETWEEN 1 AND 128`,
    ),
  ],
);

export const memoryEvidence = nexusSchema.table(
  'memory_evidence',
  {
    id: uuid('id').primaryKey(),
    sandboxId: uuid('sandbox_id').notNull(),
    entryId: uuid('entry_id').notNull(),
    revisionId: uuid('revision_id').notNull(),
    evidenceId: uuid('evidence_id').notNull(),
    relation: text('relation').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('memory_evidence_sandbox_id_id_key').on(
      table.sandboxId,
      table.id,
    ),
    uniqueIndex('memory_evidence_revision_evidence_key').on(
      table.sandboxId,
      table.revisionId,
      table.evidenceId,
    ),
    index('memory_evidence_entry_idx').on(table.sandboxId, table.entryId),
    foreignKey({
      columns: [table.sandboxId, table.entryId],
      foreignColumns: [memoryEntries.sandboxId, memoryEntries.id],
    }),
    foreignKey({
      columns: [table.sandboxId, table.revisionId],
      foreignColumns: [memoryRevisions.sandboxId, memoryRevisions.id],
    }),
    foreignKey({
      columns: [table.sandboxId, table.evidenceId],
      foreignColumns: [evidence.sandboxId, evidence.id],
    }),
    check(
      'memory_evidence_relation_check',
      sql`${table.relation} IN ('case_evidence','projection')`,
    ),
  ],
);

export const memoryFeedback = nexusSchema.table(
  'memory_feedback',
  {
    id: uuid('id').primaryKey(),
    sandboxId: uuid('sandbox_id').notNull(),
    entryId: uuid('entry_id').notNull(),
    revisionId: uuid('revision_id').notNull(),
    actorId: text('actor_id').notNull(),
    rating: text('rating').notNull(),
    comment: text('comment'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('memory_feedback_sandbox_id_id_key').on(
      table.sandboxId,
      table.id,
    ),
    uniqueIndex('memory_feedback_actor_revision_key').on(
      table.sandboxId,
      table.revisionId,
      table.actorId,
    ),
    foreignKey({
      columns: [table.sandboxId, table.entryId],
      foreignColumns: [memoryEntries.sandboxId, memoryEntries.id],
    }),
    foreignKey({
      columns: [table.sandboxId, table.revisionId],
      foreignColumns: [memoryRevisions.sandboxId, memoryRevisions.id],
    }),
    check(
      'memory_feedback_rating_check',
      sql`${table.rating} IN ('helpful','not_helpful')`,
    ),
    check(
      'memory_feedback_comment_check',
      sql`${table.comment} IS NULL
        OR char_length(${table.comment}) BETWEEN 1 AND 500`,
    ),
  ],
);

export type MemoryEntryRow = typeof memoryEntries.$inferSelect;
export type MemoryRevisionRow = typeof memoryRevisions.$inferSelect;
