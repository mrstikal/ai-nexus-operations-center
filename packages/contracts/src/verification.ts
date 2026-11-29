import { z } from 'zod';
import { plainTextSchema, UuidSchema } from './common.js';
import { ReviewerFindingSchema } from './models.js';
import { SupplyHumanInputFieldNameSchema } from './supply.js';

/**
 * Closed contracts for the F28 independent-review gate and human
 * disagreement. A review outcome never approves or executes an action; it only
 * blocks a consequential draft or records why a human may continue.
 */
export const VERIFICATION_REVIEW_REASONS = [
  'live_consequential',
  'contradictory_evidence',
  'uncertain_interpretation',
] as const;
export const VerificationReviewReasonSchema = z.enum(
  VERIFICATION_REVIEW_REASONS,
);
export type VerificationReviewReason = z.infer<
  typeof VerificationReviewReasonSchema
>;

export const VERIFICATION_REVIEW_STATUSES = [
  'not_required',
  'supported',
  'disputed',
  'insufficient',
  'unavailable',
  'acknowledged',
] as const;
export const VerificationReviewStatusSchema = z.enum(
  VERIFICATION_REVIEW_STATUSES,
);
export type VerificationReviewStatus = z.infer<
  typeof VerificationReviewStatusSchema
>;

export const VerificationDisputeKindSchema = z.enum([
  'interpretive',
  'safety',
  'insufficient_evidence',
]);
export type VerificationDisputeKind = z.infer<
  typeof VerificationDisputeKindSchema
>;

export const VerificationDeterministicStatusSchema = z.enum([
  'passed',
  'not_evaluated',
]);
export type VerificationDeterministicStatus = z.infer<
  typeof VerificationDeterministicStatusSchema
>;

export const VERIFICATION_RESOLUTIONS = [
  'acknowledge',
  'correct_input',
  'reanalyse',
] as const;
export const VerificationResolutionSchema = z.enum(VERIFICATION_RESOLUTIONS);
export type VerificationResolution = z.infer<
  typeof VerificationResolutionSchema
>;

export const VerificationReviewerSchema = z
  .object({
    provider: z.string().min(1).max(100),
    model: z.string().min(1).max(200),
    costBasis: z.enum(['estimated', 'reported', 'replay']),
    costMicrousd: z.string().regex(/^(?:0|[1-9]\d*)$/).max(16),
  })
  .strict();
export type VerificationReviewer = z.infer<typeof VerificationReviewerSchema>;

/** Immutable evidence artifact written by the supply review step. */
export const VerificationReviewArtifactSchema = z
  .object({
    artifact: z.literal('verification_review'),
    runId: UuidSchema.optional(),
    recommendationEvidenceId: UuidSchema,
    calculationEvidenceId: UuidSchema,
    mode: z.enum(['replay', 'live']),
    status: VerificationReviewStatusSchema,
    verdict: z.enum(['supported', 'disputed', 'insufficient']).nullable(),
    reasons: z.array(VerificationReviewReasonSchema).max(3),
    findings: z.array(ReviewerFindingSchema).max(50),
    evidenceIds: z.array(UuidSchema).max(100),
    blockedReason: z.string().min(1).max(500).nullable(),
    reviewer: VerificationReviewerSchema.nullable(),
  })
  .strict();
export type VerificationReviewArtifact = z.infer<
  typeof VerificationReviewArtifactSchema
>;

/** Immutable human disagreement artifact. */
export const VerificationDisagreementArtifactSchema = z
  .object({
    artifact: z.literal('verification_disagreement'),
    runId: UuidSchema.optional(),
    reviewEvidenceId: UuidSchema,
    recommendationEvidenceId: UuidSchema,
    resolution: VerificationResolutionSchema,
    disputeKind: VerificationDisputeKindSchema,
    reason: plainTextSchema(1000),
    idempotencyKey: UuidSchema,
  })
  .strict();
export type VerificationDisagreementArtifact = z.infer<
  typeof VerificationDisagreementArtifactSchema
>;

export const VerificationViewSchema = z
  .object({
    caseId: UuidSchema,
    runId: UuidSchema,
    status: VerificationReviewStatusSchema,
    verdict: z.enum(['supported', 'disputed', 'insufficient']).nullable(),
    reasons: z.array(VerificationReviewReasonSchema).max(3),
    findings: z.array(ReviewerFindingSchema).max(50),
    evidenceIds: z.array(UuidSchema).max(100),
    blockedReason: z.string().min(1).max(500).nullable(),
    disputeKind: VerificationDisputeKindSchema.nullable(),
    deterministicVerification: VerificationDeterministicStatusSchema,
    allowedResolutions: z.array(VerificationResolutionSchema).max(3),
    reviewer: VerificationReviewerSchema.nullable(),
    createdAt: z.string().datetime({ offset: true }).nullable(),
  })
  .strict();
export type VerificationView = z.infer<typeof VerificationViewSchema>;

export const VerificationDisagreementRequestSchema = z
  .object({
    reason: plainTextSchema(1000),
    resolution: VerificationResolutionSchema,
    fields: z
      .array(
        z
          .object({
            field: SupplyHumanInputFieldNameSchema,
            value: z.string().min(1).max(5000),
          })
          .strict(),
      )
      .max(5)
      .default([]),
  })
  .strict();
export type VerificationDisagreementRequest = z.infer<
  typeof VerificationDisagreementRequestSchema
>;

export const VerificationDisagreementResponseSchema = z
  .object({
    caseId: UuidSchema,
    runId: UuidSchema,
    accepted: z.boolean(),
    action: VerificationResolutionSchema,
    disputeKind: VerificationDisputeKindSchema,
    invalidateAnalysis: z.boolean(),
    reanalyse: z.boolean(),
    status: z.string().min(1).max(50),
    deduplicated: z.boolean(),
  })
  .strict();
export type VerificationDisagreementResponse = z.infer<
  typeof VerificationDisagreementResponseSchema
>;
