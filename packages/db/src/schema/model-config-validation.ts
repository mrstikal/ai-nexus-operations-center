import {
  boolean,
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

export const modelConfigValidations = nexusSchema.table(
  'model_config_validations',
  {
    id: uuid('id').primaryKey(),
    sandboxId: uuid('sandbox_id')
      .notNull()
      .references(() => sandboxes.id),
    configRevision: text('config_revision').notNull(),
    configHash: text('config_hash').notNull(),
    mode: text('mode').notNull(),
    status: text('status').notNull(),
    keyConfigured: boolean('key_configured').notNull().default(false),
    configContent: jsonb('config_content').notNull(),
    routeChecks: jsonb('route_checks').notNull(),
    privacyZdrOnly: boolean('privacy_zdr_only').notNull(),
    privacyAttestedAt: timestamp('privacy_attested_at', { withTimezone: true }),
    privacyAttestedBy: text('privacy_attested_by'),
    privacyAttestationSource: text('privacy_attestation_source'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    validatedAt: timestamp('validated_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
    version: integer('version').notNull(),
  },
  (table) => [
    uniqueIndex('model_config_validations_identity_key').on(
      table.sandboxId,
      table.configRevision,
      table.configHash,
    ),
    index('model_config_validations_status_idx').on(
      table.sandboxId,
      table.status,
      table.updatedAt,
    ),
  ],
);
