import { z } from 'zod';
import { IsoUtcTimestampSchema, UuidSchema } from './common.js';
import {
  EnterpriseNonNegativeMoneySchema,
  EnterpriseProductSummarySchema,
  EnterpriseQuantitySchema,
  EnterpriseVersionSchema,
} from './tools.js';

/**
 * Scenario C customer read contracts (F36). The private simulator exposes
 * authoritative customer, order, delivery, terms and prior-communication facts.
 * No resolution command is defined here; return/replacement/credit/address
 * commands arrive in later owner stages.
 */
export const CUSTOMER_STATUSES = ['active', 'inactive'] as const;
export const CustomerStatusSchema = z.enum(CUSTOMER_STATUSES);
export type CustomerStatus = z.infer<typeof CustomerStatusSchema>;

export const CUSTOMER_COMMUNICATION_CHANNELS = ['email', 'phone', 'portal'] as const;
export const CustomerCommunicationChannelSchema = z.enum(
  CUSTOMER_COMMUNICATION_CHANNELS,
);
export const CUSTOMER_COMMUNICATION_DIRECTIONS = ['inbound', 'outbound'] as const;
export const CustomerCommunicationDirectionSchema = z.enum(
  CUSTOMER_COMMUNICATION_DIRECTIONS,
);
export const CUSTOMER_COMMUNICATION_ORIGINS = ['seed_prior', 'runtime'] as const;
export const CustomerCommunicationOriginSchema = z.enum(
  CUSTOMER_COMMUNICATION_ORIGINS,
);

export const CustomerIdentitySchema = z
  .object({
    id: UuidSchema,
    reference: z.string().min(1).max(64).regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
    name: z.string().min(1).max(200),
    status: CustomerStatusSchema,
    version: EnterpriseVersionSchema,
    createdAt: IsoUtcTimestampSchema,
    updatedAt: IsoUtcTimestampSchema,
  })
  .strict();
export type CustomerIdentity = z.infer<typeof CustomerIdentitySchema>;

export const CustomerTermsSchema = z
  .object({
    id: UuidSchema,
    customerId: UuidSchema,
    returnWindowDays: z.number().int().min(0).max(60),
    replacementWindowDays: z.number().int().min(0).max(60),
    addressChangeAllowedBeforeDispatch: z.boolean(),
    paymentTerms: z.string().min(1).max(200),
    currency: z.literal('EUR'),
    version: EnterpriseVersionSchema,
    createdAt: IsoUtcTimestampSchema,
    updatedAt: IsoUtcTimestampSchema,
  })
  .strict();
export type CustomerTerms = z.infer<typeof CustomerTermsSchema>;

export const CustomerOrderLineSchema = z
  .object({
    lineId: UuidSchema,
    lineNumber: z.number().int().min(1).max(999),
    product: EnterpriseProductSummarySchema,
    quantity: EnterpriseQuantitySchema,
    unitPriceMinor: EnterpriseNonNegativeMoneySchema,
    currency: z.literal('EUR'),
    version: EnterpriseVersionSchema,
  })
  .strict();
export type CustomerOrderLine = z.infer<typeof CustomerOrderLineSchema>;

export const CUSTOMER_ORDER_STATUSES = [
  'confirmed',
  'allocated',
  'shipped',
  'delivered',
  'cancelled',
] as const;
export const CustomerOrderStatusSchema = z.enum(CUSTOMER_ORDER_STATUSES);
export type CustomerOrderStatus = z.infer<typeof CustomerOrderStatusSchema>;

export const CustomerOrderSummarySchema = z
  .object({
    id: UuidSchema,
    reference: z.string().min(1).max(64).regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
    status: CustomerOrderStatusSchema,
    currency: z.literal('EUR'),
    orderedAt: IsoUtcTimestampSchema,
    promisedDeliveryAt: IsoUtcTimestampSchema,
    shippedAt: IsoUtcTimestampSchema.nullable(),
    deliveredAt: IsoUtcTimestampSchema.nullable(),
    contractualPenaltyDailyMinor: EnterpriseNonNegativeMoneySchema.nullable(),
    contractualPenaltyCapMinor: EnterpriseNonNegativeMoneySchema.nullable(),
    version: EnterpriseVersionSchema,
  })
  .strict();
export type CustomerOrderSummary = z.infer<typeof CustomerOrderSummarySchema>;

export const CustomerOrderSchema = CustomerOrderSummarySchema.extend({
  lines: z.array(CustomerOrderLineSchema).max(100),
}).strict();
export type CustomerOrder = z.infer<typeof CustomerOrderSchema>;

export const CustomerDeliverySchema = z
  .object({
    salesOrderId: UuidSchema,
    status: CustomerOrderStatusSchema,
    shippedAt: IsoUtcTimestampSchema.nullable(),
    deliveredAt: IsoUtcTimestampSchema.nullable(),
    lines: z.array(CustomerOrderLineSchema).max(100),
  })
  .strict();
export type CustomerDelivery = z.infer<typeof CustomerDeliverySchema>;

export const CustomerCommunicationSchema = z
  .object({
    id: UuidSchema,
    customerId: UuidSchema,
    salesOrderId: UuidSchema.nullable(),
    direction: CustomerCommunicationDirectionSchema,
    channel: CustomerCommunicationChannelSchema,
    subject: z.string().min(1).max(200),
    body: z.string().min(1).max(4000),
    occurredAt: IsoUtcTimestampSchema,
    origin: CustomerCommunicationOriginSchema,
    seedTag: z.string().min(1).max(64).nullable(),
    version: EnterpriseVersionSchema,
  })
  .strict();
export type CustomerCommunication = z.infer<typeof CustomerCommunicationSchema>;

export const CUSTOMER_CONTEXT_DEFAULT_LIMIT = 20;
export const CUSTOMER_CONTEXT_MAX_LIMIT = 50;
export const CUSTOMER_CONTEXT_MAX_ORDERS = 20;

export const GetCustomerContextArgsSchema = z
  .object({
    customerId: UuidSchema.optional(),
    customerReference: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)
      .optional(),
    salesOrderId: UuidSchema.optional(),
    salesOrderReference: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)
      .optional(),
    customerVersion: EnterpriseVersionSchema.optional(),
    salesOrderVersion: EnterpriseVersionSchema.optional(),
    communicationCursor: z.string().min(1).max(512).optional(),
    communicationLimit: z
      .number()
      .int()
      .min(1)
      .max(CUSTOMER_CONTEXT_MAX_LIMIT)
      .optional(),
  })
  .strict()
  .refine(
    (value) => value.customerId !== undefined || value.customerReference !== undefined,
    {
      message: 'Either customerId or customerReference is required',
      path: ['customerId'],
    },
  );
export type GetCustomerContextArgs = z.infer<typeof GetCustomerContextArgsSchema>;

export const CUSTOMER_ORDER_MATCHES = ['exact', 'ambiguous', 'none'] as const;
export const CustomerOrderMatchSchema = z.enum(CUSTOMER_ORDER_MATCHES);
export type CustomerOrderMatch = z.infer<typeof CustomerOrderMatchSchema>;

export const CustomerReturnAuthorizationLineSchema = z
  .object({
    salesOrderLineId: UuidSchema,
    product: EnterpriseProductSummarySchema,
    quantity: EnterpriseQuantitySchema,
    reason: z.enum(['damaged', 'wrong_item', 'not_needed', 'other']),
    version: EnterpriseVersionSchema,
  })
  .strict();
export type CustomerReturnAuthorizationLine = z.infer<
  typeof CustomerReturnAuthorizationLineSchema
>;

export const CustomerReturnAuthorizationSchema = z
  .object({
    id: UuidSchema,
    salesOrderId: UuidSchema,
    deliveryId: UuidSchema,
    status: z.literal('authorized'),
    version: EnterpriseVersionSchema,
    createdAt: IsoUtcTimestampSchema,
    lines: z.array(CustomerReturnAuthorizationLineSchema).max(100),
  })
  .strict();
export type CustomerReturnAuthorization = z.infer<
  typeof CustomerReturnAuthorizationSchema
>;

export const CustomerReplacementLineSchema = z
  .object({
    salesOrderLineId: UuidSchema,
    product: EnterpriseProductSummarySchema,
    quantity: EnterpriseQuantitySchema,
    version: EnterpriseVersionSchema,
  })
  .strict();
export type CustomerReplacementLine = z.infer<
  typeof CustomerReplacementLineSchema
>;

export const CustomerReplacementShipmentSchema = z
  .object({
    id: UuidSchema,
    salesOrderId: UuidSchema,
    deliveryId: UuidSchema,
    verifiedAddressRef: UuidSchema,
    status: z.literal('allocated'),
    version: EnterpriseVersionSchema,
    createdAt: IsoUtcTimestampSchema,
    lines: z.array(CustomerReplacementLineSchema).max(100),
  })
  .strict();
export type CustomerReplacementShipment = z.infer<
  typeof CustomerReplacementShipmentSchema
>;

export const CustomerDeliveryAddressSchema = z
  .object({
    id: UuidSchema,
    salesOrderId: UuidSchema,
    line1: z.string().min(1).max(200),
    line2: z.string().min(1).max(200).nullable(),
    city: z.string().min(1).max(100),
    postalCode: z.string().min(2).max(20),
    countryCode: z.string().regex(/^[A-Z]{2}$/),
    version: EnterpriseVersionSchema,
    createdAt: IsoUtcTimestampSchema,
  })
  .strict();
export type CustomerDeliveryAddress = z.infer<typeof CustomerDeliveryAddressSchema>;

export const CustomerContextResponseSchema = z
  .object({
    sandboxId: UuidSchema,
    businessEffectiveAt: IsoUtcTimestampSchema,
    customer: CustomerIdentitySchema,
    terms: CustomerTermsSchema,
    /** exact when an order identifier was supplied or exactly one order exists. */
    orderMatch: CustomerOrderMatchSchema,
    salesOrder: CustomerOrderSchema.nullable(),
    delivery: CustomerDeliverySchema.nullable(),
    deliveryAddress: CustomerDeliveryAddressSchema.nullable(),
    candidateOrders: z.array(CustomerOrderSummarySchema).max(CUSTOMER_CONTEXT_MAX_ORDERS),
    candidateOrdersTruncated: z.boolean(),
    communications: z.array(CustomerCommunicationSchema).max(CUSTOMER_CONTEXT_MAX_LIMIT),
    communicationNextCursor: z.string().max(512).nullable(),
    priorCommunicationCount: z.number().int().min(0).max(100_000),
    returnAuthorizations: z.array(CustomerReturnAuthorizationSchema).max(20),
    returnAuthorizationsTruncated: z.boolean(),
    replacementShipments: z.array(CustomerReplacementShipmentSchema).max(20),
    replacementShipmentsTruncated: z.boolean(),
  })
  .strict();
export type CustomerContextResponse = z.infer<typeof CustomerContextResponseSchema>;
