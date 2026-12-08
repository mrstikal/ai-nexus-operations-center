import { z } from 'zod';
import {
  CostSchema,
  EntityIdSchema,
  IsoUtcTimestampSchema,
  plainTextSchema,
  UuidSchema,
} from './common.js';
import { ExecutionAmountSchema, ExecutionModeSchema } from './execution.js';
import { GatewayAttributionSchema, ModelUsageSchema } from './models.js';

const countSchema = z.number().int().nonnegative().max(10_000_000);
const microusdSchema = z
  .string()
  .regex(/^(?:0|[1-9]\d{0,15})$/, 'Expected a non-negative integer micro-USD string');

export const DashboardCaseCountsSchema = z
  .object({
    new: countSchema,
    investigating: countSchema,
    needsInput: countSchema,
    needsApproval: countSchema,
    executing: countSchema,
    resolved: countSchema,
    escalated: countSchema,
    cancelled: countSchema,
  })
  .strict();
export type DashboardCaseCounts = z.infer<typeof DashboardCaseCountsSchema>;

export const DashboardRunCountsSchema = z
  .object({
    queued: countSchema,
    running: countSchema,
    waitingInput: countSchema,
    waitingApproval: countSchema,
    waitingDependency: countSchema,
    blocked: countSchema,
    budgetExhausted: countSchema,
    completed: countSchema,
    failed: countSchema,
    cancelled: countSchema,
  })
  .strict();
export type DashboardRunCounts = z.infer<typeof DashboardRunCountsSchema>;

export const DashboardActionCountsSchema = z
  .object({
    pending: countSchema,
    inProgress: countSchema,
    succeeded: countSchema,
    retryableFailure: countSchema,
    unknown: countSchema,
    permanentFailure: countSchema,
    cancelled: countSchema,
  })
  .strict();
export type DashboardActionCounts = z.infer<typeof DashboardActionCountsSchema>;

export const DashboardAiCountsSchema = z
  .object({
    calls: countSchema,
    replayCalls: countSchema,
    liveCalls: countSchema,
    reservedCalls: countSchema,
    settledCalls: countSchema,
    failedCalls: countSchema,
    uncertainCalls: countSchema,
    settledMicrousd: microusdSchema,
    reservedMicrousd: microusdSchema,
  })
  .strict();
export type DashboardAiCounts = z.infer<typeof DashboardAiCountsSchema>;

export const DashboardCountsSchema = z
  .object({
    cases: DashboardCaseCountsSchema,
    runs: DashboardRunCountsSchema,
    actions: DashboardActionCountsSchema,
    ai: DashboardAiCountsSchema,
    pendingApprovals: countSchema,
    deadLetters: countSchema,
  })
  .strict();
export type DashboardCounts = z.infer<typeof DashboardCountsSchema>;

export const DASHBOARD_METRIC_UNITS = ['count', 'microusd'] as const;
export const DashboardMetricUnitSchema = z.enum(DASHBOARD_METRIC_UNITS);
export type DashboardMetricUnit = z.infer<typeof DashboardMetricUnitSchema>;

export const DashboardMetricKeySchema = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[a-z][a-z0-9_.-]*$/);

export const DashboardMetricSchema = z
  .object({
    key: DashboardMetricKeySchema,
    label: plainTextSchema(120),
    value: z.string().min(1).max(24),
    unit: DashboardMetricUnitSchema,
    sourceIds: z.array(EntityIdSchema).max(20),
  })
  .strict();
export type DashboardMetric = z.infer<typeof DashboardMetricSchema>;

export const DASHBOARD_ATTENTION_KINDS = [
  'case_needs_input',
  'case_needs_approval',
  'case_escalated',
  'run_blocked',
  'run_budget_exhausted',
  'dead_letter',
  'action_unknown',
] as const;
export const DashboardAttentionKindSchema = z.enum(DASHBOARD_ATTENTION_KINDS);
export type DashboardAttentionKind = z.infer<
  typeof DashboardAttentionKindSchema
>;

export const DashboardAttentionItemSchema = z
  .object({
    id: z.string().min(1).max(100),
    kind: DashboardAttentionKindSchema,
    severity: z.enum(['info', 'review', 'danger']),
    title: plainTextSchema(200),
    detail: plainTextSchema(500).nullable(),
    caseId: UuidSchema.nullable(),
    runId: UuidSchema.nullable(),
  })
  .strict();
export type DashboardAttentionItem = z.infer<
  typeof DashboardAttentionItemSchema
>;

export const DashboardSnapshotSchema = z
  .object({
    snapshotId: UuidSchema,
    sandboxId: UuidSchema,
    asOf: IsoUtcTimestampSchema,
    version: z.string().min(1).max(128),
    counts: DashboardCountsSchema,
    metrics: z.array(DashboardMetricSchema).max(64),
    attention: z.array(DashboardAttentionItemSchema).max(50),
    caseIds: z.array(UuidSchema).max(100),
  })
  .strict();
export type DashboardSnapshot = z.infer<typeof DashboardSnapshotSchema>;

export const DashboardBriefingStatusSchema = z.enum([
  'queued',
  'running',
  'completed',
  'failed',
]);
export type DashboardBriefingStatus = z.infer<
  typeof DashboardBriefingStatusSchema
>;

export const DashboardBriefingSectionSchema = z
  .object({
    title: plainTextSchema(120),
    text: plainTextSchema(1000),
    metricKeys: z.array(DashboardMetricKeySchema).max(10),
    caseIds: z.array(UuidSchema).max(10),
  })
  .strict();
export type DashboardBriefingSection = z.infer<
  typeof DashboardBriefingSectionSchema
>;

/** Closed model output for a live briefing; replay uses the deterministic generator. */
export const DashboardBriefingV1Schema = z
  .object({
    sections: z.array(DashboardBriefingSectionSchema).min(1).max(8),
  })
  .strict();
export type DashboardBriefingV1 = z.infer<typeof DashboardBriefingV1Schema>;

export const DashboardBriefingSchema = z
  .object({
    id: UuidSchema,
    sandboxId: UuidSchema,
    snapshotId: UuidSchema,
    asOf: IsoUtcTimestampSchema,
    status: DashboardBriefingStatusSchema,
    mode: ExecutionModeSchema,
    admissionId: EntityIdSchema.nullable(),
    configRevision: z.string().min(1).max(100),
    maxMicrousd: ExecutionAmountSchema,
    sections: z.array(DashboardBriefingSectionSchema).max(8),
    usage: ModelUsageSchema.nullable(),
    attribution: GatewayAttributionSchema.nullable().optional(),
    cost: CostSchema.nullable(),
    errorCode: z.string().min(1).max(100).nullable(),
    createdAt: IsoUtcTimestampSchema,
    completedAt: IsoUtcTimestampSchema.nullable(),
  })
  .strict();
export type DashboardBriefing = z.infer<typeof DashboardBriefingSchema>;

/**
 * F87: a briefing is an explicit admitted operation. The request carries the
 * admitted briefing operation instead of an empty object, so the API can bind
 * the persisted snapshot, pinned model configuration and spending scope.
 */
export const DashboardBriefingRequestSchema = z
  .object({ admissionId: EntityIdSchema })
  .strict();
export type DashboardBriefingRequest = z.infer<
  typeof DashboardBriefingRequestSchema
>;
