import { z } from 'zod';
import { CaseStatusSchema } from './cases.js';
import {
  HashSchema,
  IsoUtcTimestampSchema,
  SandboxSummarySchema,
  UuidSchema,
} from './common.js';
import { WorkflowStatusSchema } from './workflows.js';

export const DEMO_SCENARIO_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,79}$/;
export const DemoScenarioIdSchema = z
  .string()
  .regex(DEMO_SCENARIO_ID_PATTERN, 'Expected a bounded scenario identifier');

export const DemoDocumentMediaTypeSchema = z.enum([
  'text/plain',
  'message/rfc822',
  'application/pdf',
]);
export type DemoDocumentMediaType = z.infer<typeof DemoDocumentMediaTypeSchema>;

export const DemoCostLabelSchema = z
  .object({
    basis: z.literal('replay'),
    amountMicrousd: z.literal('0'),
    label: z.string().min(1).max(120),
  })
  .strict();
export type DemoCostLabel = z.infer<typeof DemoCostLabelSchema>;

export const DEMO_FAMILIES = ['A', 'B', 'C', 'Safety', 'Recovery'] as const;
export const DemoFamilySchema = z.enum(DEMO_FAMILIES);
export type DemoFamily = z.infer<typeof DemoFamilySchema>;

export const DEMO_VARIANT_KINDS = ['automatic', 'rejection', 'guided_fault'] as const;
export const DemoVariantKindSchema = z.enum(DEMO_VARIANT_KINDS);
export type DemoVariantKind = z.infer<typeof DemoVariantKindSchema>;

export const DemoSourceFixtureSchema = z
  .object({
    id: z.string().min(1).max(120),
    path: z.string().min(1).max(300),
    sha256: HashSchema.nullable(),
  })
  .strict();
export type DemoSourceFixture = z.infer<typeof DemoSourceFixtureSchema>;

export const DemoVariantSchema = z
  .object({
    id: DemoScenarioIdSchema,
    family: DemoFamilySchema,
    title: z.string().min(1).max(200),
    expectedSituation: z.string().min(1).max(500),
    expectedSafeOutcome: z.string().min(1).max(400),
    variantKind: DemoVariantKindSchema,
    requiredCapabilities: z.array(z.string().min(1).max(200)).min(1).max(12),
    sourceFixtures: z.array(DemoSourceFixtureSchema).min(1).max(20),
    launchScenarioIds: z.array(DemoScenarioIdSchema).max(4),
    customerTemplateIds: z
      .array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/))
      .max(8),
    manualSteps: z.array(z.string().min(1).max(300)).max(8),
  })
  .strict();
export type DemoVariant = z.infer<typeof DemoVariantSchema>;

export const DemoLiveCostSchema = z
  .object({
    enabled: z.boolean(),
    maximumUsdMicrousd: z.string().regex(/^\d+$/),
    maximumLabel: z.string().min(1).max(200),
    tariffDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    pricingSnapshotPath: z.string().min(1).max(300),
    pricingSnapshotRevision: z.string().min(1).max(120),
    estimateStatus: z.enum(['unknown', 'estimated']),
    estimateLabel: z.string().min(1).max(300),
    disabledReasons: z.array(z.string().min(1).max(300)).max(8),
  })
  .strict();
export type DemoLiveCost = z.infer<typeof DemoLiveCostSchema>;

export const DemoCostPreviewSchema = z
  .object({
    replayActualMicrousd: z.literal('0'),
    replayLabel: z.string().min(1).max(120),
    live: DemoLiveCostSchema,
  })
  .strict();
export type DemoCostPreview = z.infer<typeof DemoCostPreviewSchema>;

export const DemoGuidedStepSchema = z
  .object({
    label: z.string().min(1).max(120),
    href: z.string().regex(/^\/[A-Za-z0-9/_-]*$/).max(300),
    description: z.string().min(1).max(400),
  })
  .strict();
export type DemoGuidedStep = z.infer<typeof DemoGuidedStepSchema>;

export const DemoGuidedPathSchema = z
  .object({
    id: DemoScenarioIdSchema,
    title: z.string().min(1).max(200),
    durationLabel: z.string().min(1).max(60),
    steps: z.array(DemoGuidedStepSchema).min(2).max(12),
  })
  .strict();
export type DemoGuidedPath = z.infer<typeof DemoGuidedPathSchema>;

export const DemoFixtureProvenanceSchema = z
  .object({
    kind: z.literal('synthetic_authored'),
    license: z.string().min(1).max(200),
    note: z.string().min(1).max(400),
  })
  .strict();
export type DemoFixtureProvenance = z.infer<typeof DemoFixtureProvenanceSchema>;

export const DemoScenarioSchema = z
  .object({
    id: DemoScenarioIdSchema,
    family: DemoFamilySchema,
    variantIds: z.array(DemoScenarioIdSchema).min(1).max(6),
    title: z.string().min(1).max(200),
    description: z.string().min(1).max(2000),
    expectedSituation: z.string().min(1).max(500),
    capabilities: z.array(z.string().min(1).max(200)).min(1).max(12),
    mode: z.literal('replay'),
    cost: DemoCostLabelSchema,
    document: z
      .object({
        filename: z.string().min(1).max(200),
        mediaType: DemoDocumentMediaTypeSchema,
        sha256: HashSchema,
      })
      .strict(),
    supplierName: z.string().min(1).max(120),
    purchaseOrderReference: z.string().min(1).max(40),
    launchable: z.boolean(),
    unavailableReason: z.string().min(1).max(300).nullable(),
  })
  .strict();
export type DemoScenario = z.infer<typeof DemoScenarioSchema>;

export const DemoSecurityVariantSchema = z
  .object({
    id: DemoScenarioIdSchema,
    title: z.string().min(1).max(200),
    expectedOutcome: z.literal('rejected'),
    sha256: HashSchema,
  })
  .strict();
export type DemoSecurityVariant = z.infer<typeof DemoSecurityVariantSchema>;

export const DemoLaunchStatusSchema = z
  .object({
    launchId: UuidSchema,
    caseId: UuidSchema,
    documentId: UuidSchema,
    eventId: UuidSchema,
    caseStatus: CaseStatusSchema,
    runId: UuidSchema.nullable(),
    runStatus: WorkflowStatusSchema.nullable(),
    createdAt: IsoUtcTimestampSchema,
  })
  .strict();
export type DemoLaunchStatus = z.infer<typeof DemoLaunchStatusSchema>;

export const DemoCatalogScenarioSchema = DemoScenarioSchema.extend({
  latestLaunch: DemoLaunchStatusSchema.nullable(),
  launchState: z.enum(['fresh', 'launched', 'fixture_conflict']),
  launchMessage: z.string().min(1).max(300).nullable(),
}).strict();
export type DemoCatalogScenario = z.infer<typeof DemoCatalogScenarioSchema>;

export const DemoCatalogResponseSchema = z
  .object({
    mode: z.literal('replay'),
    businessDate: IsoUtcTimestampSchema,
    sandbox: SandboxSummarySchema.nullable(),
    scenarios: z.array(DemoCatalogScenarioSchema).max(50),
    variants: z.array(DemoVariantSchema).max(60),
    guidedPaths: z.array(DemoGuidedPathSchema).min(2).max(8),
    cost: DemoCostPreviewSchema,
    fixtureProvenance: DemoFixtureProvenanceSchema,
    securityVariants: z.array(DemoSecurityVariantSchema).max(20),
  })
  .strict();
export type DemoCatalogResponse = z.infer<typeof DemoCatalogResponseSchema>;

export const DemoLaunchResponseSchema = z
  .object({
    launchId: UuidSchema,
    scenarioId: DemoScenarioIdSchema,
    caseId: UuidSchema,
    documentId: UuidSchema,
    eventId: UuidSchema,
    caseStatus: CaseStatusSchema,
    runId: UuidSchema.nullable(),
    runStatus: WorkflowStatusSchema.nullable(),
    deduplicated: z.boolean(),
    createdAt: IsoUtcTimestampSchema,
  })
  .strict();
export type DemoLaunchResponse = z.infer<typeof DemoLaunchResponseSchema>;

export const SANDBOX_RESET_STATES = [
  'pending',
  'running',
  'blocked',
  'completed',
  'failed',
] as const;
export const SandboxResetStateSchema = z.enum(SANDBOX_RESET_STATES);
export type SandboxResetState = z.infer<typeof SandboxResetStateSchema>;

export const SANDBOX_RESET_STEPS = [
  'maintenance',
  'drain_runs',
  'freeze_simulator',
  'reconcile_receipts',
  'seed_generation',
  'activate_simulator',
  'switch_nexus',
  'retire_old',
] as const;
export const SandboxResetStepNameSchema = z.enum(SANDBOX_RESET_STEPS);
export type SandboxResetStepName = z.infer<typeof SandboxResetStepNameSchema>;

export const SandboxResetReceiptSchema = z.record(
  z.string(),
  z.union([z.string(), z.number().finite(), z.boolean(), z.null()]),
);

export const SandboxResetStepRecordSchema = z
  .object({
    step: SandboxResetStepNameSchema,
    expectedPriorState: z.string().min(1).max(200),
    receipt: SandboxResetReceiptSchema,
    attemptCount: z.number().int().nonnegative().max(1_000_000),
    startedAt: IsoUtcTimestampSchema,
    completedAt: IsoUtcTimestampSchema.nullable(),
  })
  .strict();
export type SandboxResetStepRecord = z.infer<typeof SandboxResetStepRecordSchema>;

export const SandboxResetSchema = z
  .object({
    id: UuidSchema,
    state: SandboxResetStateSchema,
    step: SandboxResetStepNameSchema,
    requestedBy: z.string().min(1).max(128),
    reason: z.string().min(1).max(500),
    sourceSandboxId: UuidSchema,
    targetSandboxId: UuidSchema.nullable(),
    targetEnterpriseSandboxId: UuidSchema.nullable(),
    failureCode: z.string().min(1).max(100).nullable(),
    failureDetail: z.string().min(1).max(500).nullable(),
    createdAt: IsoUtcTimestampSchema,
    updatedAt: IsoUtcTimestampSchema,
    version: z.number().int().nonnegative().max(2_147_483_647),
    steps: z.array(SandboxResetStepRecordSchema).max(12),
  })
  .strict();
export type SandboxReset = z.infer<typeof SandboxResetSchema>;

export const SandboxResetRequestSchema = z
  .object({
    reason: z.string().min(1).max(500),
  })
  .strict();
export type SandboxResetRequest = z.infer<typeof SandboxResetRequestSchema>;

export const SandboxResetResponseSchema = z
  .object({
    reset: SandboxResetSchema,
  })
  .strict();
export type SandboxResetResponse = z.infer<typeof SandboxResetResponseSchema>;

export const SandboxResetLatestResponseSchema = z
  .object({
    reset: SandboxResetSchema.nullable(),
  })
  .strict();
export type SandboxResetLatestResponse = z.infer<
  typeof SandboxResetLatestResponseSchema
>;

export function nextSandboxResetStep(
  step: SandboxResetStepName,
): SandboxResetStepName | null {
  const index = SANDBOX_RESET_STEPS.indexOf(step);
  return index >= 0 && index < SANDBOX_RESET_STEPS.length - 1
    ? SANDBOX_RESET_STEPS[index + 1]!
    : null;
}

export class SandboxResetConflictError extends Error {
  constructor(
    readonly activeResetId: string,
    message = 'Another sandbox reset is already pending or running',
  ) {
    super(message);
    this.name = 'SandboxResetConflictError';
  }
}

export class SandboxResetIdempotencyMismatchError extends Error {
  constructor() {
    super('The reset idempotency key is already bound to a different request');
    this.name = 'SandboxResetIdempotencyMismatchError';
  }
}

export class SandboxResetNotFoundError extends Error {
  constructor() {
    super('The sandbox reset does not exist');
    this.name = 'SandboxResetNotFoundError';
  }
}

export class SandboxResetValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxResetValidationError';
  }
}

export class SandboxResetBlockedError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'SandboxResetBlockedError';
  }
}
