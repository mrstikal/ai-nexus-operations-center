import { z } from 'zod';
import { CaseStatusSchema } from './cases.js';
import { UuidSchema } from './common.js';
import {
  WaitReasonSchema,
  WorkflowStatusSchema,
  WorkflowStepStatusSchema,
} from './workflows.js';

export const RUN_EVENT_TYPES = [
  'step',
  'status',
  'text_delta',
  'final',
  'error',
] as const;
export const RunEventTypeSchema = z.enum(RUN_EVENT_TYPES);
export type RunEventType = z.infer<typeof RunEventTypeSchema>;

export const RunEventIdSchema = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER);

export const RunStepEventDataSchema = z
  .object({
    step: z.string().min(1).max(100),
    status: WorkflowStepStatusSchema,
    attempt: z.number().int().min(0).max(10),
    durationMs: z.number().int().min(0).max(600_000).nullable(),
    errorClass: z.string().min(1).max(100).nullable(),
    count: z.number().int().min(0).max(1_000),
  })
  .strict();
export type RunStepEventData = z.infer<typeof RunStepEventDataSchema>;

export const RunStatusEventDataSchema = z
  .object({
    status: z.string().min(1).max(100),
    caseStatus: CaseStatusSchema.nullable(),
    waitReason: WaitReasonSchema.nullable(),
    errorClass: z.string().min(1).max(100).nullable(),
    count: z.number().int().min(0).max(1_000).nullable(),
  })
  .strict();
export type RunStatusEventData = z.infer<typeof RunStatusEventDataSchema>;

export const RunTextDeltaEventDataSchema = z
  .object({
    text: z.string().min(1).max(2_000),
    provisional: z.literal(true),
  })
  .strict();
export type RunTextDeltaEventData = z.infer<
  typeof RunTextDeltaEventDataSchema
>;

export const RunFinalEventDataSchema = z
  .object({
    caseStatus: CaseStatusSchema,
    caseVersion: z.number().int().positive(),
    evidenceCount: z.number().int().min(0).max(100),
  })
  .strict();
export type RunFinalEventData = z.infer<typeof RunFinalEventDataSchema>;

export const RunErrorEventDataSchema = z
  .object({
    code: z.string().min(1).max(100),
    message: z.string().min(1).max(200).optional(),
  })
  .strict();
export type RunErrorEventData = z.infer<typeof RunErrorEventDataSchema>;

export const RunEventSchema = z.discriminatedUnion('event', [
  z
    .object({
      id: RunEventIdSchema,
      event: z.literal('step'),
      data: RunStepEventDataSchema,
    })
    .strict(),
  z
    .object({
      id: RunEventIdSchema,
      event: z.literal('status'),
      data: RunStatusEventDataSchema,
    })
    .strict(),
  z
    .object({
      id: RunEventIdSchema,
      event: z.literal('text_delta'),
      data: RunTextDeltaEventDataSchema,
    })
    .strict(),
  z
    .object({
      id: RunEventIdSchema,
      event: z.literal('final'),
      data: RunFinalEventDataSchema,
    })
    .strict(),
  z
    .object({
      id: RunEventIdSchema,
      event: z.literal('error'),
      data: RunErrorEventDataSchema,
    })
    .strict(),
]);
export type RunEvent = z.infer<typeof RunEventSchema>;

export const RunEventsPageSchema = z
  .object({
    items: z.array(RunEventSchema).max(200),
    nextAfter: RunEventIdSchema.nullable(),
    hasMore: z.boolean(),
  })
  .strict();
export type RunEventsPage = z.infer<typeof RunEventsPageSchema>;

export const RunEventsQuerySchema = z
  .object({
    after: z.coerce.number().int().nonnegative().optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
  })
  .strict();
export type RunEventsQuery = z.infer<typeof RunEventsQuerySchema>;

export const RunStepSummarySchema = z
  .object({
    stepKey: z.string().min(1).max(100),
    stepKind: z.enum(['pure', 'read', 'external']),
    status: WorkflowStepStatusSchema,
    attemptCount: z.number().int().min(0).max(10),
    maxAttempts: z.number().int().min(1).max(10),
    errorClass: z.string().min(1).max(100).nullable(),
    startedAt: z.string().datetime().nullable(),
    finishedAt: z.string().datetime().nullable(),
  })
  .strict();
export type RunStepSummary = z.infer<typeof RunStepSummarySchema>;

export const RunExecutionIdentitySchema = z
  .object({
    admissionId: UuidSchema.nullable(),
    mode: z.enum(['replay', 'live']),
    operationKind: z.string().min(1).max(100),
    configRevisionId: UuidSchema.nullable(),
    configRevision: z.string().min(1).max(100),
    configHash: z.string().regex(/^[a-f0-9]{64}$/),
    priceIdentity: z.string().min(1).max(200),
    maxMicrousd: z.string().regex(/^(?:0|[1-9]\d{0,15})$/),
    provenance: z.string().min(1).max(100),
  })
  .strict();
export type RunExecutionIdentity = z.infer<typeof RunExecutionIdentitySchema>;

export const RunUsageSummarySchema = z
  .object({
    calls: z.number().int().nonnegative(),
    liveCalls: z.number().int().nonnegative(),
    replayCalls: z.number().int().nonnegative(),
    settledMicrousd: z.string().regex(/^\d+$/),
    reservedMicrousd: z.string().regex(/^\d+$/),
    uncertainMicrousd: z.string().regex(/^\d+$/),
    uncertainCalls: z.number().int().nonnegative(),
    /** F88 requested/reported serving attribution seen on this run. */
    requestedModels: z.array(z.string().min(1).max(200)).max(10).optional(),
    requestedTransports: z.array(z.string().min(1).max(100)).max(10).optional(),
    upstreamConstraints: z.array(z.string().min(1).max(100)).max(10).optional(),
    reportedProviders: z.array(z.string().min(1).max(200)).max(10).optional(),
    reportedModels: z.array(z.string().min(1).max(200)).max(10).optional(),
    providerRequestIds: z.array(z.string().min(1).max(200)).max(10).optional(),
  })
  .strict();
export type RunUsageSummary = z.infer<typeof RunUsageSummarySchema>;

export const RunDetailSchema = z
  .object({
    id: UuidSchema,
    sandboxId: UuidSchema,
    caseId: UuidSchema,
    caseStatus: CaseStatusSchema,
    caseVersion: z.number().int().nonnegative(),
    definitionName: z.string().min(1).max(100),
    definitionVersion: z.string().min(1).max(100),
    status: WorkflowStatusSchema,
    waitReason: WaitReasonSchema.nullable(),
    effectiveAt: z.string().datetime(),
    activeMsLimit: z.number().int().positive(),
    activeMsUsed: z.number().int().nonnegative(),
    deadlineAt: z.string().datetime(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    execution: RunExecutionIdentitySchema.nullable().optional(),
    usage: RunUsageSummarySchema.nullable().optional(),
    steps: z.array(RunStepSummarySchema).max(100),
  })
  .strict();
export type RunDetail = z.infer<typeof RunDetailSchema>;
