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
import { enterpriseSchema, purchaseOrders, sandboxes, suppliers } from './supply.js';
import { invoices as financeInvoices } from './finance.js';

export const creditNoteDrafts = enterpriseSchema.table(
  'credit_note_drafts',
  {
    id: uuid('id').primaryKey(),
    sandboxId: uuid('sandbox_id')
      .notNull()
      .references(() => sandboxes.id),
    invoiceId: uuid('invoice_id').notNull(),
    supplierId: uuid('supplier_id').notNull(),
    purchaseOrderId: uuid('purchase_order_id').notNull(),
    status: text('status').notNull(),
    amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
    eligibleDiscrepancyMinor: bigint('eligible_discrepancy_minor', {
      mode: 'bigint',
    }).notNull(),
    reason: text('reason').notNull(),
    reportId: uuid('report_id').notNull(),
    reportHash: text('report_hash').notNull(),
    version: integer('version').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('credit_note_drafts_sandbox_id_id_key').on(table.sandboxId, table.id),
    index('credit_note_drafts_sandbox_invoice_idx').on(
      table.sandboxId,
      table.invoiceId,
      table.createdAt,
      table.id,
    ),
    foreignKey({
      columns: [table.sandboxId, table.invoiceId],
      foreignColumns: [financeInvoices.sandboxId, financeInvoices.id],
    }),
    foreignKey({
      columns: [table.sandboxId, table.supplierId],
      foreignColumns: [suppliers.sandboxId, suppliers.id],
    }),
    foreignKey({
      columns: [table.sandboxId, table.purchaseOrderId],
      foreignColumns: [purchaseOrders.sandboxId, purchaseOrders.id],
    }),
    check('credit_note_drafts_status_check', sql`${table.status} = 'draft'`),
    check(
      'credit_note_drafts_amount_check',
      sql`${table.amountMinor} >= 1 AND ${table.amountMinor} <= 1000000000000`,
    ),
    check(
      'credit_note_drafts_eligible_check',
      sql`${table.eligibleDiscrepancyMinor} >= 0 AND ${table.eligibleDiscrepancyMinor} <= 1000000000000`,
    ),
    check(
      'credit_note_drafts_reason_check',
      sql`${table.reason} IN ('return', 'damage', 'overcharge', 'other')`,
    ),
    check(
      'credit_note_drafts_report_hash_check',
      sql`${table.reportHash} ~ '^[a-f0-9]{64}$'`,
    ),
    check('credit_note_drafts_version_check', sql`${table.version} >= 1`),
  ],
);

export type CreditNoteDraftRow = typeof creditNoteDrafts.$inferSelect;
