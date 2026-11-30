import { z } from 'zod';
import { IsoUtcTimestampSchema, UuidSchema } from './common.js';

export const RETENTION_SUBJECT_TYPES = ['blob', 'document', 'sandbox', 'case'] as const;
export const RetentionSubjectTypeSchema = z.enum(RETENTION_SUBJECT_TYPES);
export type RetentionSubjectType = z.infer<typeof RetentionSubjectTypeSchema>;

export const RetentionHoldSchema = z
  .object({
    id: UuidSchema,
    subjectType: RetentionSubjectTypeSchema,
    subjectId: UuidSchema,
    reason: z.string().min(1).max(500),
    createdBy: z.string().min(1).max(128),
    createdAt: IsoUtcTimestampSchema,
    releasedAt: IsoUtcTimestampSchema.nullable(),
  })
  .strict();
export type RetentionHold = z.infer<typeof RetentionHoldSchema>;

export const RetentionHoldCreateSchema = z
  .object({
    subjectType: RetentionSubjectTypeSchema,
    subjectId: UuidSchema,
    reason: z.string().min(1).max(500),
  })
  .strict();
export type RetentionHoldCreate = z.infer<typeof RetentionHoldCreateSchema>;

export const RETENTION_RUN_MODES = ['dry_run', 'execute'] as const;
export const RetentionRunModeSchema = z.enum(RETENTION_RUN_MODES);
export type RetentionRunMode = z.infer<typeof RetentionRunModeSchema>;

export const RETENTION_RUN_STATES = [
  'pending',
  'running',
  'completed',
  'failed',
] as const;
export const RetentionRunStateSchema = z.enum(RETENTION_RUN_STATES);
export type RetentionRunState = z.infer<typeof RetentionRunStateSchema>;

export const RetentionReceiptSchema = z.record(
  z.string(),
  z.union([z.string(), z.number().finite(), z.boolean(), z.null()]),
);

export const RetentionRunSchema = z
  .object({
    id: UuidSchema,
    mode: RetentionRunModeSchema,
    state: RetentionRunStateSchema,
    batchSize: z.number().int().min(1).max(100),
    candidates: z.number().int().nonnegative(),
    tombstoned: z.number().int().nonnegative(),
    blobsDeleted: z.number().int().nonnegative(),
    diagnosticsDeleted: z.number().int().nonnegative(),
    failureDetail: z.string().min(1).max(500).nullable(),
    receipt: RetentionReceiptSchema,
    createdAt: IsoUtcTimestampSchema,
    completedAt: IsoUtcTimestampSchema.nullable(),
  })
  .strict();
export type RetentionRun = z.infer<typeof RetentionRunSchema>;

export const RetentionRunRequestSchema = z
  .object({
    mode: RetentionRunModeSchema,
    batchSize: z.number().int().min(1).max(100).optional(),
  })
  .strict();
export type RetentionRunRequest = z.infer<typeof RetentionRunRequestSchema>;

export const StorageStatusSchema = z
  .object({
    admissionCapBytes: z.number().int().positive(),
    usedBytes: z.number().int().nonnegative(),
    availableBlobCount: z.number().int().nonnegative(),
    availableBlobBytes: z.number().int().nonnegative(),
    tombstoneCount: z.number().int().nonnegative(),
    pendingTombstones: z.number().int().nonnegative(),
    eligibleBlobCount: z.number().int().nonnegative(),
    expiredDiagnosticCount: z.number().int().nonnegative(),
    rawBlobRetentionDays: z.number().int().positive(),
    diagnosticRetentionDays: z.number().int().positive(),
    holds: z.array(RetentionHoldSchema).max(100),
    latestRuns: z.array(RetentionRunSchema).max(10),
  })
  .strict();
export type StorageStatus = z.infer<typeof StorageStatusSchema>;

export const StorageStatusResponseSchema = z
  .object({ status: StorageStatusSchema })
  .strict();
export type StorageStatusResponse = z.infer<typeof StorageStatusResponseSchema>;

export const RetentionRunResponseSchema = z
  .object({ run: RetentionRunSchema })
  .strict();
export type RetentionRunResponse = z.infer<typeof RetentionRunResponseSchema>;

export const RetentionHoldResponseSchema = z
  .object({ hold: RetentionHoldSchema })
  .strict();
export type RetentionHoldResponse = z.infer<typeof RetentionHoldResponseSchema>;

export const RetentionHoldListResponseSchema = z
  .object({ holds: z.array(RetentionHoldSchema).max(100) })
  .strict();
export type RetentionHoldListResponse = z.infer<
  typeof RetentionHoldListResponseSchema
>;

export class RetentionValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetentionValidationError';
  }
}

export class RetentionHoldNotFoundError extends Error {
  constructor(message = 'The retention hold does not exist') {
    super(message);
    this.name = 'RetentionHoldNotFoundError';
  }
}

export class RetentionRunNotFoundError extends Error {
  constructor(message = 'The retention run does not exist') {
    super(message);
    this.name = 'RetentionRunNotFoundError';
  }
}
