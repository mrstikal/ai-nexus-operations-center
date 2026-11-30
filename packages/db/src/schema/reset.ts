import {
  boolean,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const nexusSchema = pgSchema('nexus');

export const maintenanceState = nexusSchema.table('maintenance_state', {
  singleton: boolean('singleton').primaryKey(),
  enabled: boolean('enabled').notNull(),
  resetId: uuid('reset_id'),
  version: integer('version').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
});

export const sandboxResets = nexusSchema.table(
  'sandbox_resets',
  {
    id: uuid('id').primaryKey(),
    idempotencyKey: uuid('idempotency_key').notNull(),
    requestHash: text('request_hash').notNull(),
    requestedBy: text('requested_by').notNull(),
    reason: text('reason').notNull(),
    state: text('state').notNull(),
    step: text('step').notNull(),
    sourceSandboxId: uuid('source_sandbox_id').notNull(),
    targetSandboxId: uuid('target_sandbox_id'),
    targetEnterpriseSandboxId: uuid('target_enterprise_sandbox_id'),
    failureCode: text('failure_code'),
    failureDetail: text('failure_detail'),
    leaseOwner: text('lease_owner'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
    version: integer('version').notNull(),
  },
  (table) => [
    uniqueIndex('sandbox_resets_idempotency_key').on(table.idempotencyKey),
    index('sandbox_resets_latest_idx').on(table.createdAt, table.id),
  ],
);

export const sandboxResetSteps = nexusSchema.table(
  'sandbox_reset_steps',
  {
    resetId: uuid('reset_id').notNull(),
    step: text('step').notNull(),
    expectedPriorState: text('expected_prior_state').notNull(),
    receipt: jsonb('receipt').notNull(),
    attemptCount: integer('attempt_count').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.resetId, table.step] }),
  ],
);
