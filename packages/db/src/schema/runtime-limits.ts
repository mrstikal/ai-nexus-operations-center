import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  jsonb,
  pgSchema,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { RuntimeLimitConfig } from '@nexus/contracts';
import { sandboxes } from './cases.js';

export const nexusSchema = pgSchema('nexus');

/**
 * Immutable runtime workflow limit revisions. A revision is created as a
 * candidate, may be activated once, and is retired when a newer revision is
 * activated. Workflow runs resolve and pin the active revision when they are
 * scheduled; an already-created run is never rewritten.
 */
export const runtimeLimitRevisions = nexusSchema.table(
  'runtime_limit_revisions',
  {
    id: uuid('id').primaryKey(),
    sandboxId: uuid('sandbox_id')
      .notNull()
      .references(() => sandboxes.id),
    revision: text('revision').notNull(),
    config: jsonb('config').$type<RuntimeLimitConfig>().notNull(),
    configHash: text('config_hash').notNull(),
    status: text('status').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
    activatedAt: timestamp('activated_at', { withTimezone: true }),
    retiredAt: timestamp('retired_at', { withTimezone: true }),
    version: integer('version').notNull(),
  },
  (table) => [
    uniqueIndex('runtime_limit_revisions_identity_key').on(table.sandboxId, table.revision),
    uniqueIndex('runtime_limit_revisions_active_key')
      .on(table.sandboxId)
      .where(sql`${table.status} = 'active'`),
    index('runtime_limit_revisions_status_idx').on(
      table.sandboxId,
      table.status,
      table.updatedAt,
    ),
  ],
);
