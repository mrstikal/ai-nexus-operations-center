import { z } from 'zod';
import { HashSchema, IsoUtcTimestampSchema, UuidSchema } from './common.js';
import {
  EnterpriseComputedMoneySchema,
  EnterpriseNonNegativeMoneySchema,
  EnterpriseProductSummarySchema,
  EnterpriseQuantitySchema,
  EnterpriseSupplierSummarySchema,
  EnterpriseVersionSchema,
} from './tools.js';

/**
 * Finance read contracts for scenario B (F30). The private simulator exposes an
 * authoritative invoice/delivery/PO snapshot; the reconciliation algorithm is
 * F33 and every invoice status write is F32. These schemas add no financial
 * write capability.
 */
export const InvoiceNumberSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,63}$/,
    'Expected a bounded invoice number',
  );
export type InvoiceNumber = z.infer<typeof InvoiceNumberSchema>;

/** NFKC, upper case, alphanumerics only; preserves nothing else. */
export function normalizeDocumentNumber(value: string): string {
  const normalized = value
    .normalize('NFKC')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (normalized.length === 0 || normalized.length > 64) {
    throw new Error('Document number cannot be normalized to a bounded value');
  }
  return normalized;
}

/** Supplier + normalized invoice number + currency is the duplicate key. */
export function normalizeInvoiceNumber(value: string): string {
  return normalizeDocumentNumber(value);
}

export const INVOICE_STATUSES = [
  'staged',
  'reconciled',
  'on_hold',
  'void',
] as const;
export const InvoiceStatusSchema = z.enum(INVOICE_STATUSES);
export type InvoiceStatus = z.infer<typeof InvoiceStatusSchema>;

export const DELIVERY_STATUSES = ['staged', 'registered', 'void'] as const;
export const DeliveryStatusSchema = z.enum(DELIVERY_STATUSES);
export type DeliveryStatus = z.infer<typeof DeliveryStatusSchema>;

export const EnterpriseInvoiceLineSchema = z
  .object({
    id: UuidSchema,
    lineNumber: z.number().int().min(1).max(999),
    product: EnterpriseProductSummarySchema,
    quantity: EnterpriseQuantitySchema,
    unitPriceMinor: EnterpriseNonNegativeMoneySchema,
    netMinor: EnterpriseNonNegativeMoneySchema,
    taxRateBp: z.number().int().min(0).max(10_000),
    taxMinor: EnterpriseNonNegativeMoneySchema,
    grossMinor: EnterpriseNonNegativeMoneySchema,
    currency: z.literal('EUR'),
    version: EnterpriseVersionSchema,
  })
  .strict();
export type EnterpriseInvoiceLine = z.infer<typeof EnterpriseInvoiceLineSchema>;

export const EnterpriseInvoiceDocumentKeySchema = z
  .object({
    documentKey: z.string().min(1).max(200),
    contentSha256: HashSchema,
  })
  .strict();
export type EnterpriseInvoiceDocumentKey = z.infer<
  typeof EnterpriseInvoiceDocumentKeySchema
>;

export const EnterpriseInvoiceSchema = z
  .object({
    id: UuidSchema,
    reference: InvoiceNumberSchema,
    normalizedNumber: z.string().min(1).max(64).regex(/^[A-Z0-9]+$/),
    status: InvoiceStatusSchema,
    invoiceDate: IsoUtcTimestampSchema,
    currency: z.literal('EUR'),
    netMinor: EnterpriseNonNegativeMoneySchema,
    taxMinor: EnterpriseNonNegativeMoneySchema,
    grossMinor: EnterpriseNonNegativeMoneySchema,
    purchaseOrderId: UuidSchema.nullable(),
    version: EnterpriseVersionSchema,
    documentKeys: z.array(EnterpriseInvoiceDocumentKeySchema).max(10),
    lines: z.array(EnterpriseInvoiceLineSchema).max(999),
    createdAt: IsoUtcTimestampSchema,
    updatedAt: IsoUtcTimestampSchema,
  })
  .strict();
export type EnterpriseInvoice = z.infer<typeof EnterpriseInvoiceSchema>;

/** Bounded identity summary used for duplicate detection. */
export const EnterpriseInvoiceSummarySchema = z
  .object({
    id: UuidSchema,
    reference: InvoiceNumberSchema,
    normalizedNumber: z.string().min(1).max(64).regex(/^[A-Z0-9]+$/),
    status: InvoiceStatusSchema,
    invoiceDate: IsoUtcTimestampSchema,
    currency: z.literal('EUR'),
    netMinor: EnterpriseNonNegativeMoneySchema,
    taxMinor: EnterpriseNonNegativeMoneySchema,
    grossMinor: EnterpriseNonNegativeMoneySchema,
    purchaseOrderId: UuidSchema.nullable(),
    version: EnterpriseVersionSchema,
  })
  .strict();
export type EnterpriseInvoiceSummary = z.infer<
  typeof EnterpriseInvoiceSummarySchema
>;

export const EnterpriseDeliveryLineSchema = z
  .object({
    id: UuidSchema,
    lineNumber: z.number().int().min(1).max(999),
    product: EnterpriseProductSummarySchema,
    quantity: EnterpriseQuantitySchema,
    version: EnterpriseVersionSchema,
  })
  .strict();
export type EnterpriseDeliveryLine = z.infer<
  typeof EnterpriseDeliveryLineSchema
>;

export const EnterpriseDeliverySchema = z
  .object({
    id: UuidSchema,
    reference: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,63}$/),
    status: DeliveryStatusSchema,
    deliveryDate: IsoUtcTimestampSchema,
    documentKeySha256: HashSchema.nullable(),
    purchaseOrderId: UuidSchema,
    version: EnterpriseVersionSchema,
    lines: z.array(EnterpriseDeliveryLineSchema).max(999),
    createdAt: IsoUtcTimestampSchema,
    updatedAt: IsoUtcTimestampSchema,
  })
  .strict();
export type EnterpriseDelivery = z.infer<typeof EnterpriseDeliverySchema>;

export const EnterpriseInvoiceContextLineSchema = z
  .object({
    lineId: UuidSchema,
    lineNumber: z.number().int().min(1).max(999),
    product: EnterpriseProductSummarySchema,
    orderedQuantity: EnterpriseQuantitySchema,
    receivedQuantity: EnterpriseQuantitySchema,
    unreceivedQuantity: EnterpriseQuantitySchema,
    unitPriceMinor: EnterpriseNonNegativeMoneySchema,
    currency: z.literal('EUR'),
    confirmedArrivalAt: IsoUtcTimestampSchema,
    version: EnterpriseVersionSchema,
    priorInvoicedQuantity: EnterpriseQuantitySchema,
    candidateInvoicedQuantity: EnterpriseQuantitySchema,
    totalInvoicedQuantity: EnterpriseQuantitySchema,
  })
  .strict();
export type EnterpriseInvoiceContextLine = z.infer<
  typeof EnterpriseInvoiceContextLineSchema
>;

export const EnterpriseInvoiceContextPurchaseOrderSchema = z
  .object({
    id: UuidSchema,
    reference: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
    status: z.enum([
      'open',
      'acknowledged',
      'delayed',
      'partially_received',
      'received',
      'cancelled',
    ]),
    version: EnterpriseVersionSchema,
    expectedAt: IsoUtcTimestampSchema,
    supplier: EnterpriseSupplierSummarySchema,
    lines: z.array(EnterpriseInvoiceContextLineSchema).max(999),
  })
  .strict();
export type EnterpriseInvoiceContextPurchaseOrder = z.infer<
  typeof EnterpriseInvoiceContextPurchaseOrderSchema
>;

export const EnterpriseInvoiceContextResponseSchema = z
  .object({
    sandboxId: UuidSchema,
    businessEffectiveAt: IsoUtcTimestampSchema,
    supplier: EnterpriseSupplierSummarySchema,
    /** Stored invoice for the supplied identity, or null when unregistered. */
    invoice: EnterpriseInvoiceSchema.nullable(),
    /** Other non-void invoices with the same normalized identity. */
    identityMatches: z.array(EnterpriseInvoiceSummarySchema).max(10),
    identityMatchesTruncated: z.boolean(),
    /** Other non-void invoices whose document bytes match the supplied hash. */
    contentHashMatches: z.array(EnterpriseInvoiceSummarySchema).max(10),
    contentHashMatchesTruncated: z.boolean(),
    purchaseOrder: EnterpriseInvoiceContextPurchaseOrderSchema.nullable(),
    deliveries: z.array(EnterpriseDeliverySchema).max(100),
    deliveriesTruncated: z.boolean(),
    priorInvoicedTotalMinor: EnterpriseComputedMoneySchema,
  })
  .strict();
export type EnterpriseInvoiceContextResponse = z.infer<
  typeof EnterpriseInvoiceContextResponseSchema
>;

export const GetInvoiceContextArgsSchema = z
  .object({
    supplierId: UuidSchema,
    invoiceNumber: InvoiceNumberSchema,
    purchaseOrderId: UuidSchema.optional(),
    invoiceId: UuidSchema.optional(),
    documentContentSha256: HashSchema.optional(),
  })
  .strict();
export type GetInvoiceContextArgs = z.infer<typeof GetInvoiceContextArgsSchema>;
