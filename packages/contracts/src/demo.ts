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

export const DemoScenarioSchema = z
  .object({
    id: DemoScenarioIdSchema,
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
}).strict();
export type DemoCatalogScenario = z.infer<typeof DemoCatalogScenarioSchema>;

export const DemoCatalogResponseSchema = z
  .object({
    mode: z.literal('replay'),
    businessDate: IsoUtcTimestampSchema,
    sandbox: SandboxSummarySchema.nullable(),
    scenarios: z.array(DemoCatalogScenarioSchema).max(50),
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
