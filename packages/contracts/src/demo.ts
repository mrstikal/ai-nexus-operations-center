import { z } from 'zod';
import { ActionProposalStatusSchema } from './actions.js';
import { CaseStatusSchema } from './cases.js';
import {
  HashSchema,
  IsoUtcTimestampSchema,
  RoleSchema,
  SandboxSummarySchema,
  UuidSchema,
} from './common.js';
import { CustomerTemplateIdSchema } from './customer-templates.js';
import { WorkflowStatusSchema } from './workflows.js';

export const DEMO_SCENARIO_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,79}$/;
export const DemoScenarioIdSchema = z
  .string()
  .regex(DEMO_SCENARIO_ID_PATTERN, 'Expected a bounded scenario identifier');

export const DemoLaunchRequestSchema = z
  .object({
    /** Optional F83 admitted execution identity; absent means legacy replay. */
    admissionId: UuidSchema.optional(),
  })
  .strict();
export type DemoLaunchRequest = z.infer<typeof DemoLaunchRequestSchema>;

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
    /**
     * Per-operation server hard ceilings. The catalog-level USD 5 figure is a
     * demo-library evaluation allowance, never a workflow or per-launch cap.
     */
    operations: z
      .array(
        z
          .object({
            operationKind: z.enum(['supply', 'reconciliation', 'customer']),
            hardCapMicrousd: z.string().regex(/^\d+$/),
            label: z.string().min(1).max(200),
          })
          .strict(),
      )
      .min(1)
      .max(6),
  })
  .strict();
export type DemoCostPreview = z.infer<typeof DemoCostPreviewSchema>;

export const DEMO_TOUR_IDS = [
  'overview-60s',
  'supply-5m',
  'reconciliation-5m',
  'customer-5m',
] as const;
export const DemoTourIdSchema = z.enum(DEMO_TOUR_IDS);
export type DemoTourId = z.infer<typeof DemoTourIdSchema>;

export const DEMO_TOUR_STEP_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,59}$/;
export const DemoTourStepIdSchema = z
  .string()
  .regex(DEMO_TOUR_STEP_ID_PATTERN, 'Expected a bounded tour step identifier');
export type DemoTourStepId = z.infer<typeof DemoTourStepIdSchema>;

export const CASE_TABS = [
  'overview',
  'alternatives',
  'reconciliation',
  'evidence',
  'verification',
  'memory',
  'history',
  'trace',
  'actions',
  'resolution',
  'communication',
  'links',
] as const;
export const CaseTabSchema = z.enum(CASE_TABS);
export type CaseTab = z.infer<typeof CaseTabSchema>;

export const TOUR_CAPABILITY_TAGS = [
  'ai',
  'deterministic',
  'human_control',
  'simulated_effect',
  'safety',
] as const;
export const TourCapabilityTagSchema = z.enum(TOUR_CAPABILITY_TAGS);
export type TourCapabilityTag = z.infer<typeof TourCapabilityTagSchema>;

export const TOUR_ANCHOR_IDS = [
  'dashboard.attention',
  'dashboard.runtime',
  'demo.catalog',
  'demo.scenario.launch',
  'demo.customer.template',
  'case.tab',
  'case.evidence.locator',
  'case.alternatives.table',
  'case.verification.summary',
  'case.actions.revision',
  'case.input',
  'case.resolution',
  'case.communication',
  'case.links',
  'case.history.receipt',
  'approvals.queue',
  'approvals.decision',
  'document.correction',
  'document.resume',
] as const;
export const TourAnchorIdSchema = z.enum(TOUR_ANCHOR_IDS);
export type TourAnchorId = z.infer<typeof TourAnchorIdSchema>;

export const TOUR_TARGET_SCREENS = [
  'dashboard',
  'demo.catalog',
  'demo.customer',
  'approvals.queue',
  'approvals.proposal',
  'case',
  'document',
  'cases.list',
  'documents.list',
] as const;
export const TourTargetScreenSchema = z.enum(TOUR_TARGET_SCREENS);
export type TourTargetScreen = z.infer<typeof TourTargetScreenSchema>;

/**
 * Symbolic destinations only. No href, selector, URL, script or query key is
 * admitted from manifest data; a resolver builds the exact path from bindings.
 */
export const TourTargetSchema = z.discriminatedUnion('screen', [
  z.object({ screen: z.literal('dashboard') }).strict(),
  z
    .object({
      screen: z.literal('demo.catalog'),
      scenarioId: DemoScenarioIdSchema.optional(),
    })
    .strict(),
  z
    .object({
      screen: z.literal('demo.customer'),
      customerTemplateId: CustomerTemplateIdSchema.optional(),
    })
    .strict(),
  z.object({ screen: z.literal('approvals.queue') }).strict(),
  z.object({ screen: z.literal('approvals.proposal') }).strict(),
  z.object({ screen: z.literal('case'), tab: CaseTabSchema }).strict(),
  z.object({ screen: z.literal('document') }).strict(),
  z.object({ screen: z.literal('cases.list') }).strict(),
  z.object({ screen: z.literal('documents.list') }).strict(),
]);
export type TourTarget = z.infer<typeof TourTargetSchema>;

export const TOUR_WAIT_REASON_KINDS = [
  'human_input',
  'approval',
  'dependency',
  'budget',
] as const;
export const TourWaitReasonKindSchema = z.enum(TOUR_WAIT_REASON_KINDS);
export type TourWaitReasonKind = z.infer<typeof TourWaitReasonKindSchema>;

export const TOUR_APPROVER_ROLES = ['approver_ops', 'approver_finance'] as const;
export const TourApproverRoleSchema = z.enum(TOUR_APPROVER_ROLES);
export type TourApproverRole = z.infer<typeof TourApproverRoleSchema>;

function uniqueTourArray<T extends z.ZodType>(
  schema: T,
  minLength: number,
  maxLength: number,
) {
  return z
    .array(schema)
    .min(minLength)
    .max(maxLength)
    .refine(
      (values) => new Set(values).size === values.length,
      'Tour array entries must be unique',
    );
}

/**
 * Tour-specific bounded plain-text rule: stricter than the global
 * plainTextSchema. It rejects angle brackets, Markdown link forms and C0/DEL
 * control characters. Dynamic status and role values are rendered separately.
 */
export function tourPlainTextSchema(maxLength: number) {
  return z
    .string()
    .min(1)
    .max(maxLength)
    .refine(
      (value) =>
        !/[<>]/.test(value) &&
        !/!?\[[^\]]*\]\([^)]*\)/.test(value) &&
        !/\[[^\]]*\]\[[^\]]*\]/.test(value) &&
        ![...value].some((character) => {
          const code = character.codePointAt(0) ?? 0;
          return code <= 31 || code === 127;
        }),
      'Expected tour plain text without angle brackets, Markdown links or control characters',
    );
}

export const TourCompletionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('manual') }).strict(),
  z.object({ kind: z.literal('launch_recorded') }).strict(),
  z.object({ kind: z.literal('customer_case_bound') }).strict(),
  z
    .object({
      kind: z.literal('run_status'),
      in: uniqueTourArray(WorkflowStatusSchema, 1, 11),
      waitReasonKind: TourWaitReasonKindSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('case_status'),
      in: uniqueTourArray(CaseStatusSchema, 1, 8),
    })
    .strict(),
  z
    .object({
      kind: z.literal('proposal_status'),
      in: uniqueTourArray(ActionProposalStatusSchema, 1, 6),
    })
    .strict(),
  z
    .object({
      kind: z.literal('role_filled'),
      role: TourApproverRoleSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('human_input_recorded'),
      source: z.enum(['document_correction', 'case_input']),
      resumeRequired: z.boolean(),
    })
    .strict(),
  z.object({ kind: z.literal('execution_recorded') }).strict(),
]);
export type TourCompletion = z.infer<typeof TourCompletionSchema>;

/** Entry conditions exclude manual completion: they describe observed state. */
export const TourNonManualCompletionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('launch_recorded') }).strict(),
  z.object({ kind: z.literal('customer_case_bound') }).strict(),
  z
    .object({
      kind: z.literal('run_status'),
      in: uniqueTourArray(WorkflowStatusSchema, 1, 11),
      waitReasonKind: TourWaitReasonKindSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('case_status'),
      in: uniqueTourArray(CaseStatusSchema, 1, 8),
    })
    .strict(),
  z
    .object({
      kind: z.literal('proposal_status'),
      in: uniqueTourArray(ActionProposalStatusSchema, 1, 6),
    })
    .strict(),
  z
    .object({
      kind: z.literal('role_filled'),
      role: TourApproverRoleSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('human_input_recorded'),
      source: z.enum(['document_correction', 'case_input']),
      resumeRequired: z.boolean(),
    })
    .strict(),
  z.object({ kind: z.literal('execution_recorded') }).strict(),
]);
export type TourNonManualCompletion = z.infer<
  typeof TourNonManualCompletionSchema
>;

export const TourApplicabilitySchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('role_required_by_revision'),
      role: TourApproverRoleSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('variant_is'),
      customerTemplateIds: uniqueTourArray(CustomerTemplateIdSchema, 1, 8),
    })
    .strict(),
  z.object({ kind: z.literal('link_present') }).strict(),
]);
export type TourApplicability = z.infer<typeof TourApplicabilitySchema>;

export const TOUR_ANCHORS_BY_SCREEN: Record<
  Exclude<TourTargetScreen, 'case'>,
  readonly TourAnchorId[]
> = {
  dashboard: ['dashboard.attention', 'dashboard.runtime'],
  'demo.catalog': ['demo.catalog', 'demo.scenario.launch'],
  'demo.customer': ['demo.customer.template'],
  'approvals.queue': ['approvals.queue'],
  'approvals.proposal': ['approvals.decision'],
  document: ['document.correction', 'document.resume'],
  'cases.list': [],
  'documents.list': [],
};

export const TOUR_ANCHORS_BY_CASE_TAB: Record<CaseTab, readonly TourAnchorId[]> = {
  overview: ['case.tab'],
  alternatives: ['case.tab', 'case.alternatives.table'],
  reconciliation: ['case.tab'],
  evidence: ['case.tab', 'case.evidence.locator'],
  verification: ['case.tab', 'case.verification.summary'],
  memory: ['case.tab'],
  history: ['case.tab', 'case.history.receipt'],
  trace: ['case.tab'],
  actions: ['case.tab', 'case.actions.revision', 'case.input'],
  resolution: ['case.tab', 'case.resolution'],
  communication: ['case.tab', 'case.communication'],
  links: ['case.tab', 'case.links'],
};

export function tourAnchorsForTarget(target: TourTarget): readonly TourAnchorId[] {
  return target.screen === 'case'
    ? TOUR_ANCHORS_BY_CASE_TAB[target.tab]
    : TOUR_ANCHORS_BY_SCREEN[target.screen];
}

export function isTourAnchorAllowedForTarget(
  anchorId: TourAnchorId,
  target: TourTarget,
): boolean {
  return tourAnchorsForTarget(target).includes(anchorId);
}

export const TOUR_ACTION_KINDS = [
  'observe',
  'click',
  'fill',
  'approve',
  'wait',
] as const;
export const TourActionKindSchema = z.enum(TOUR_ACTION_KINDS);
export type TourActionKind = z.infer<typeof TourActionKindSchema>;

export const TourWaitHintSchema = z
  .object({
    text: tourPlainTextSchema(300),
    slowAfterSeconds: z.number().int().min(10).max(600),
    maxWaitSeconds: z.number().int().min(30).max(1800),
    ifStuck: z.array(tourPlainTextSchema(300)).max(3),
  })
  .strict()
  .superRefine((hint, ctx) => {
    if (hint.slowAfterSeconds >= hint.maxWaitSeconds) {
      ctx.addIssue({
        code: 'custom',
        path: ['slowAfterSeconds'],
        message: 'slowAfterSeconds must be strictly less than maxWaitSeconds',
      });
    }
  });
export type TourWaitHint = z.infer<typeof TourWaitHintSchema>;

const APPROVAL_ROLE_SOURCE_VALUES = ['missing_roles'] as const;
export const TourApprovalRoleSourceSchema = z.enum(
  APPROVAL_ROLE_SOURCE_VALUES,
);
export type TourApprovalRoleSource = z.infer<
  typeof TourApprovalRoleSourceSchema
>;

export const DemoTourStepSchema = z
  .object({
    id: DemoTourStepIdSchema,
    title: tourPlainTextSchema(80),
    target: TourTargetSchema,
    requiredRole: RoleSchema,
    actionKind: TourActionKindSchema,
    action: tourPlainTextSchema(300),
    context: tourPlainTextSchema(500),
    purpose: tourPlainTextSchema(400),
    demonstrates: z
      .object({
        text: tourPlainTextSchema(400),
        tags: uniqueTourArray(TourCapabilityTagSchema, 1, 4),
      })
      .strict(),
    lookFor: uniqueTourArray(tourPlainTextSchema(200), 1, 4),
    anchors: uniqueTourArray(TourAnchorIdSchema, 0, 4),
    completion: TourCompletionSchema,
    entryWhen: TourNonManualCompletionSchema.optional(),
    appliesWhen: TourApplicabilitySchema.optional(),
    waitHint: TourWaitHintSchema.optional(),
    approvalRoleSource: TourApprovalRoleSourceSchema.optional(),
  })
  .strict()
  .superRefine((step, ctx) => {
    for (const [index, anchorId] of step.anchors.entries()) {
      if (!isTourAnchorAllowedForTarget(anchorId, step.target)) {
        ctx.addIssue({
          code: 'custom',
          path: ['anchors', index],
          message: `Anchor ${anchorId} is not allowed for ${step.target.screen}`,
        });
      }
    }
    if (step.approvalRoleSource !== undefined) {
      const compatibleTarget = step.target.screen === 'approvals.proposal';
      const compatibleAction = step.actionKind === 'approve';
      const compatibleRole =
        step.requiredRole === 'approver_ops' ||
        step.requiredRole === 'approver_finance';
      const compatibleCompletion =
        step.completion.kind === 'proposal_status' &&
        step.completion.in.length === 1 &&
        step.completion.in[0] === 'approved';
      if (
        !compatibleTarget ||
        !compatibleAction ||
        !compatibleRole ||
        !compatibleCompletion
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['approvalRoleSource'],
          message:
            'approvalRoleSource=missing_roles requires an approve step targeting approvals.proposal with proposal_status approved',
        });
      }
    }
  });
export type DemoTourStep = z.infer<typeof DemoTourStepSchema>;

export const DemoTourBindingSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none') }).strict(),
  z
    .object({
      kind: z.literal('launch'),
      scenarioId: DemoScenarioIdSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('customer_case'),
      customerTemplateIds: uniqueTourArray(CustomerTemplateIdSchema, 1, 8),
    })
    .strict(),
]);
export type DemoTourBinding = z.infer<typeof DemoTourBindingSchema>;

export const DemoTourAccountSchema = z
  .object({
    username: z.string().min(1).max(80),
    role: RoleSchema,
  })
  .strict();
export type DemoTourAccount = z.infer<typeof DemoTourAccountSchema>;

export const DemoTourSchema = z
  .object({
    id: DemoTourIdSchema,
    title: tourPlainTextSchema(200),
    summary: tourPlainTextSchema(400),
    durationLabel: tourPlainTextSchema(60),
    binding: DemoTourBindingSchema,
    accounts: z.array(DemoTourAccountSchema).max(5),
    prerequisites: uniqueTourArray(tourPlainTextSchema(200), 0, 4),
    steps: z.array(DemoTourStepSchema).min(2).max(12),
  })
  .strict()
  .superRefine((tour, ctx) => {
    const stepIds = tour.steps.map((step) => step.id);
    if (new Set(stepIds).size !== stepIds.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['steps'],
        message: 'Tour step identifiers must be unique within a tour',
      });
    }
  });
export type DemoTour = z.infer<typeof DemoTourSchema>;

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
  /** Operation kind used by the reusable execution-admission controls. */
  operationKind: z.enum(['supply', 'reconciliation']),
  /** Per-scenario server hard ceiling, not the catalog evaluation allowance. */
  liveMaximumMicrousd: z.string().regex(/^\d+$/),
  liveEstimateStatus: z.enum(['unknown', 'estimated']),
  liveEstimateLabel: z.string().min(1).max(300),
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
    tours: z.array(DemoTourSchema).min(1).max(8),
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
