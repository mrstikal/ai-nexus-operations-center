import {
  index,
  integer,
  jsonb,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { nexusSchema } from './cases.js';

export const demoLaunches = nexusSchema.table(
  'demo_launches',
  {
    id: uuid('id').primaryKey(),
    sandboxId: uuid('sandbox_id').notNull(),
    scenarioId: text('scenario_id').notNull(),
    actorId: text('actor_id').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    requestHash: text('request_hash').notNull(),
    caseId: uuid('case_id').notNull(),
    documentId: uuid('document_id').notNull(),
    eventId: uuid('event_id').notNull(),
    response: jsonb('response').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
    version: integer('version').notNull(),
  },
  (table) => [
    uniqueIndex('demo_launches_actor_key').on(
      table.sandboxId,
      table.actorId,
      table.idempotencyKey,
    ),
    uniqueIndex('demo_launches_sandbox_id_id_key').on(table.sandboxId, table.id),
    index('demo_launches_scenario_idx').on(
      table.sandboxId,
      table.scenarioId,
      table.createdAt,
    ),
  ],
);

export const demoLaunchClaims = nexusSchema.table(
  'demo_launch_claims',
  {
    id: uuid('id').primaryKey(),
    sandboxId: uuid('sandbox_id').notNull(),
    launchId: uuid('launch_id').notNull(),
    fixtureKey: text('fixture_key').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('demo_launch_claims_fixture_key').on(
      table.sandboxId,
      table.fixtureKey,
    ),
    index('demo_launch_claims_launch_idx').on(table.sandboxId, table.launchId),
  ],
);
