import { z } from 'zod';
import { ModelCapabilitySchema, MODEL_ROLES, ModelRoleSchema } from './models.js';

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
    privacyAttestedConfigHash: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
    privacyAttestationSource: z.string().nullable(),
    expiresAt: z.string().nullable(),
    validatedAt: z.string().nullable(),
    activatedAt: z.string().nullable(),
    retiredAt: z.string().nullable(),
    version: z.number().int().nonnegative(),
    routeChecks: z.unknown(),
    catalogRevision: z.string().min(1).max(100).nullable(),
    catalogHash: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
    catalogCheckedAt: z.string().nullable(),
  })
  .strict();
export type AdminModelRevisionSummary = z.infer<typeof AdminModelRevisionSummarySchema>;

export const AdminModelValidationAttemptSchema = z
  .object({
    id: z.uuid(),
    validationId: z.uuid(),
    attempt: z.number().int().positive(),
    configRevision: z.string().min(1).max(100),
    configHash: z.string().regex(/^[a-f0-9]{64}$/),
    workerId: z.string().min(1).max(200),
    outcome: z.enum(['validating', 'ready', 'rejected', 'abandoned']),
    keyConfigured: z.boolean(),
    errorCode: z.string().min(1).max(100).nullable(),
    errorMessage: z.string().min(1).max(1000).nullable(),
    startedAt: z.string(),
    finishedAt: z.string().nullable(),
  })
  .strict();
export type AdminModelValidationAttempt = z.infer<typeof AdminModelValidationAttemptSchema>;

export const AdminModelWorkerSignalSchema = z
  .object({
    observedAt: z.string(),
    workerAvailable: z.boolean(),
    keyConfigured: z.boolean(),
    liveReady: z.boolean(),
    configRevision: z.string().min(1).max(100).nullable(),
    configHash: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  })
  .strict();
export type AdminModelWorkerSignal = z.infer<typeof AdminModelWorkerSignalSchema>;

export const AdminRuntimeBlockerSchema = z
  .object({
    code: z.string().min(1).max(50),
    message: z.string().min(1).max(500),
  })
  .strict();
export type AdminRuntimeBlocker = z.infer<typeof AdminRuntimeBlockerSchema>;

export const ModelLifecycleActionSchema = z.enum(['attest', 'activate', 'retire', 'retry']);
export type ModelLifecycleAction = z.infer<typeof ModelLifecycleActionSchema>;

export const ModelLifecycleRequestSchema = z
  .object({
    action: ModelLifecycleActionSchema,
    expectedVersion: z.number().int().nonnegative(),
    expectedConfigHash: z.string().regex(/^[a-f0-9]{64}$/),
    source: z.string().min(1).max(500).nullable(),
    /**
     * Nullable on the wire because activate/retire/retry send no attestation.
     * The controller and the database command require exactly `true` for the
     * attest action, so a null never enables live execution.
     */
    zdrOnly: z.boolean().nullable(),
  })
  .strict();
export type ModelLifecycleRequest = z.infer<typeof ModelLifecycleRequestSchema>;

export const ModelLifecycleOperationSchema = z
  .object({
    action: ModelLifecycleActionSchema,
    status: z.enum(['candidate', 'validating', 'ready', 'rejected', 'active', 'retired']),
    version: z.number().int().nonnegative(),
    appliedAt: z.string(),
    idempotent: z.boolean(),
  })
  .strict();
export type ModelLifecycleOperation = z.infer<typeof ModelLifecycleOperationSchema>;

export const ModelLifecycleResponseSchema = z
  .object({
    validation: AdminModelRevisionSummarySchema,
    operation: ModelLifecycleOperationSchema,
  })
  .strict();
export type ModelLifecycleResponse = z.infer<typeof ModelLifecycleResponseSchema>;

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
    configuredUpstreamProvider: z.string().min(1).max(100).nullable(),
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
    contextTokens: z.number().int().positive().max(2_000_000),
    embeddingDimensions: z.number().int().positive().max(4096).nullable(),
    roles: z.array(ModelRoleSchema).max(7),
  })
  .strict();
export type AdminAvailableModel = z.infer<typeof AdminAvailableModelSchema>;

/**
 * Reviewed pricing/catalog snapshot import. Metadata-only setup maintenance:
 * it never triggers inference and never accepts a key, URL or prompt.
 */
export const ModelCatalogSnapshotSchema = z
  .object({
    revision: z.string().min(1).max(100),
    checkedAt: z.iso.date(),
    expiresAt: z.iso.date(),
    providerConstraint: z.string().min(1).max(100),
    providerConstraints: z.array(z.string().min(1).max(100)).min(1).max(5).optional(),
    currency: z.literal('USD').optional(),
    roleModels: z.record(z.enum(MODEL_ROLES), z.string().min(1).max(200)),
    models: z
      .record(
        z.string().min(1).max(200),
        z
          .object({
            inputUsdPerMillion: z.string().regex(/^\d{1,9}(?:\.\d{1,6})?$/),
            outputUsdPerMillion: z.string().regex(/^\d{1,9}(?:\.\d{1,6})?$/),
            contextTokens: z.number().int().positive().max(2_000_000),
            capabilities: z.array(ModelCapabilitySchema).min(1).max(5),
            embeddingDimensions: z.number().int().positive().max(4096).nullable(),
          })
          .strict(),
      )
      .refine((models) => Object.keys(models).length >= 1 && Object.keys(models).length <= 20, {
        message: 'A catalog snapshot must contain between 1 and 20 models',
      }),
  })
  .strict();
export type ModelCatalogSnapshot = z.infer<typeof ModelCatalogSnapshotSchema>;

export const ModelCatalogImportRequestSchema = z
  .object({ snapshot: ModelCatalogSnapshotSchema })
  .strict();
export type ModelCatalogImportRequest = z.infer<typeof ModelCatalogImportRequestSchema>;

export const AdminCatalogModelSchema = z
  .object({
    modelId: z.string().min(1).max(200),
    provider: z.string().min(1).max(100),
    capabilities: z.array(ModelCapabilitySchema).max(5),
    inputMicrousdPerToken: z.string().regex(/^(?:0|[1-9]\d{0,8})$/),
    outputMicrousdPerToken: z.string().regex(/^(?:0|[1-9]\d{0,8})$/),
    contextTokens: z.number().int().positive().max(2_000_000),
    embeddingDimensions: z.number().int().positive().max(4096).nullable(),
    roles: z.array(ModelRoleSchema).max(7),
  })
  .strict();
export type AdminCatalogModel = z.infer<typeof AdminCatalogModelSchema>;

export const AdminModelCatalogViewSchema = z
  .object({
    revision: z.string().min(1).max(100),
    contentHash: z.string().regex(/^[a-f0-9]{64}$/),
    source: z.enum(['checked-in', 'admin-import']),
    providerConstraints: z.array(z.string().min(1).max(100)).min(1).max(5),
    checkedAt: z.string(),
    expiresAt: z.string(),
    importedAt: z.string().nullable(),
    importedBy: z.string().nullable(),
    stale: z.boolean(),
    models: z.array(AdminCatalogModelSchema).max(20),
  })
  .strict();
export type AdminModelCatalogView = z.infer<typeof AdminModelCatalogViewSchema>;

export const AdminModelCatalogResponseSchema = z
  .object({ catalog: AdminModelCatalogViewSchema })
  .strict();
export type AdminModelCatalogResponse = z.infer<typeof AdminModelCatalogResponseSchema>;

export const AdminOperationReadinessSchema = z
  .object({
    operation: z.enum([
      'consequential_workflow',
      'assistant',
      'briefing',
      'vision',
      'indexing',
      'hybrid_query',
    ]),
    ready: z.boolean(),
    blockers: z.array(AdminRuntimeBlockerSchema).max(10),
  })
  .strict();
export type AdminOperationReadiness = z.infer<typeof AdminOperationReadinessSchema>;

export const AdminLiveStatusSchema = z
  .object({
    mode: AdminModeSchema,
    liveReady: z.boolean(),
    disabledReason: z.string().min(1).max(500).nullable(),
    blockers: z.array(AdminRuntimeBlockerSchema).max(10),
  })
  .strict();
export type AdminLiveStatus = z.infer<typeof AdminLiveStatusSchema>;

export const AdminModelsViewSchema = z
  .object({
    validation: AdminModelRevisionSummarySchema.nullable(),
    activeRevision: z.string().min(1).max(100).nullable(),
    roles: z.array(AdminModelRoleViewSchema).max(7),
    revisionPins: z.array(AdminConfigPinSchema).max(10),
    revisions: z.array(AdminModelRevisionSummarySchema).max(20),
    validationAttempts: z.array(AdminModelValidationAttemptSchema).max(20),
    workerSignal: AdminModelWorkerSignalSchema.nullable(),
    availableModels: z.array(AdminAvailableModelSchema).max(20),
    catalog: AdminModelCatalogViewSchema,
    operations: z.array(AdminOperationReadinessSchema).max(6),
    liveStatus: AdminLiveStatusSchema,
  })
  .strict();
export type AdminModelsView = z.infer<typeof AdminModelsViewSchema>;

export const ModelAttestationRequestSchema = z
  .object({
    id: z.uuid(),
    expectedVersion: z.number().int().nonnegative(),
    expectedConfigHash: z.string().regex(/^[a-f0-9]{64}$/),
    source: z.string().min(1).max(500),
    zdrOnly: z.literal(true),
  })
  .strict();
export type ModelAttestationRequest = z.infer<typeof ModelAttestationRequestSchema>;

export const ModelRoleRouteSelectionSchema = z
  .object({
    model: z.string().min(1).max(200),
    /**
     * Upstream provider route name from the reviewed catalog snapshot. The
     * transport identity stays `openrouter`; this constraint is never an
     * arbitrary URL or an unbounded browser-selected fallback.
     */
    upstreamProvider: z.string().min(1).max(100).nullable().optional(),
  })
  .strict();
export type ModelRoleRouteSelection = z.infer<typeof ModelRoleRouteSelectionSchema>;

export const ModelRevisionRequestSchema = z
  .object({
    configRevision: z.string().min(1).max(100),
    mode: AdminModeSchema,
    chatModel: z.string().min(1).max(200),
    verifyModel: z.string().min(1).max(200),
    embedModel: z.string().min(1).max(200),
    fallbackModel: z.string().min(1).max(200).nullable(),
    /** Optional exact per-role selection; legacy fields remain the grouped default. */
    roleRoutes: z.partialRecord(ModelRoleSchema, ModelRoleRouteSelectionSchema).optional(),
    fallbackProvider: z.string().min(1).max(100).nullable().optional(),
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
    /** F88 requested versus reported serving attribution. */
    requestedTransports: z.array(z.string().min(1).max(100)).max(10).optional(),
    upstreamConstraints: z.array(z.string().min(1).max(100)).max(10).optional(),
    reportedProviders: z.array(z.string().min(1).max(200)).max(10).optional(),
    reportedModels: z.array(z.string().min(1).max(200)).max(10).optional(),
    providerRequestIds: z.array(z.string().min(1).max(200)).max(10).optional(),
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
