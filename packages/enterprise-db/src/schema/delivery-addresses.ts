import { sql } from 'drizzle-orm/sql';
import {
  check,
  foreignKey,
  integer,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { enterpriseSchema, salesOrders, sandboxes } from './supply.js';

export const salesOrderDeliveryAddresses = enterpriseSchema.table(
  'sales_order_delivery_addresses',
  {
    id: uuid('id').primaryKey(),
    sandboxId: uuid('sandbox_id')
      .notNull()
      .references(() => sandboxes.id),
    salesOrderId: uuid('sales_order_id').notNull(),
    line1: text('line1').notNull(),
    line2: text('line2'),
    city: text('city').notNull(),
    postalCode: text('postal_code').notNull(),
    countryCode: text('country_code').notNull(),
    version: integer('version').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('sales_order_delivery_addresses_sandbox_id_id_key').on(
      table.sandboxId,
      table.id,
    ),
    uniqueIndex('sales_order_delivery_addresses_sandbox_order_key').on(
      table.sandboxId,
      table.salesOrderId,
    ),
    foreignKey({
      columns: [table.sandboxId, table.salesOrderId],
      foreignColumns: [salesOrders.sandboxId, salesOrders.id],
    }),
    check(
      'sales_order_delivery_addresses_line1_check',
      sql`char_length(${table.line1}) BETWEEN 1 AND 200`,
    ),
    check(
      'sales_order_delivery_addresses_line2_check',
      sql`${table.line2} IS NULL OR char_length(${table.line2}) BETWEEN 1 AND 200`,
    ),
    check(
      'sales_order_delivery_addresses_city_check',
      sql`char_length(${table.city}) BETWEEN 1 AND 100`,
    ),
    check(
      'sales_order_delivery_addresses_postal_code_check',
      sql`char_length(${table.postalCode}) BETWEEN 2 AND 20 AND ${table.postalCode} ~ '^[A-Za-z0-9][A-Za-z0-9 -]*$'`,
    ),
    check(
      'sales_order_delivery_addresses_country_check',
      sql`${table.countryCode} ~ '^[A-Z]{2}$'`,
    ),
    check(
      'sales_order_delivery_addresses_version_check',
      sql`${table.version} >= 1`,
    ),
  ],
);

export type SalesOrderDeliveryAddressRow =
  typeof salesOrderDeliveryAddresses.$inferSelect;
