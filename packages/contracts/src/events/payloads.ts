import { z } from 'zod';
import {
  EntityIdSchema,
  HashSchema,
  IsoUtcTimestampSchema,
  plainTextSchema,
  UuidSchema,
} from '../common.js';

// F42 selects the customer workflow family for a created case; F35 added the
// reconciliation selection. Old events without the field keep the supply default.
export const WorkflowScenarioSchema = z.enum(['supply', 'reconciliation', 'customer']);
export type WorkflowScenario = z.infer<typeof WorkflowScenarioSchema>;

export const CaseCreatedPayloadSchema = z
  .object({
    caseId: EntityIdSchema,
    title: plainTextSchema(200),
    // F35 selects the workflow family for a created case. Old events without
    // the field keep the supply default.
    scenario: WorkflowScenarioSchema.optional(),
    // F83 explicit execution admission. Absence stays explicit legacy replay.
    admissionId: UuidSchema.optional(),
    /** Linked A/B children inherit the persisted parent execution scope. */
    parentRunId: UuidSchema.optional(),
    inheritedExecutionMode: z.enum(['replay', 'live']).optional(),
    childBudgetMicrousd: z
      .string()
      .regex(/^(?:0|[1-9]\d{0,15})$/)
      .optional(),
  })
  .strict();
export type CaseCreatedPayload = z.infer<typeof CaseCreatedPayloadSchema>;

export const CaseCompletedPayloadSchema = z
  .object({
    caseId: EntityIdSchema,
    terminalRunId: EntityIdSchema,
    terminalTriggerEventId: UuidSchema,
    terminalCaseVersion: z.number().int().nonnegative().max(2_147_483_647),
    terminalStatus: z.enum(['resolved', 'escalated', 'cancelled']),
    outcomeEvidenceIds: z.array(EntityIdSchema).max(100),
  })
  .strict();
export type CaseCompletedPayload = z.infer<typeof CaseCompletedPayloadSchema>;

export const DocumentReadyPayloadSchema = z
  .object({
    documentId: EntityIdSchema,
    documentVersionId: EntityIdSchema,
    contentHash: HashSchema,
  })
  .strict();
export type DocumentReadyPayload = z.infer<typeof DocumentReadyPayloadSchema>;

export const WorkflowResumePayloadSchema = z
  .object({
    runId: EntityIdSchema,
    cause: z.enum([
      'human_input',
      'approval_completed',
      'dependency_retry',
      'budget_extension',
    ]),
  })
  .strict();
export type WorkflowResumePayload = z.infer<typeof WorkflowResumePayloadSchema>;

export const ActionRequestedPayloadSchema = z
  .object({
    proposalId: EntityIdSchema,
    actionRevisionId: EntityIdSchema,
    planHash: HashSchema,
  })
  .strict();
export type ActionRequestedPayload = z.infer<typeof ActionRequestedPayloadSchema>;

export const SupplierDelayPayloadSchema = z
  .object({
    supplierId: EntityIdSchema,
    purchaseOrderId: EntityIdSchema,
    existingDocumentIds: z.array(EntityIdSchema).max(20).optional(),
  })
  .strict();
export type SupplierDelayPayload = z.infer<typeof SupplierDelayPayloadSchema>;

export const EnterpriseChangePayloadSchema = z
  .object({
    entityType: z.enum([
      'supplier',
      'product',
      'inventory',
      'purchase_order',
      'sales_order',
      'invoice',
      'customer',
      'delivery',
      'return_authorization',
      'replacement_shipment',
      'credit_note_draft',
      'delivery_address',
    ]),
    entityId: EntityIdSchema,
    version: z.number().int().nonnegative().max(2_147_483_647),
    changedFields: z.array(z.string().min(1).max(100)).min(1).max(50),
    originatingRevisionId: UuidSchema.optional(),
    originatingItemId: UuidSchema.optional(),
    originatingReceiptKey: z.string().min(1).max(200).optional(),
  })
  .strict();
export type EnterpriseChangePayload = z.infer<typeof EnterpriseChangePayloadSchema>;

export const CommunicationCreatedPayloadSchema = z
  .object({
    communicationId: EntityIdSchema,
    customerId: EntityIdSchema.nullable(),
    supplierId: EntityIdSchema.optional(),
    orderId: EntityIdSchema.nullable(),
    version: z.number().int().nonnegative().max(2_147_483_647),
    createdAt: IsoUtcTimestampSchema,
  })
  .strict()
  .refine(
    (value) => (value.customerId === null) !== (value.supplierId === undefined),
    'Exactly one communication recipient identity is required',
  );
export type CommunicationCreatedPayload = z.infer<typeof CommunicationCreatedPayloadSchema>;

export const KnowledgeChangedPayloadSchema = z
  .object({
    documentId: EntityIdSchema,
    documentVersionId: EntityIdSchema,
    publicationState: z.enum(['published', 'withdrawn']),
    retrievalGeneration: z.number().int().positive(),
  })
  .strict();
export type KnowledgeChangedPayload = z.infer<typeof KnowledgeChangedPayloadSchema>;
