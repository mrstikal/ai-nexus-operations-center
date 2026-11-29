import { sql } from 'drizzle-orm/sql';
import {
  check,
  foreignKey,
  index,
  integer,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import {
  customers,
  enterpriseSchema,
  products,
  salesOrderLines,
  salesOrders,
  sandboxes,
} from './supply.js';

export const returnAuthorizations = enterpriseSchema.table(
  'return_authorizations',
  {
    id: uuid('id').primaryKey(),
    sandboxId: uuid('sandbox_id')
      .notNull()
      .references(() => sandboxes.id),
    customerId: uuid('customer_id').notNull(),
    salesOrderId: uuid('sales_order_id').notNull(),
    deliveryId: uuid('delivery_id').notNull(),
    status: text('status').notNull(),
    version: integer('version').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('return_authorizations_sandbox_id_id_key').on(
      table.sandboxId,
      table.id,
    ),
    index('return_authorizations_sandbox_order_idx').on(
      table.sandboxId,
      table.salesOrderId,
      table.createdAt,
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
    check(
      'return_authorizations_status_check',
      sql`${table.status} = 'authorized'`,
    ),
    check('return_authorizations_version_check', sql`${table.version} >= 1`),
  ],
);

export const returnAuthorizationLines = enterpriseSchema.table(
  'return_authorization_lines',
  {
    id: uuid('id').primaryKey(),
    sandboxId: uuid('sandbox_id')
      .notNull()
      .references(() => sandboxes.id),
    returnAuthorizationId: uuid('return_authorization_id').notNull(),
    salesOrderLineId: uuid('sales_order_line_id').notNull(),
    productId: uuid('product_id').notNull(),
    quantity: integer('quantity').notNull(),
    reason: text('reason').notNull(),
    version: integer('version').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('return_authorization_lines_sandbox_id_id_key').on(
      table.sandboxId,
      table.id,
    ),
    uniqueIndex('return_authorization_lines_sandbox_rma_line_key').on(
      table.sandboxId,
      table.returnAuthorizationId,
      table.salesOrderLineId,
    ),
    foreignKey({
      columns: [table.sandboxId, table.returnAuthorizationId],
      foreignColumns: [returnAuthorizations.sandboxId, returnAuthorizations.id],
    }),
    foreignKey({
      columns: [table.sandboxId, table.salesOrderLineId],
      foreignColumns: [salesOrderLines.sandboxId, salesOrderLines.id],
    }),
    foreignKey({
      columns: [table.sandboxId, table.productId],
      foreignColumns: [products.sandboxId, products.id],
    }),
    check(
      'return_authorization_lines_quantity_check',
      sql`${table.quantity} >= 1 AND ${table.quantity} <= 1000000`,
    ),
    check(
      'return_authorization_lines_reason_check',
      sql`${table.reason} IN ('damaged', 'wrong_item', 'not_needed', 'other')`,
    ),
    check('return_authorization_lines_version_check', sql`${table.version} >= 1`),
  ],
);

export type ReturnAuthorizationRow = typeof returnAuthorizations.$inferSelect;
export type ReturnAuthorizationLineRow =
  typeof returnAuthorizationLines.$inferSelect;
