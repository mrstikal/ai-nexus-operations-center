import { z } from 'zod';
import {
  EntityIdSchema,
  IsoUtcTimestampSchema,
  MoneyAmountMinorSchema,
  plainTextSchema,
  UuidSchema,
} from './common.js';
import { ACTION_KINDS } from './actions.js';
import { CustomerContextResponseSchema } from './customer-resolution.js';

/**
 * Scenario C identity, eligibility and investigation contracts (F41). The
 * module is pure/deterministic: it composes the existing customer context and
 * the return/replacement/address predicates. No model may establish identity,
 * command eligibility or a financial amount.
 */
export const CUSTOMER_INTENTS = [
  'delivery_status',
  'late_delivery',
  'damaged_item',
  'return',
  'billing_discrepancy',
  'address_change',
  'unsupported',
] as const;
export const CustomerIntentSchema = z.enum(CUSTOMER_INTENTS);
export type CustomerIntent = z.infer<typeof CustomerIntentSchema>;

export const CUSTOMER_IDENTITY_MATCHES = ['exact', 'ambiguous', 'unknown'] as const;
export const CustomerIdentityMatchSchema = z.enum(CUSTOMER_IDENTITY_MATCHES);
export type CustomerIdentityMatch = z.infer<typeof CustomerIdentityMatchSchema>;

export const CustomerClaimSchema = z
  .object({
    requestId: z.string().min(1).max(128),
    intent: CustomerIntentSchema,
    message: plainTextSchema(5000),
    /** Exact identifiers extracted from the synthetic inbound message. */
    customerReference: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)
      .optional(),
    orderReference: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)
      .optional(),
    /** Structured address for the address intent; required only there. */
    address: z
      .object({
        line1: plainTextSchema(200),
        line2: plainTextSchema(200).nullable(),
        city: plainTextSchema(100),
        postalCode: z.string().min(2).max(20).regex(/^[A-Za-z0-9][A-Za-z0-9 -]*$/),
        countryCode: z.string().regex(/^[A-Z]{2}$/),
      })
      .strict()
      .optional(),
    requestedQuantity: z.number().int().min(1).max(1_000_000).optional(),
  })
  .strict();
export type CustomerClaim = z.infer<typeof CustomerClaimSchema>;

export const CUSTOMER_RESOLUTION_KINDS = [
  'status_response',
  'return_authorization',
  'replacement_shipment',
  'credit_note_draft',
  'address_change',
  'escalation',
] as const;
export const CustomerResolutionKindSchema = z.enum(CUSTOMER_RESOLUTION_KINDS);
export type CustomerResolutionKind = z.infer<typeof CustomerResolutionKindSchema>;

export const CustomerResolutionOptionSchema = z
  .object({
    kind: CustomerResolutionKindSchema,
    eligible: z.boolean(),
    reason: z.string().min(1).max(200).nullable(),
    allowedActionKind: z.enum(ACTION_KINDS).nullable(),
    quantity: z.number().int().min(1).max(1_000_000).nullable(),
    amountMinor: MoneyAmountMinorSchema.nullable(),
    detail: plainTextSchema(500),
  })
  .strict();
export type CustomerResolutionOption = z.infer<typeof CustomerResolutionOptionSchema>;

export const CustomerImpactsSchema = z
  .object({
    lateCalendarDays: z.number().int().min(0).max(3650),
    delayPenaltyMinor: MoneyAmountMinorSchema.nullable(),
    returnQuantity: z.number().int().min(0).max(1_000_000).nullable(),
    replacementQuantity: z.number().int().min(0).max(1_000_000).nullable(),
    availableStock: z.number().int().min(0).max(1_000_000).nullable(),
    billingDiscrepancyMinor: MoneyAmountMinorSchema.nullable(),
    deliveryAddressConfirmed: z.boolean(),
  })
  .strict();
export type CustomerImpacts = z.infer<typeof CustomerImpactsSchema>;

export const CustomerDependencySchema = z
  .object({
    caseType: z.enum(['A', 'B']),
    reason: z.string().min(1).max(200),
    proposedIntake: z
      .object({
        title: plainTextSchema(200),
        summary: plainTextSchema(5000),
        scenario: z.enum(['supply', 'reconciliation']),
        supplierName: z.string().min(1).max(200).optional(),
        purchaseOrderReference: z.string().min(1).max(64).optional(),
        invoiceNumber: z.string().min(1).max(64).optional(),
      })
      .strict(),
  })
  .strict();
export type CustomerDependency = z.infer<typeof CustomerDependencySchema>;

export const CUSTOMER_INVESTIGATION_STATUSES = [
  'ready',
  'needs_input',
  'escalate',
  'dependency_required',
] as const;
export const CustomerInvestigationStatusSchema = z.enum(
  CUSTOMER_INVESTIGATION_STATUSES,
);
export type CustomerInvestigationStatus = z.infer<
  typeof CustomerInvestigationStatusSchema
>;

export const CustomerInvestigationSchema = z
  .object({
    requestId: z.string().min(1).max(128),
    intent: CustomerIntentSchema,
    status: CustomerInvestigationStatusSchema,
    identityMatch: CustomerIdentityMatchSchema,
    customerId: UuidSchema.nullable(),
    salesOrderId: UuidSchema.nullable(),
    candidateCustomerIds: z.array(UuidSchema).max(10),
    candidateOrderIds: z.array(UuidSchema).max(20),
    resolutions: z.array(CustomerResolutionOptionSchema).max(10),
    impacts: CustomerImpactsSchema,
    missingFields: z.array(z.string().min(1).max(100)).max(20),
    dependency: CustomerDependencySchema.nullable(),
    /** Bounded source references; never generated financial values. */
    linkedEvidenceIds: z.array(EntityIdSchema).max(20),
    contextCapturedAt: IsoUtcTimestampSchema.nullable(),
    reason: z.string().min(1).max(500).nullable(),
  })
  .strict();
export type CustomerInvestigation = z.infer<typeof CustomerInvestigationSchema>;

/** The read port supplies exactly this validated context. */
export const CustomerInvestigationContextSchema = CustomerContextResponseSchema;
export type CustomerInvestigationContext = z.infer<
  typeof CustomerInvestigationContextSchema
>;
