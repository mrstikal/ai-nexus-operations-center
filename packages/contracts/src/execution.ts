import { z } from 'zod';
import { EntityIdSchema, IsoUtcTimestampSchema } from './common.js';

/**
 * F83 explicit operation admission. Replay/Live is a persisted per-operation
 * choice with an immutable execution identity; global runtime readiness is
 * never used as the operation mode.
 */
export const OPERATION_KINDS = [
  'supply',
  'reconciliation',
  'customer',
  'document',
  'assistant',
  'briefing',
  'indexing',
] as const;
export const OperationKindSchema = z.enum(OPERATION_KINDS);
export type OperationKind = z.infer<typeof OperationKindSchema>;

export const ExecutionModeSchema = z.enum(['replay', 'live']);
export type ExecutionMode = z.infer<typeof ExecutionModeSchema>;

/**
 * Server-owned hard ceilings per operation. A caller may only lower the
 * maximum; a configuration switch or refreshed catalog can never raise it.
 */
export const OPERATION_HARD_CAP_MICROUSD: Readonly<Record<OperationKind, string>> =
  Object.freeze({
    supply: '200000',
    reconciliation: '150000',
    customer: '150000',
    document: '50000',
    assistant: '50000',
    briefing: '30000',
    indexing: '500000',
  });

export const EXECUTION_PREVIEW_TTL_MS = 30 * 60_000;
export const EXECUTION_ADMISSION_TTL_MS = 12 * 60 * 60_000;

const AMOUNT_PATTERN = /^(?:0|[1-9]\d{0,15})$/;
const HASH_PATTERN = /^[a-f0-9]{64}$/;

export const ExecutionHashSchema = z.string().regex(HASH_PATTERN);
export const ExecutionAmountSchema = z.string().regex(AMOUNT_PATTERN);

export const ExecutionConfigSummarySchema = z
  .object({
    revisionId: EntityIdSchema.nullable(),
    configRevision: z.string().min(1).max(100),
    configHash: ExecutionHashSchema,
    promptHashes: z.array(ExecutionHashSchema).max(10),
    priceIdentity: z.string().min(1).max(200),
    expiresAt: IsoUtcTimestampSchema.nullable(),
  })
  .strict();
export type ExecutionConfigSummary = z.infer<typeof ExecutionConfigSummarySchema>;

export const ExecutionBlockerSchema = z
  .object({
    code: z.string().min(1).max(100),
    message: z.string().min(1).max(500),
  })
  .strict();
export type ExecutionBlocker = z.infer<typeof ExecutionBlockerSchema>;

export const ExecutionReadinessSchema = z
  .object({
    ready: z.boolean(),
    blockers: z.array(ExecutionBlockerSchema).max(20),
  })
  .strict();
export type ExecutionReadiness = z.infer<typeof ExecutionReadinessSchema>;

export const ExecutionPreviewRequestSchema = z
  .object({
    operationKind: OperationKindSchema,
    mode: ExecutionModeSchema,
    maxMicrousd: ExecutionAmountSchema,
    inputHash: ExecutionHashSchema,
    requiresVision: z.boolean().optional(),
    /** Optional stale-preview protection against a changed active revision. */
    expectedConfigRevisionId: EntityIdSchema.nullable().optional(),
    expectedConfigHash: ExecutionHashSchema.nullable().optional(),
  })
  .strict();
export type ExecutionPreviewRequest = z.infer<typeof ExecutionPreviewRequestSchema>;

export const ExecutionPreviewSchema = z
  .object({
    previewId: EntityIdSchema,
    previewHash: ExecutionHashSchema,
    sandboxId: EntityIdSchema,
    operationKind: OperationKindSchema,
    mode: ExecutionModeSchema,
    hardCapMicrousd: ExecutionAmountSchema,
    maxMicrousd: ExecutionAmountSchema,
    inputHash: ExecutionHashSchema,
    config: ExecutionConfigSummarySchema,
    readiness: ExecutionReadinessSchema,
    requiresConsent: z.boolean(),
    provenance: z.string().min(1).max(100),
    createdAt: IsoUtcTimestampSchema,
    expiresAt: IsoUtcTimestampSchema,
  })
  .strict();
export type ExecutionPreview = z.infer<typeof ExecutionPreviewSchema>;

export const ExecutionAdmissionRequestSchema = z
  .object({
    previewId: EntityIdSchema,
    maxMicrousd: ExecutionAmountSchema,
    consent: z.boolean(),
  })
  .strict();
export type ExecutionAdmissionRequest = z.infer<
  typeof ExecutionAdmissionRequestSchema
>;

export const ExecutionAdmissionSchema = z
  .object({
    admissionId: EntityIdSchema,
    sandboxId: EntityIdSchema,
    operationKind: OperationKindSchema,
    mode: ExecutionModeSchema,
    hardCapMicrousd: ExecutionAmountSchema,
    maxMicrousd: ExecutionAmountSchema,
    inputHash: ExecutionHashSchema,
    previewHash: ExecutionHashSchema,
    config: ExecutionConfigSummarySchema,
    provenance: z.string().min(1).max(100),
    actorId: z.string().min(1).max(128),
    admittedAt: IsoUtcTimestampSchema,
    expiresAt: IsoUtcTimestampSchema,
    idempotent: z.boolean(),
  })
  .strict();
export type ExecutionAdmission = z.infer<typeof ExecutionAdmissionSchema>;

/**
 * The immutable execution identity copied onto durable workflow/job owners.
 * `configContent` is the exact non-secret model configuration resolved at
 * admission; workers build their gateway from it and never from the currently
 * active revision.
 */
export const ExecutionContextSchema = z
  .object({
    admissionId: EntityIdSchema,
    sandboxId: EntityIdSchema,
    operationKind: OperationKindSchema,
    mode: ExecutionModeSchema,
    configRevisionId: EntityIdSchema.nullable(),
    configRevision: z.string().min(1).max(100),
    configHash: ExecutionHashSchema,
    configContent: z.record(z.string(), z.unknown()),
    promptHashes: z.array(ExecutionHashSchema).max(10),
    priceIdentity: z.string().min(1).max(200),
    maxMicrousd: ExecutionAmountSchema,
    inputHash: ExecutionHashSchema,
    provenance: z.string().min(1).max(100),
    admittedAt: IsoUtcTimestampSchema,
    expiresAt: IsoUtcTimestampSchema,
  })
  .strict();
export type ExecutionContext = z.infer<typeof ExecutionContextSchema>;

/** Legacy or un-admitted work is explicit replay with visible provenance. */
export const LEGACY_REPLAY_REVISION = 'replay-legacy-v1';

export function legacyReplayExecutionContext(input: {
  readonly sandboxId: string;
  readonly operationKind: OperationKind;
  readonly inputHash: string;
  readonly now: string;
}): ExecutionContext {
  return {
    admissionId: '00000000-0000-4000-8000-000000000000',
    sandboxId: input.sandboxId,
    operationKind: input.operationKind,
    mode: 'replay',
    configRevisionId: null,
    configRevision: LEGACY_REPLAY_REVISION,
    configHash:
      'cf4ecc31ac0082c2c87f821740063514503156d6c451362c2b3480a64fc4b025',
    configContent: {},
    promptHashes: [],
    priceIdentity: 'checked-in-replay-v1',
    maxMicrousd: '0',
    inputHash: input.inputHash,
    provenance: 'legacy-unadmitted-replay',
    admittedAt: input.now,
    expiresAt: input.now,
  };
}

export function operationKindForScenario(
  scenario: 'supply' | 'reconciliation' | 'customer',
): OperationKind {
  return scenario;
}
