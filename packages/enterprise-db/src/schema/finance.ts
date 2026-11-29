import { sql } from 'drizzle-orm/sql';
import {
  bigint,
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
  enterpriseSchema,
  products,
  purchaseOrders,
  sandboxes,
  suppliers,
} from './supply.js';

const invoiceNumberPattern = '^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,63}$';
const hashPattern = '^[a-f0-9]{64}$';
const moneyCeiling = 1000000000000;
const quantityCeiling = 1000000;

export const deliveries = enterpriseSchema.table(
  'deliveries',
  {
    id: uuid('id').primaryKey(),
    sandboxId: uuid('sandbox_id')
      .notNull()
      .references(() => sandboxes.id),
    reference: text('reference').notNull(),
    normalizedReference: text('normalized_reference').notNull(),
    supplierId: uuid('supplier_id').notNull(),
    purchaseOrderId: uuid('purchase_order_id').notNull(),
    status: text('status').notNull(),
    deliveryDate: timestamp('delivery_date', { withTimezone: true }).notNull(),
    documentKeySha256: text('document_key_sha256'),
    version: integer('version').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('deliveries_sandbox_id_id_key').on(table.sandboxId, table.id),
    uniqueIndex('deliveries_sandbox_supplier_identity_key').on(
      table.sandboxId,
      table.supplierId,
      table.normalizedReference,
    ),
    uniqueIndex('deliveries_sandbox_supplier_document_key').on(
      table.sandboxId,
      table.supplierId,
      table.documentKeySha256,
    ),
    foreignKey({
      columns: [table.sandboxId, table.supplierId],
      foreignColumns: [suppliers.sandboxId, suppliers.id],
    }),
    foreignKey({
      columns: [table.sandboxId, table.purchaseOrderId],
      foreignColumns: [purchaseOrders.sandboxId, purchaseOrders.id],
    }),
    index('deliveries_sandbox_order_idx').on(
      table.sandboxId,
      table.purchaseOrderId,
      table.deliveryDate,
    ),
    check(
      'deliveries_reference_check',
      sql`${table.reference} ~ ${sql.raw(`'${invoiceNumberPattern}'`)}`,
    ),
    check(
      'deliveries_normalized_reference_check',
      sql`${table.normalizedReference} ~ '^[A-Z0-9]{1,64}$'`,
    ),
    check(
      'deliveries_status_check',
      sql`${table.status} IN ('staged', 'registered', 'void')`,
    ),
    check(
      'deliveries_document_key_check',
      sql`${table.documentKeySha256} IS NULL OR ${table.documentKeySha256} ~ ${sql.raw(`'${hashPattern}'`)}`,
    ),
    check('deliveries_version_check', sql`${table.version} >= 0`),
  ],
);

export const deliveryLines = enterpriseSchema.table(
  'delivery_lines',
  {
    id: uuid('id').primaryKey(),
    sandboxId: uuid('sandbox_id')
      .notNull()
      .references(() => sandboxes.id),
    deliveryId: uuid('delivery_id').notNull(),
    lineNumber: integer('line_number').notNull(),
    productId: uuid('product_id').notNull(),
    quantity: integer('quantity').notNull(),
    version: integer('version').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('delivery_lines_sandbox_id_id_key').on(
      table.sandboxId,
      table.id,
    ),
    uniqueIndex('delivery_lines_sandbox_delivery_line_key').on(
      table.sandboxId,
      table.deliveryId,
      table.lineNumber,
    ),
    foreignKey({
      columns: [table.sandboxId, table.deliveryId],
      foreignColumns: [deliveries.sandboxId, deliveries.id],
    }),
    foreignKey({
      columns: [table.sandboxId, table.productId],
      foreignColumns: [products.sandboxId, products.id],
    }),
    check(
      'delivery_lines_line_number_check',
      sql`${table.lineNumber} >= 1 AND ${table.lineNumber} <= 999`,
    ),
    check(
      'delivery_lines_quantity_check',
      sql`${table.quantity} >= 1 AND ${table.quantity} <= ${sql.raw(String(quantityCeiling))}`,
    ),
    check('delivery_lines_version_check', sql`${table.version} >= 0`),
  ],
);

export const invoices = enterpriseSchema.table(
  'invoices',
  {
    id: uuid('id').primaryKey(),
    sandboxId: uuid('sandbox_id')
      .notNull()
      .references(() => sandboxes.id),
    reference: text('reference').notNull(),
    normalizedNumber: text('normalized_number').notNull(),
    supplierId: uuid('supplier_id').notNull(),
    purchaseOrderId: uuid('purchase_order_id'),
    status: text('status').notNull(),
    holdReason: text('hold_reason'),
    currency: text('currency').notNull(),
    invoiceDate: timestamp('invoice_date', { withTimezone: true }).notNull(),
    netMinor: bigint('net_minor', { mode: 'bigint' }).notNull(),
    taxMinor: bigint('tax_minor', { mode: 'bigint' }).notNull(),
    grossMinor: bigint('gross_minor', { mode: 'bigint' }).notNull(),
    version: integer('version').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('invoices_sandbox_id_id_key').on(table.sandboxId, table.id),
    uniqueIndex('invoices_sandbox_supplier_identity_key').on(
      table.sandboxId,
      table.supplierId,
      table.normalizedNumber,
      table.currency,
    ),
    foreignKey({
      columns: [table.sandboxId, table.supplierId],
      foreignColumns: [suppliers.sandboxId, suppliers.id],
    }),
    foreignKey({
      columns: [table.sandboxId, table.purchaseOrderId],
      foreignColumns: [purchaseOrders.sandboxId, purchaseOrders.id],
    }),
    index('invoices_sandbox_order_status_idx').on(
      table.sandboxId,
      table.purchaseOrderId,
      table.status,
    ),
    index('invoices_sandbox_supplier_status_idx').on(
      table.sandboxId,
      table.supplierId,
      table.status,
    ),
    check(
      'invoices_reference_check',
      sql`${table.reference} ~ ${sql.raw(`'${invoiceNumberPattern}'`)}`,
    ),
    check(
      'invoices_normalized_number_check',
      sql`${table.normalizedNumber} ~ '^[A-Z0-9]{1,64}$'`,
    ),
    check(
      'invoices_status_check',
      sql`${table.status} IN ('staged', 'reconciled', 'on_hold', 'void')`,
    ),
    check(
      'invoices_hold_reason_check',
      sql`${table.holdReason} IS NULL OR ${table.holdReason} IN ('duplicate', 'price_mismatch', 'missing_receipt', 'quantity_mismatch', 'tax_mismatch', 'other')`,
    ),
    check(
      'invoices_hold_reason_status_check',
      sql`(${table.status} = 'on_hold') = (${table.holdReason} IS NOT NULL)`,
    ),
    check('invoices_currency_check', sql`${table.currency} = 'EUR'`),
    check(
      'invoices_net_check',
      sql`${table.netMinor} >= 0 AND ${table.netMinor} <= ${sql.raw(String(moneyCeiling))}`,
    ),
    check(
      'invoices_tax_check',
      sql`${table.taxMinor} >= 0 AND ${table.taxMinor} <= ${sql.raw(String(moneyCeiling))}`,
    ),
    check(
      'invoices_gross_check',
      sql`${table.grossMinor} >= 0 AND ${table.grossMinor} <= ${sql.raw(String(moneyCeiling))}
          AND ${table.grossMinor} = ${table.netMinor} + ${table.taxMinor}`,
    ),
    check('invoices_version_check', sql`${table.version} >= 0`),
  ],
);

export const invoiceLines = enterpriseSchema.table(
  'invoice_lines',
  {
    id: uuid('id').primaryKey(),
    sandboxId: uuid('sandbox_id')
      .notNull()
      .references(() => sandboxes.id),
    invoiceId: uuid('invoice_id').notNull(),
    lineNumber: integer('line_number').notNull(),
    productId: uuid('product_id').notNull(),
    quantity: integer('quantity').notNull(),
    unitPriceMinor: bigint('unit_price_minor', { mode: 'bigint' }).notNull(),
    netMinor: bigint('net_minor', { mode: 'bigint' }).notNull(),
    taxRateBp: integer('tax_rate_bp').notNull(),
    taxMinor: bigint('tax_minor', { mode: 'bigint' }).notNull(),
    grossMinor: bigint('gross_minor', { mode: 'bigint' }).notNull(),
    currency: text('currency').notNull(),
    version: integer('version').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('invoice_lines_sandbox_id_id_key').on(
      table.sandboxId,
      table.id,
    ),
    uniqueIndex('invoice_lines_sandbox_invoice_line_key').on(
      table.sandboxId,
      table.invoiceId,
      table.lineNumber,
    ),
    foreignKey({
      columns: [table.sandboxId, table.invoiceId],
      foreignColumns: [invoices.sandboxId, invoices.id],
    }),
    foreignKey({
      columns: [table.sandboxId, table.productId],
      foreignColumns: [products.sandboxId, products.id],
    }),
    check(
      'invoice_lines_line_number_check',
      sql`${table.lineNumber} >= 1 AND ${table.lineNumber} <= 999`,
    ),
    check(
      'invoice_lines_quantity_check',
      sql`${table.quantity} >= 1 AND ${table.quantity} <= ${sql.raw(String(quantityCeiling))}`,
    ),
    check(
      'invoice_lines_unit_price_check',
      sql`${table.unitPriceMinor} >= 0 AND ${table.unitPriceMinor} <= ${sql.raw(String(moneyCeiling))}`,
    ),
    check(
      'invoice_lines_net_check',
      sql`${table.netMinor} = ${table.quantity}::bigint * ${table.unitPriceMinor}
          AND ${table.netMinor} <= ${sql.raw(String(moneyCeiling))}`,
    ),
    check(
      'invoice_lines_tax_rate_check',
      sql`${table.taxRateBp} >= 0 AND ${table.taxRateBp} <= 10000`,
    ),
    check(
      'invoice_lines_tax_check',
      sql`${table.taxMinor} = (${table.netMinor} * ${table.taxRateBp} + 5000) / 10000`,
    ),
    check(
      'invoice_lines_gross_check',
      sql`${table.grossMinor} = ${table.netMinor} + ${table.taxMinor}
          AND ${table.grossMinor} <= ${sql.raw(String(moneyCeiling))}`,
    ),
    check('invoice_lines_currency_check', sql`${table.currency} = 'EUR'`),
    check('invoice_lines_version_check', sql`${table.version} >= 0`),
  ],
);

export const invoiceDocumentKeys = enterpriseSchema.table(
  'invoice_document_keys',
  {
    id: uuid('id').primaryKey(),
    sandboxId: uuid('sandbox_id')
      .notNull()
      .references(() => sandboxes.id),
    invoiceId: uuid('invoice_id').notNull(),
    documentKey: text('document_key').notNull(),
    contentSha256: text('content_sha256').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('invoice_document_keys_sandbox_id_id_key').on(
      table.sandboxId,
      table.id,
    ),
    uniqueIndex('invoice_document_keys_sandbox_document_key').on(
      table.sandboxId,
      table.documentKey,
    ),
    uniqueIndex('invoice_document_keys_sandbox_content_hash').on(
      table.sandboxId,
      table.contentSha256,
    ),
    foreignKey({
      columns: [table.sandboxId, table.invoiceId],
      foreignColumns: [invoices.sandboxId, invoices.id],
    }),
    check(
      'invoice_document_keys_document_key_check',
      sql`char_length(${table.documentKey}) BETWEEN 1 AND 200`,
    ),
    check(
      'invoice_document_keys_content_hash_check',
      sql`${table.contentSha256} ~ ${sql.raw(`'${hashPattern}'`)}`,
    ),
  ],
);

export type DeliveryRow = typeof deliveries.$inferSelect;
export type DeliveryLineRow = typeof deliveryLines.$inferSelect;
export type InvoiceRow = typeof invoices.$inferSelect;
export type InvoiceLineRow = typeof invoiceLines.$inferSelect;
export type InvoiceDocumentKeyRow = typeof invoiceDocumentKeys.$inferSelect;
