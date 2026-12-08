import { z } from 'zod';
import {
  CostSchema,
  EntityIdSchema,
  EntityRefSchema,
  HashSchema,
  IsoUtcTimestampSchema,
  JsonValueSchema,
  plainTextSchema,
} from './common.js';
import { CaseStatusSchema } from './cases.js';
import { ExecutionAmountSchema } from './execution.js';
import { GatewayAttributionSchema } from './models.js';

export const ASSISTANT_TOOL_NAMES = [
  'cases.search',
  'evidence.get',
  'memory.get_approved',
] as const;
export const AssistantToolNameSchema = z.enum(ASSISTANT_TOOL_NAMES);
export type AssistantToolName = z.infer<typeof AssistantToolNameSchema>;

export const AssistantModeSchema = z.enum(['replay', 'live']);
export type AssistantMode = z.infer<typeof AssistantModeSchema>;

export const AssistantRunStatusSchema = z.enum([
  'queued',
  'running',
  'completed',
  'failed',
  'cancelled',
]);
export type AssistantRunStatus = z.infer<typeof AssistantRunStatusSchema>;

export const AssistantCaseSearchArgsSchema = z
  .object({
    query: plainTextSchema(200).optional(),
    statuses: z.array(CaseStatusSchema).max(8).optional(),
    entityType: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-z][a-z0-9_]*$/)
      .optional(),
    entityIds: z.array(EntityIdSchema).max(20).optional(),
    minimumVerifiedDiscrepancyMinor: z
      .string()
      .regex(/^(?:0|[1-9]\d{0,11})$/, 'Expected non-negative minor units')
      .optional(),
    limit: z.number().int().min(1).max(25).optional(),
  })
  .strict();
export type AssistantCaseSearchArgs = z.infer<
  typeof AssistantCaseSearchArgsSchema
>;

export const AssistantEvidenceArgsSchema = z
  .object({ evidenceId: EntityIdSchema })
  .strict();
export type AssistantEvidenceArgs = z.infer<
  typeof AssistantEvidenceArgsSchema
>;

export const AssistantMemoryArgsSchema = z
  .object({
    query: plainTextSchema(500),
    limit: z.number().int().min(1).max(5).optional(),
  })
  .strict();
export type AssistantMemoryArgs = z.infer<typeof AssistantMemoryArgsSchema>;

export const AssistantCaseSearchItemSchema = z
  .object({
    caseId: EntityIdSchema,
    title: z.string().min(1).max(200),
    status: CaseStatusSchema,
    caseVersion: z.number().int().positive().max(2_147_483_647),
    verifiedDiscrepancyMinor: z
      .string()
      .regex(/^(?:0|[1-9]\d{0,11})$/)
      .nullable(),
    discrepancyEvidenceId: EntityIdSchema.nullable(),
  })
  .strict();
export type AssistantCaseSearchItem = z.infer<
  typeof AssistantCaseSearchItemSchema
>;

export const AssistantEvidenceItemSchema = z
  .object({
    evidenceId: EntityIdSchema,
    caseId: EntityIdSchema.nullable(),
    kind: z.string().min(1).max(64),
    sourceRef: EntityRefSchema.nullable(),
    sourceStatus: z.enum(['available', 'missing']),
    contentHash: HashSchema,
    factsPreview: JsonValueSchema,
  })
  .strict();
export type AssistantEvidenceItem = z.infer<
  typeof AssistantEvidenceItemSchema
>;

export const AssistantMemoryItemSchema = z
  .object({
    entryId: EntityIdSchema,
    revisionId: EntityIdSchema,
    summary: z.string().min(1).max(4000),
    authority: z.literal('historical_experience'),
    approvedAt: IsoUtcTimestampSchema,
    reviewDueAt: IsoUtcTimestampSchema,
    evidenceIds: z.array(EntityIdSchema).max(50),
  })
  .strict();
export type AssistantMemoryItem = z.infer<typeof AssistantMemoryItemSchema>;

export const AssistantCitationSchema = z
  .object({
    evidenceId: EntityIdSchema,
    label: z.string().min(1).max(200),
  })
  .strict();
export type AssistantCitation = z.infer<typeof AssistantCitationSchema>;

export const AssistantSuggestedActionSchema = z
  .object({
    kind: z.enum(['none', 'review_case', 'propose_action', 'clarify']),
    summary: z.string().min(1).max(500),
  })
  .strict();
export type AssistantSuggestedAction = z.infer<
  typeof AssistantSuggestedActionSchema
>;

export const AssistantReplyV1Schema = z
  .object({
    answer: z.string().min(1).max(8000),
    abstained: z.boolean(),
    citations: z.array(AssistantCitationSchema).max(10),
    suggestedAction: AssistantSuggestedActionSchema.nullable(),
  })
  .strict();
export type AssistantReplyV1 = z.infer<typeof AssistantReplyV1Schema>;

export const AssistantConversationSchema = z
  .object({
    id: EntityIdSchema,
    sandboxId: EntityIdSchema,
    caseId: EntityIdSchema.nullable(),
    title: z.string().min(1).max(200),
    version: z.number().int().positive().max(2_147_483_647),
    createdAt: IsoUtcTimestampSchema,
    updatedAt: IsoUtcTimestampSchema,
  })
  .strict();
export type AssistantConversation = z.infer<typeof AssistantConversationSchema>;

export const AssistantMessageSchema = z
  .object({
    id: EntityIdSchema,
    conversationId: EntityIdSchema,
    runId: EntityIdSchema.nullable(),
    role: z.enum(['user', 'assistant']),
    content: z.string().min(1).max(8000),
    citations: z.array(AssistantCitationSchema).max(10),
    createdAt: IsoUtcTimestampSchema,
  })
  .strict();
export type AssistantMessage = z.infer<typeof AssistantMessageSchema>;

export const AssistantConversationDetailSchema = z
  .object({
    conversation: AssistantConversationSchema,
    messages: z.array(AssistantMessageSchema).max(200),
  })
  .strict();
export type AssistantConversationDetail = z.infer<
  typeof AssistantConversationDetailSchema
>;

export const AssistantRunSchema = z
  .object({
    id: EntityIdSchema,
    sandboxId: EntityIdSchema,
    conversationId: EntityIdSchema,
    caseId: EntityIdSchema.nullable(),
    status: AssistantRunStatusSchema,
    mode: AssistantModeSchema,
    admissionId: EntityIdSchema.nullable(),
    configRevision: z.string().min(1).max(100),
    maxMicrousd: ExecutionAmountSchema,
    question: z.string().min(1).max(2000),
    answer: z.string().min(1).max(8000).nullable(),
    citations: z.array(AssistantCitationSchema).max(10),
    cost: CostSchema.nullable(),
    errorCode: z.string().min(1).max(100).nullable(),
    version: z.number().int().positive().max(2_147_483_647),
    createdAt: IsoUtcTimestampSchema,
    updatedAt: IsoUtcTimestampSchema,
  })
  .strict();
export type AssistantRun = z.infer<typeof AssistantRunSchema>;

export const AssistantRunCreateRequestSchema = z
  .object({
    conversationId: EntityIdSchema.optional(),
    caseId: EntityIdSchema.nullable().optional(),
    question: plainTextSchema(2000),
    mode: AssistantModeSchema.optional(),
    /**
     * F87 explicit admission. A live assistant request must carry an admitted
     * assistant operation; a request without one is explicit legacy replay.
     */
    admissionId: EntityIdSchema.optional(),
  })
  .strict();
export type AssistantRunCreateRequest = z.infer<
  typeof AssistantRunCreateRequestSchema
>;

export const AssistantEventTypeSchema = z.enum([
  'status',
  'tool',
  'text_delta',
  'final',
  'error',
]);
export type AssistantEventType = z.infer<typeof AssistantEventTypeSchema>;

export const AssistantToolEventDataSchema = z
  .object({
    toolName: AssistantToolNameSchema,
    ok: z.boolean(),
    summary: z.string().min(1).max(2000),
    evidenceIds: z.array(EntityIdSchema).max(50),
  })
  .strict();
export type AssistantToolEventData = z.infer<
  typeof AssistantToolEventDataSchema
>;

export const AssistantFinalEventDataSchema = z
  .object({
    answer: z.string().min(1).max(8000),
    abstained: z.boolean(),
    citations: z.array(AssistantCitationSchema).max(10),
    suggestedAction: AssistantSuggestedActionSchema.nullable(),
    mode: AssistantModeSchema,
    configRevision: z.string().min(1).max(100).optional(),
    attribution: GatewayAttributionSchema.optional(),
    cost: CostSchema.nullable(),
  })
  .strict();
export type AssistantFinalEventData = z.infer<
  typeof AssistantFinalEventDataSchema
>;

export const AssistantEventDataSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('status'),
      status: AssistantRunStatusSchema,
      message: z.string().min(1).max(500),
    })
    .strict(),
  AssistantToolEventDataSchema.extend({ kind: z.literal('tool') }).strict(),
  z
    .object({
      kind: z.literal('text_delta'),
      text: z.string().min(1).max(2000),
      provisional: z.literal(true),
    })
    .strict(),
  AssistantFinalEventDataSchema.extend({ kind: z.literal('final') }).strict(),
  z
    .object({
      kind: z.literal('error'),
      code: z.string().min(1).max(100),
      message: z.string().min(1).max(2000),
    })
    .strict(),
]);
export type AssistantEventData = z.infer<typeof AssistantEventDataSchema>;

export const AssistantRunEventSchema = z
  .object({
    id: z.number().int().positive().max(2_147_483_647),
    event: AssistantEventTypeSchema,
    data: AssistantEventDataSchema,
  })
  .strict();
export type AssistantRunEvent = z.infer<typeof AssistantRunEventSchema>;
