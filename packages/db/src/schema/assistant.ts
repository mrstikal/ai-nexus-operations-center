import {
  bigint,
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
import { sql } from 'drizzle-orm';
import type { AssistantCitation } from '@nexus/contracts';
import { cases, sandboxes } from './cases.js';

export const nexusSchema = pgSchema('nexus');

export const assistantConversations = nexusSchema.table(
  'assistant_conversations',
  {
    id: uuid('id').primaryKey(),
    sandboxId: uuid('sandbox_id')
      .notNull()
      .references(() => sandboxes.id),
    caseId: uuid('case_id'),
    title: text('title').notNull(),
    version: integer('version').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('assistant_conversations_sandbox_id_id_key').on(
      table.sandboxId,
      table.id,
    ),
    index('assistant_conversations_sandbox_created_idx').on(
      table.sandboxId,
      table.createdAt,
      table.id,
    ),
    foreignKey({
      columns: [table.sandboxId, table.caseId],
      foreignColumns: [cases.sandboxId, cases.id],
    }),
    check(
      'assistant_conversations_version_check',
      sql`${table.version} BETWEEN 1 AND 2147483647`,
    ),
  ],
);

export const assistantRuns = nexusSchema.table(
  'assistant_runs',
  {
    id: uuid('id').primaryKey(),
    sandboxId: uuid('sandbox_id').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    caseId: uuid('case_id'),
    status: text('status').notNull(),
    mode: text('mode').notNull(),
    admissionId: uuid('admission_id'),
    executionContext: jsonb('execution_context').$type<Record<string, unknown>>(),
    configRevision: text('config_revision').notNull(),
    maxMicrousd: bigint('max_microusd', { mode: 'bigint' }).notNull(),
    question: text('question').notNull(),
    idempotencyKey: uuid('idempotency_key'),
    answer: text('answer'),
    citations: jsonb('citations').$type<AssistantCitation[]>().notNull(),
    costAmountMicrousd: bigint('cost_amount_microusd', {
      mode: 'bigint',
    }),
    costBasis: text('cost_basis'),
    errorCode: text('error_code'),
    version: integer('version').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('assistant_runs_sandbox_id_id_key').on(
      table.sandboxId,
      table.id,
    ),
    index('assistant_runs_conversation_idx').on(
      table.sandboxId,
      table.conversationId,
      table.createdAt,
    ),
    foreignKey({
      columns: [table.sandboxId, table.conversationId],
      foreignColumns: [assistantConversations.sandboxId, assistantConversations.id],
    }),
    foreignKey({
      columns: [table.sandboxId, table.caseId],
      foreignColumns: [cases.sandboxId, cases.id],
    }),
    check(
      'assistant_runs_status_check',
      sql`${table.status} IN ('queued','running','completed','failed','cancelled')`,
    ),
    check(
      'assistant_runs_mode_check',
      sql`${table.mode} IN ('replay','live')`,
    ),
    check(
      'assistant_runs_version_check',
      sql`${table.version} BETWEEN 1 AND 2147483647`,
    ),
    check(
      'assistant_runs_cost_check',
      sql`${table.costAmountMicrousd} IS NULL OR ${table.costAmountMicrousd} >= 0`,
    ),
  ],
);

export const assistantMessages = nexusSchema.table(
  'assistant_messages',
  {
    id: uuid('id').primaryKey(),
    sandboxId: uuid('sandbox_id').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    runId: uuid('run_id'),
    role: text('role').notNull(),
    content: text('content').notNull(),
    citations: jsonb('citations').$type<AssistantCitation[]>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('assistant_messages_sandbox_id_id_key').on(
      table.sandboxId,
      table.id,
    ),
    index('assistant_messages_conversation_idx').on(
      table.sandboxId,
      table.conversationId,
      table.createdAt,
      table.id,
    ),
    foreignKey({
      columns: [table.sandboxId, table.conversationId],
      foreignColumns: [assistantConversations.sandboxId, assistantConversations.id],
    }),
    foreignKey({
      columns: [table.sandboxId, table.runId],
      foreignColumns: [assistantRuns.sandboxId, assistantRuns.id],
    }),
    check(
      'assistant_messages_role_check',
      sql`${table.role} IN ('user','assistant')`,
    ),
    check(
      'assistant_messages_content_check',
      sql`char_length(${table.content}) BETWEEN 1 AND 8000`,
    ),
  ],
);

export const assistantRunEvents = nexusSchema.table(
  'assistant_run_events',
  {
    id: uuid('id').primaryKey(),
    sandboxId: uuid('sandbox_id').notNull(),
    runId: uuid('run_id').notNull(),
    sequence: bigint('sequence', { mode: 'number' }).notNull(),
    event: text('event').notNull(),
    data: jsonb('data').$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('assistant_run_events_run_sequence_key').on(
      table.sandboxId,
      table.runId,
      table.sequence,
    ),
    foreignKey({
      columns: [table.sandboxId, table.runId],
      foreignColumns: [assistantRuns.sandboxId, assistantRuns.id],
    }),
    check(
      'assistant_run_events_event_check',
      sql`${table.event} IN ('status','tool','text_delta','final','error')`,
    ),
    check(
      'assistant_run_events_sequence_check',
      sql`${table.sequence} BETWEEN 1 AND 2147483647`,
    ),
  ],
);

export type AssistantConversationRow =
  typeof assistantConversations.$inferSelect;
export type AssistantRunRow = typeof assistantRuns.$inferSelect;
export type AssistantMessageRow = typeof assistantMessages.$inferSelect;
export type AssistantRunEventRow = typeof assistantRunEvents.$inferSelect;
