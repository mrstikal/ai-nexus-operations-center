import { z } from 'zod';
import {
  ActorSchema,
  CursorPageSchema,
  EntityIdSchema,
  EntityRefSchema,
  IsoUtcTimestampSchema,
  plainTextSchema,
  UuidSchema,
} from './common.js';
import { SUPPLY_HUMAN_INPUT_FIELDS } from './supply.js';

export const CASE_STATUSES = [
  'new',
  'investigating',
  'needs_input',
  'needs_approval',
  'executing',
  'resolved',
  'escalated',
  'cancelled',
] as const;

export const CaseStatusSchema = z.enum(CASE_STATUSES);
export type CaseStatus = z.infer<typeof CaseStatusSchema>;

export const CaseSummarySchema = z
  .object({
    id: EntityIdSchema,
    sandboxId: EntityIdSchema,
    title: plainTextSchema(200),
    status: CaseStatusSchema,
    version: z.number().int().nonnegative().max(2_147_483_647),
    terminalReason: z.string().min(1).max(1000).nullable(),
    createdAt: IsoUtcTimestampSchema,
    updatedAt: IsoUtcTimestampSchema,
  })
  .strict();
export type CaseSummary = z.infer<typeof CaseSummarySchema>;

export const CaseDetailSchema = CaseSummarySchema.extend({
  summary: z.string().min(1).max(5000).nullable(),
  /**
   * Accessible non-document source content recorded at intake. Document
   * sources keep their content in the private document blob instead.
   */
  sourceContent: z.string().max(5000).nullable().optional(),
  entityRefs: z.array(EntityRefSchema).max(50),
}).strict();
export type CaseDetail = z.infer<typeof CaseDetailSchema>;

/**
 * Operator clarification fields shared by every case workflow. Supply and
 * reconciliation use the reserved supply fields; scenario C supplies its
 * closed claim intake through the same endpoint. Values are bounded strings;
 * the customer workflow validates them into `CustomerClaimSchema`.
 */
export const CUSTOMER_HUMAN_INPUT_FIELDS = [
  'intent',
  'message',
  'customer_reference',
  'order_reference',
  'request_reference',
  'requested_quantity',
  'address_line1',
  'address_line2',
  'address_city',
  'address_postal_code',
  'address_country_code',
] as const;

export const CASE_HUMAN_INPUT_FIELDS = [
  ...SUPPLY_HUMAN_INPUT_FIELDS,
  ...CUSTOMER_HUMAN_INPUT_FIELDS,
] as const;
export const CaseHumanInputFieldNameSchema = z.enum(CASE_HUMAN_INPUT_FIELDS);
export type CaseHumanInputFieldName = z.infer<
  typeof CaseHumanInputFieldNameSchema
>;

export const CASE_HUMAN_INPUT_MAX_FIELDS = 12;

export const CaseHumanInputRequestSchema = z
  .object({
    fields: z
      .array(
        z
          .object({
            field: CaseHumanInputFieldNameSchema,
            value: z.string().min(1).max(5000),
          })
          .strict(),
      )
      .min(1)
      .max(CASE_HUMAN_INPUT_MAX_FIELDS),
    reason: plainTextSchema(1000),
  })
  .strict();
export type CaseHumanInputRequest = z.infer<typeof CaseHumanInputRequestSchema>;

export const CaseHumanInputResponseSchema = z
  .object({
    caseId: UuidSchema,
    runId: UuidSchema,
    fields: z.array(CaseHumanInputFieldNameSchema).max(CASE_HUMAN_INPUT_MAX_FIELDS),
    status: z.string().min(1).max(50),
    deduplicated: z.boolean(),
  })
  .strict();
export type CaseHumanInputResponse = z.infer<typeof CaseHumanInputResponseSchema>;

export const CaseCreateInputSchema = z
  .object({
    title: plainTextSchema(200),
    summary: z.string().min(1).max(5000).nullable(),
  })
  .strict();
export type CaseCreateInput = z.infer<typeof CaseCreateInputSchema>;

export const CaseUpdateInputSchema = z
  .object({
    expectedVersion: z.number().int().nonnegative().max(2_147_483_647),
    status: CaseStatusSchema,
    terminalReason: z.string().min(1).max(1000).nullable(),
  })
  .strict();
export type CaseUpdateInput = z.infer<typeof CaseUpdateInputSchema>;

export const CaseListResponseSchema = CursorPageSchema(CaseSummarySchema);
export type CaseListResponse = z.infer<typeof CaseListResponseSchema>;

export const CaseHistoryItemSchema = z
  .object({
    id: UuidSchema,
    caseId: EntityIdSchema,
    caseVersion: z.number().int().nonnegative().max(2_147_483_647),
    status: CaseStatusSchema,
    summary: z.string().min(1).max(2000),
    actor: ActorSchema,
    occurredAt: IsoUtcTimestampSchema,
  })
  .strict();
export type CaseHistoryItem = z.infer<typeof CaseHistoryItemSchema>;

export const CaseHistoryResponseSchema = CursorPageSchema(CaseHistoryItemSchema);
export type CaseHistoryResponse = z.infer<typeof CaseHistoryResponseSchema>;
