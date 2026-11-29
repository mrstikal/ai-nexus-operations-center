import { z } from 'zod';
import {
  HashSchema,
  IsoUtcTimestampSchema,
  JsonValueSchema,
  MoneyAmountMinorSchema,
  UuidSchema,
} from './common.js';

/** Deterministic three-way reconciliation for scenario B (F33). */
export const RECONCILIATION_RULE_VERSION = 'reconciliation-v1';

/** Compiled hard limits; the bundle may tighten, never widen them. */
export const PRICE_TOLERANCE_MINOR_PER_UNIT = 1n;
export const NET_TOLERANCE_MINOR = 100n;
export const TAX_TOLERANCE_MINOR_PER_LINE = 1n;

export const RECONCILIATION_RULE_IDS = [
  'B-IDENT-001',
  'B-IDENT-002',
  'B-DATA-001',
  'B-ARITH-001',
  'B-ARITH-002',
  'B-CURR-001',
  'B-SUP-001',
  'B-PO-001',
  'B-PO-002',
  'B-QTY-001',
  'B-QTY-002',
  'B-PRICE-001',
  'B-NET-001',
  'B-TAX-001',
] as const;
export const ReconciliationRuleIdSchema = z.enum(RECONCILIATION_RULE_IDS);
export type ReconciliationRuleId = z.infer<typeof ReconciliationRuleIdSchema>;

export const ReconciliationSeveritySchema = z.enum(['blocking', 'warning']);
export type ReconciliationSeverity = z.infer<typeof ReconciliationSeveritySchema>;

export const ReconciliationResolutionSchema = z.enum([
  'hold',
  'correct_invoice',
  'register_receipt',
  'resolve_duplicate',
  'provide_missing_data',
]);
export type ReconciliationResolution = z.infer<
  typeof ReconciliationResolutionSchema
>;

const Quantity = z.number().int().min(0).max(1_000_000);
const Money = MoneyAmountMinorSchema;

export const ReconciliationInvoiceLineInputSchema = z
  .object({
    lineNumber: z.number().int().min(1).max(999),
    productId: UuidSchema.nullable(),
    sku: z.string().min(1).max(64).nullable(),
    quantity: Quantity.nullable(),
    unitPriceMinor: Money.nullable(),
    netMinor: Money.nullable(),
    taxRateBp: z.number().int().min(0).max(10_000).nullable(),
    taxMinor: Money.nullable(),
    grossMinor: Money.nullable(),
  })
  .strict();
export type ReconciliationInvoiceLineInput = z.infer<
  typeof ReconciliationInvoiceLineInputSchema
>;

export const ReconciliationInvoiceInputSchema = z
  .object({
    supplierId: UuidSchema.nullable(),
    supplierReference: z.string().min(1).max(64).nullable(),
    invoiceNumber: z.string().min(1).max(100).nullable(),
    currency: z.string().min(1).max(8).nullable(),
    purchaseOrderId: UuidSchema.nullable(),
    purchaseOrderReference: z.string().min(1).max(64).nullable(),
    invoiceDate: IsoUtcTimestampSchema.nullable(),
    documentContentSha256: HashSchema.nullable(),
    netMinor: Money.nullable(),
    taxMinor: Money.nullable(),
    grossMinor: Money.nullable(),
    lines: z.array(ReconciliationInvoiceLineInputSchema).min(1).max(100),
  })
  .strict();
export type ReconciliationInvoiceInput = z.infer<
  typeof ReconciliationInvoiceInputSchema
>;

export const ReconciliationPurchaseOrderLineSchema = z
  .object({
    lineId: UuidSchema,
    lineNumber: z.number().int().min(1).max(999),
    productId: UuidSchema,
    sku: z.string().min(1).max(64),
    orderedQuantity: Quantity,
    receivedQuantity: Quantity,
    unitPriceMinor: Money,
    currency: z.literal('EUR'),
  })
  .strict();
export type ReconciliationPurchaseOrderLine = z.infer<
  typeof ReconciliationPurchaseOrderLineSchema
>;

export const ReconciliationPurchaseOrderSchema = z
  .object({
    id: UuidSchema,
    reference: z.string().min(1).max(64),
    version: z.number().int().nonnegative().max(2_147_483_647),
    supplierId: UuidSchema,
    status: z.enum([
      'open',
      'acknowledged',
      'delayed',
      'partially_received',
      'received',
      'cancelled',
    ]),
    lines: z.array(ReconciliationPurchaseOrderLineSchema).min(1).max(500),
  })
  .strict();
export type ReconciliationPurchaseOrder = z.infer<
  typeof ReconciliationPurchaseOrderSchema
>;

/** Other non-void invoices used for duplicate identity/document detection. */
export const ReconciliationExistingInvoiceSchema = z
  .object({
    id: UuidSchema,
    supplierId: UuidSchema,
    normalizedNumber: z.string().min(1).max(64),
    currency: z.string().min(1).max(8),
    contentSha256: HashSchema.nullable(),
  })
  .strict();
export type ReconciliationExistingInvoice = z.infer<
  typeof ReconciliationExistingInvoiceSchema
>;

export const ReconciliationPriorQuantitySchema = z
  .object({
    productId: UuidSchema,
    quantity: Quantity,
  })
  .strict();
export type ReconciliationPriorQuantity = z.infer<
  typeof ReconciliationPriorQuantitySchema
>;

export const ReconciliationSnapshotSchema = z
  .object({
    invoice: ReconciliationInvoiceInputSchema,
    purchaseOrder: ReconciliationPurchaseOrderSchema.nullable(),
    existingInvoices: z
      .array(ReconciliationExistingInvoiceSchema)
      .max(200),
    priorInvoicedQuantities: z
      .array(ReconciliationPriorQuantitySchema)
      .max(500),
    priorInvoicedTotalMinor: Money,
  })
  .strict();
export type ReconciliationSnapshot = z.infer<
  typeof ReconciliationSnapshotSchema
>;

export const ReconciliationLineStatusSchema = z.enum([
  'ok',
  'tolerated',
  'mismatch',
  'missing',
]);
export type ReconciliationLineStatus = z.infer<
  typeof ReconciliationLineStatusSchema
>;

export const ReconciliationLineResultSchema = z
  .object({
    lineNumber: z.number().int().min(1).max(999),
    productId: UuidSchema.nullable(),
    sku: z.string().min(1).max(64).nullable(),
    poLineId: UuidSchema.nullable(),
    status: ReconciliationLineStatusSchema,
    ruleIds: z.array(ReconciliationRuleIdSchema).max(10),
    orderedQuantity: Quantity.nullable(),
    receivedQuantity: Quantity.nullable(),
    priorInvoicedQuantity: Quantity.nullable(),
    candidateQuantity: Quantity.nullable(),
    totalInvoicedQuantity: Quantity.nullable(),
    expectedUnitPriceMinor: Money.nullable(),
    observedUnitPriceMinor: Money.nullable(),
    unitPriceDifferenceMinor: Money.nullable(),
    expectedNetMinor: Money.nullable(),
    observedNetMinor: Money.nullable(),
    netDifferenceMinor: Money.nullable(),
    expectedTaxMinor: Money.nullable(),
    observedTaxMinor: Money.nullable(),
    taxDifferenceMinor: Money.nullable(),
  })
  .strict();
export type ReconciliationLineResult = z.infer<
  typeof ReconciliationLineResultSchema
>;

export const ReconciliationDiscrepancySchema = z
  .object({
    ruleId: ReconciliationRuleIdSchema,
    severity: ReconciliationSeveritySchema,
    sourceFields: z.array(z.string().min(1).max(200)).min(1).max(20),
    expected: JsonValueSchema,
    observed: JsonValueSchema,
    difference: JsonValueSchema,
    requiredResolution: ReconciliationResolutionSchema,
    message: z.string().min(1).max(500),
  })
  .strict();
export type ReconciliationDiscrepancy = z.infer<
  typeof ReconciliationDiscrepancySchema
>;

export const ReconciliationTotalsSchema = z
  .object({
    expectedNetMinor: Money.nullable(),
    observedNetMinor: Money.nullable(),
    netDifferenceMinor: Money.nullable(),
    expectedTaxMinor: Money.nullable(),
    observedTaxMinor: Money.nullable(),
    taxDifferenceMinor: Money.nullable(),
    expectedGrossMinor: Money.nullable(),
    observedGrossMinor: Money.nullable(),
    grossDifferenceMinor: Money.nullable(),
  })
  .strict();
export type ReconciliationTotals = z.infer<
  typeof ReconciliationTotalsSchema
>;

export const ReconciliationReportSchema = z
  .object({
    ruleVersion: z.literal(RECONCILIATION_RULE_VERSION),
    invoiceNumber: z
      .object({
        original: z.string().min(1).max(100).nullable(),
        normalized: z.string().min(1).max(100).nullable(),
        identityKey: z.string().min(1).max(64).nullable(),
      })
      .strict(),
    supplierId: UuidSchema.nullable(),
    purchaseOrderId: UuidSchema.nullable(),
    purchaseOrderVersion: z.number().int().nonnegative().nullable(),
    currency: z.string().min(1).max(8).nullable(),
    outcome: z.enum(['reconciled', 'hold']),
    priorInvoicedTotalMinor: Money,
    totals: ReconciliationTotalsSchema,
    lines: z.array(ReconciliationLineResultSchema).min(1).max(100),
    discrepancies: z.array(ReconciliationDiscrepancySchema).max(200),
    duplicateIdentityInvoiceIds: z.array(UuidSchema).max(200),
    duplicateDocumentInvoiceIds: z.array(UuidSchema).max(200),
    missingFields: z.array(z.string().min(1).max(200)).max(200),
  })
  .strict();
export type ReconciliationReport = z.infer<typeof ReconciliationReportSchema>;

export const ReconciliationResultSchema = z
  .object({
    ruleVersion: z.literal(RECONCILIATION_RULE_VERSION),
    inputHash: HashSchema,
    reportHash: HashSchema,
    report: ReconciliationReportSchema,
  })
  .strict();
export type ReconciliationResult = z.infer<typeof ReconciliationResultSchema>;
