import { z } from 'zod';
import { ModelCapabilitySchema, ModelRoleSchema } from './models.js';

/**
 * F50 administrative reads and bounded writes. These schemas intentionally
 * expose routing metadata, usage totals and run-level limits only. No schema
 * accepts an API key, an arbitrary provider URL, a prompt or a security toggle.
 */

export const AdminModeSchema = z.enum(['replay', 'live']);
export type AdminMode = z.infer<typeof AdminModeSchema>;

export const RuntimeLimitConfigSchema = z
  .object({
    /** Active-work ceiling for newly scheduled runs, in milliseconds. */
    maxActiveMs: z.number().int().min(1000).max(300_000),
    /** Upper bound applied to non-external step retries of new runs. */
    maxStepAttempts: z.number().int().min(1).max(3),
  })
  .strict();
export type RuntimeLimitConfig = z.infer<typeof RuntimeLimitConfigSchema>;

export const RuntimeLimitRevisionStatusSchema = z.enum(['candidate', 'active', 'retired']);
export type RuntimeLimitRevisionStatus = z.infer<typeof RuntimeLimitRevisionStatusSchema>;

export const RuntimeLimitRevisionSchema = z
  .object({
    id: z.uuid(),
    revision: z.string().min(1).max(100),
    status: RuntimeLimitRevisionStatusSchema,
    config: RuntimeLimitConfigSchema,
    createdBy: z.string().min(1).max(200),
    createdAt: z.string(),
    activatedAt: z.string().nullable(),
    retiredAt: z.string().nullable(),
    version: z.number().int().nonnegative(),
  })
  .strict();
export type RuntimeLimitRevision = z.infer<typeof RuntimeLimitRevisionSchema>;

export const RuntimeLimitRevisionRequestSchema = z
  .object({
    revision: z.string().min(1).max(100),
    config: RuntimeLimitConfigSchema,
  })
  .strict();
export type RuntimeLimitRevisionRequest = z.infer<typeof RuntimeLimitRevisionRequestSchema>;

export const RuntimeLimitActivateRequestSchema = z
  .object({
    revisionId: z.uuid(),
    expectedVersion: z.number().int().nonnegative(),
  })
  .strict();
export type RuntimeLimitActivateRequest = z.infer<typeof RuntimeLimitActivateRequestSchema>;

export const AdminLimitsViewSchema = z
  .object({
    sandboxId: z.uuid(),
    hardBounds: RuntimeLimitConfigSchema,
    active: RuntimeLimitRevisionSchema.nullable(),
    revisions: z.array(RuntimeLimitRevisionSchema).max(20),
  })
  .strict();
export type AdminLimitsView = z.infer<typeof AdminLimitsViewSchema>;

export const AdminModelRevisionSummarySchema = z
  .object({
    id: z.uuid(),
    configRevision: z.string().min(1).max(100),
    configHash: z.string().regex(/^[a-f0-9]{64}$/),
    mode: AdminModeSchema,
    status: z.enum(['candidate', 'validating', 'ready', 'rejected', 'active', 'retired']),
    keyConfigured: z.boolean(),
    privacyZdrOnly: z.boolean(),
    privacyAttestedAt: z.string().nullable(),
    privacyAttestationSource: z.string().nullable(),
    expiresAt: z.string().nullable(),
    validatedAt: z.string().nullable(),
    version: z.number().int().nonnegative(),
    routeChecks: z.unknown(),
  })
  .strict();
export type AdminModelRevisionSummary = z.infer<typeof AdminModelRevisionSummarySchema>;

export const AdminModelUsageRouteSchema = z
  .object({
    provider: z.string().min(1).max(100),
    model: z.string().min(1).max(200),
    mode: AdminModeSchema,
    calls: z.number().int().nonnegative(),
    settledMicrousd: z.string().regex(/^(?:0|[1-9]\d{0,15})$/),
  })
  .strict();
export type AdminModelUsageRoute = z.infer<typeof AdminModelUsageRouteSchema>;

export const AdminModelRoleViewSchema = z
  .object({
    role: ModelRoleSchema,
    configuredProvider: z.string().min(1).max(100),
    configuredModel: z.string().min(1).max(200),
    configuredPromptVersion: z.string().min(1).max(100),
    usedRoutes: z.array(AdminModelUsageRouteSchema).max(10),
  })
  .strict();
export type AdminModelRoleView = z.infer<typeof AdminModelRoleViewSchema>;

export const AdminConfigPinSchema = z
  .object({
    runId: z.uuid(),
    definitionName: z.string().min(1).max(100),
    status: z.string().min(1).max(50),
    modelRevision: z.string().min(1).max(100),
    configRevision: z.string().min(1).max(100),
    createdAt: z.string(),
  })
  .strict();
export type AdminConfigPin = z.infer<typeof AdminConfigPinSchema>;

export const AdminAvailableModelSchema = z
  .object({
    modelId: z.string().min(1).max(200),
    provider: z.string().min(1).max(100),
    capabilities: z.array(ModelCapabilitySchema).max(5),
    inputMicrousdPerToken: z.string().regex(/^(?:0|[1-9]\d{0,8})$/),
    outputMicrousdPerToken: z.string().regex(/^(?:0|[1-9]\d{0,8})$/),
    roles: z.array(ModelRoleSchema).max(7),
  })
  .strict();
export type AdminAvailableModel = z.infer<typeof AdminAvailableModelSchema>;

export const AdminLiveStatusSchema = z
  .object({
    mode: AdminModeSchema,
    liveReady: z.boolean(),
    disabledReason: z.string().min(1).max(500).nullable(),
  })
  .strict();
export type AdminLiveStatus = z.infer<typeof AdminLiveStatusSchema>;

export const AdminModelsViewSchema = z
  .object({
    validation: AdminModelRevisionSummarySchema.nullable(),
    activeRevision: z.string().min(1).max(100).nullable(),
    roles: z.array(AdminModelRoleViewSchema).max(7),
    revisionPins: z.array(AdminConfigPinSchema).max(10),
    availableModels: z.array(AdminAvailableModelSchema).max(10),
    liveStatus: AdminLiveStatusSchema,
  })
  .strict();
export type AdminModelsView = z.infer<typeof AdminModelsViewSchema>;

export const ModelRevisionRequestSchema = z
  .object({
    configRevision: z.string().min(1).max(100),
    mode: AdminModeSchema,
    chatModel: z.string().min(1).max(200),
    verifyModel: z.string().min(1).max(200),
    embedModel: z.string().min(1).max(200),
    fallbackModel: z.string().min(1).max(200).nullable(),
  })
  .strict();
export type ModelRevisionRequest = z.infer<typeof ModelRevisionRequestSchema>;

export const ModelRevisionResponseSchema = z
  .object({
    validation: AdminModelRevisionSummarySchema,
  })
  .strict();
export type ModelRevisionResponse = z.infer<typeof ModelRevisionResponseSchema>;

export const AdminUsageTotalsSchema = z
  .object({
    calls: z.number().int().nonnegative(),
    replayCalls: z.number().int().nonnegative(),
    liveCalls: z.number().int().nonnegative(),
    reservedCalls: z.number().int().nonnegative(),
    settledCalls: z.number().int().nonnegative(),
    failedCalls: z.number().int().nonnegative(),
    uncertainCalls: z.number().int().nonnegative(),
    /** Replay spend is always zero and is labelled separately. */
    replayActualMicrousd: z.string().regex(/^(?:0|[1-9]\d{0,15})$/),
    /** Settled live amounts whose basis is provider-reported. */
    reportedMicrousd: z.string().regex(/^(?:0|[1-9]\d{0,15})$/),
    /** Settled live amounts derived from the configured token tariff. */
    estimatedMicrousd: z.string().regex(/^(?:0|[1-9]\d{0,15})$/),
    /** Conservative pre-call reservations still open. */
    reservedMicrousd: z.string().regex(/^(?:0|[1-9]\d{0,15})$/),
    /** Reservations retained after a timeout or unaccounted response. */
    uncertainMicrousd: z.string().regex(/^(?:0|[1-9]\d{0,15})$/),
  })
  .strict();
export type AdminUsageTotals = z.infer<typeof AdminUsageTotalsSchema>;

export const AdminUsageRoleRowSchema = z
  .object({
    role: ModelRoleSchema,
    mode: AdminModeSchema,
    provider: z.string().min(1).max(100),
    model: z.string().min(1).max(200),
    calls: z.number().int().nonnegative(),
    settledMicrousd: z.string().regex(/^(?:0|[1-9]\d{0,15})$/),
  })
  .strict();
export type AdminUsageRoleRow = z.infer<typeof AdminUsageRoleRowSchema>;

export const AdminUsageProviderRowSchema = z
  .object({
    provider: z.string().min(1).max(100),
    model: z.string().min(1).max(200),
    calls: z.number().int().nonnegative(),
    reportedMicrousd: z.string().regex(/^(?:0|[1-9]\d{0,15})$/),
    estimatedMicrousd: z.string().regex(/^(?:0|[1-9]\d{0,15})$/),
  })
  .strict();
export type AdminUsageProviderRow = z.infer<typeof AdminUsageProviderRowSchema>;

export const AdminUncertainCallSchema = z
  .object({
    callId: z.uuid(),
    role: ModelRoleSchema,
    provider: z.string().min(1).max(100),
    model: z.string().min(1).max(200),
    reservedMicrousd: z.string().regex(/^(?:0|[1-9]\d{0,15})$/),
    startedAt: z.string(),
  })
  .strict();
export type AdminUncertainCall = z.infer<typeof AdminUncertainCallSchema>;

export const AdminUsageViewSchema = z
  .object({
    sandboxId: z.uuid(),
    asOf: z.string(),
    totals: AdminUsageTotalsSchema,
    byRole: z.array(AdminUsageRoleRowSchema).max(50),
    byProvider: z.array(AdminUsageProviderRowSchema).max(50),
    uncertain: z.array(AdminUncertainCallSchema).max(10),
  })
  .strict();
export type AdminUsageView = z.infer<typeof AdminUsageViewSchema>;
