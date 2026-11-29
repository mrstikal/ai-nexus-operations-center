import { sql } from 'drizzle-orm/sql';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { customers, enterpriseSchema, salesOrders, sandboxes } from './supply.js';

export const customerTerms = enterpriseSchema.table(
  'customer_terms',
  {
    id: uuid('id').primaryKey(),
    sandboxId: uuid('sandbox_id')
      .notNull()
      .references(() => sandboxes.id),
    customerId: uuid('customer_id').notNull(),
    returnWindowDays: integer('return_window_days').notNull(),
    replacementWindowDays: integer('replacement_window_days').notNull(),
    addressChangeBeforeDispatch: boolean('address_change_before_dispatch').notNull(),
    paymentTerms: text('payment_terms').notNull(),
    currency: text('currency').notNull(),
    version: integer('version').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('customer_terms_sandbox_id_id_key').on(table.sandboxId, table.id),
    uniqueIndex('customer_terms_sandbox_customer_key').on(
      table.sandboxId,
      table.customerId,
    ),
    foreignKey({
      columns: [table.sandboxId, table.customerId],
      foreignColumns: [customers.sandboxId, customers.id],
    }),
    check(
      'customer_terms_return_window_check',
      sql`${table.returnWindowDays} >= 0 AND ${table.returnWindowDays} <= 60`,
    ),
    check(
      'customer_terms_replacement_window_check',
      sql`${table.replacementWindowDays} >= 0 AND ${table.replacementWindowDays} <= 60`,
    ),
    check(
      'customer_terms_payment_terms_check',
      sql`char_length(${table.paymentTerms}) BETWEEN 1 AND 200`,
    ),
    check('customer_terms_currency_check', sql`${table.currency} = 'EUR'`),
    check('customer_terms_version_check', sql`${table.version} >= 1`),
  ],
);

export const customerCommunications = enterpriseSchema.table(
  'customer_communications',
  {
    id: uuid('id').primaryKey(),
    sandboxId: uuid('sandbox_id')
      .notNull()
      .references(() => sandboxes.id),
    customerId: uuid('customer_id').notNull(),
    salesOrderId: uuid('sales_order_id'),
    direction: text('direction').notNull(),
    channel: text('channel').notNull(),
    subject: text('subject').notNull(),
    body: text('body').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    recordOrigin: text('record_origin').notNull(),
    seedTag: text('seed_tag'),
    version: integer('version').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('customer_communications_sandbox_id_id_key').on(
      table.sandboxId,
      table.id,
    ),
    foreignKey({
      columns: [table.sandboxId, table.customerId],
      foreignColumns: [customers.sandboxId, customers.id],
    }),
    foreignKey({
      columns: [table.sandboxId, table.salesOrderId],
      foreignColumns: [salesOrders.sandboxId, salesOrders.id],
    }),
    index('customer_communications_sandbox_customer_idx').on(
      table.sandboxId,
      table.customerId,
      table.occurredAt,
      table.id,
    ),
    check(
      'customer_communications_direction_check',
      sql`${table.direction} IN ('inbound', 'outbound')`,
    ),
    check(
      'customer_communications_channel_check',
      sql`${table.channel} IN ('email', 'phone', 'portal')`,
    ),
    check(
      'customer_communications_subject_check',
      sql`char_length(${table.subject}) BETWEEN 1 AND 200`,
    ),
    check(
      'customer_communications_body_check',
      sql`char_length(${table.body}) BETWEEN 1 AND 4000`,
    ),
    check(
      'customer_communications_origin_check',
      sql`${table.recordOrigin} IN ('seed_prior', 'runtime')`,
    ),
    check(
      'customer_communications_seed_tag_check',
      sql`${table.seedTag} IS NULL OR char_length(${table.seedTag}) BETWEEN 1 AND 64`,
    ),
    check(
      'customer_communications_tag_origin_check',
      sql`(${table.recordOrigin} = 'seed_prior') = (${table.seedTag} IS NOT NULL)`,
    ),
    check('customer_communications_version_check', sql`${table.version} >= 1`),
  ],
);

export type CustomerTermsRow = typeof customerTerms.$inferSelect;
export type CustomerCommunicationRow = typeof customerCommunications.$inferSelect;
