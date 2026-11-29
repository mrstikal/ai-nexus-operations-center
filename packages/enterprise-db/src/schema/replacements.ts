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

export const replacementShipments = enterpriseSchema.table(
  'replacement_shipments',
  {
    id: uuid('id').primaryKey(),
    sandboxId: uuid('sandbox_id')
      .notNull()
      .references(() => sandboxes.id),
    customerId: uuid('customer_id').notNull(),
    salesOrderId: uuid('sales_order_id').notNull(),
    deliveryId: uuid('delivery_id').notNull(),
    verifiedAddressRef: uuid('verified_address_ref').notNull(),
    status: text('status').notNull(),
    version: integer('version').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('replacement_shipments_sandbox_id_id_key').on(
      table.sandboxId,
      table.id,
    ),
    index('replacement_shipments_sandbox_order_idx').on(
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
      'replacement_shipments_status_check',
      sql`${table.status} = 'allocated'`,
    ),
    check('replacement_shipments_version_check', sql`${table.version} >= 1`),
  ],
);

export const replacementShipmentLines = enterpriseSchema.table(
  'replacement_shipment_lines',
  {
    id: uuid('id').primaryKey(),
    sandboxId: uuid('sandbox_id')
      .notNull()
      .references(() => sandboxes.id),
    replacementShipmentId: uuid('replacement_shipment_id').notNull(),
    salesOrderLineId: uuid('sales_order_line_id').notNull(),
    productId: uuid('product_id').notNull(),
    quantity: integer('quantity').notNull(),
    version: integer('version').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('replacement_shipment_lines_sandbox_id_id_key').on(
      table.sandboxId,
      table.id,
    ),
    uniqueIndex('replacement_shipment_lines_sandbox_shipment_line_key').on(
      table.sandboxId,
      table.replacementShipmentId,
      table.salesOrderLineId,
    ),
    foreignKey({
      columns: [table.sandboxId, table.replacementShipmentId],
      foreignColumns: [replacementShipments.sandboxId, replacementShipments.id],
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
      'replacement_shipment_lines_quantity_check',
      sql`${table.quantity} >= 1 AND ${table.quantity} <= 1000000`,
    ),
    check('replacement_shipment_lines_version_check', sql`${table.version} >= 1`),
  ],
);

export type ReplacementShipmentRow = typeof replacementShipments.$inferSelect;
export type ReplacementShipmentLineRow =
  typeof replacementShipmentLines.$inferSelect;
