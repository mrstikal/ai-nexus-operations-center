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
import { sandboxes } from './cases.js';

export const nexusSchema = pgSchema('nexus');

/**
 * Offline evaluation runs (F52). The run row is the immutable dataset/config
 * identity and aggregate summary; each case result keeps its own fresh logical
 * case sandbox id and actual deterministic output. Evaluation rows are
 * diagnostic and never authorize or mutate business state.
 */
export const evaluationRuns = nexusSchema.table(
  'evaluation_runs',
  {
    id: uuid('id').primaryKey(),
    sandboxId: uuid('sandbox_id')
      .notNull()
      .references(() => sandboxes.id),
    datasetVersion: text('dataset_version').notNull(),
    datasetHash: text('dataset_hash').notNull(),
    mode: text('mode').notNull(),
    status: text('status').notNull(),
    exitCode: integer('exit_code').notNull(),
    softwareRevision: text('software_revision').notNull(),
    seed: text('seed').notNull(),
    environment: jsonb('environment').$type<Record<string, unknown>>().notNull(),
    summary: jsonb('summary').$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('evaluation_runs_sandbox_id_id_key').on(table.sandboxId, table.id),
    index('evaluation_runs_dataset_idx').on(
      table.sandboxId,
      table.datasetVersion,
      table.createdAt,
    ),
  ],
);

export const evaluationResults = nexusSchema.table(
  'evaluation_results',
  {
    id: uuid('id').primaryKey(),
    sandboxId: uuid('sandbox_id')
      .notNull()
      .references(() => sandboxes.id),
    runId: uuid('run_id').notNull(),
    ordinal: integer('ordinal').notNull(),
    caseSandboxId: uuid('case_sandbox_id').notNull(),
    caseId: text('case_id').notNull(),
    scenario: text('scenario').notNull(),
    status: text('status').notNull(),
    actual: jsonb('actual').$type<Record<string, unknown>>().notNull(),
    labels: jsonb('labels').$type<Record<string, unknown>>().notNull(),
    metrics: jsonb('metrics').$type<Record<string, unknown>>().notNull(),
    failureCodes: jsonb('failure_codes').$type<string[]>().notNull(),
    costMicrousd: bigint('cost_microusd', { mode: 'bigint' }).notNull(),
    costBasis: text('cost_basis').notNull(),
    durationMs: integer('duration_ms').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('evaluation_results_run_case_key').on(table.runId, table.caseId),
    index('evaluation_results_run_idx').on(table.runId, table.createdAt),
    index('evaluation_results_case_idx').on(table.sandboxId, table.caseId),
  ],
);
