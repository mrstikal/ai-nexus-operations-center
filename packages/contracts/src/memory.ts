import { z } from 'zod';
import {
  EntityIdSchema,
  HashSchema,
  IsoUtcTimestampSchema,
  UuidSchema,
  plainTextSchema,
} from './common.js';

export const MEMORY_SOURCE_PATH_PATTERN =
  /^memory\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const MemoryEntryStateSchema = z.enum([
  'candidate',
  'approved',
  'expired',
  'revoked',
]);
export type MemoryEntryState = z.infer<typeof MemoryEntryStateSchema>;

export const MemoryOutcomeSchema = z.enum([
  'resolved',
  'escalated',
  'cancelled',
]);
export type MemoryOutcome = z.infer<typeof MemoryOutcomeSchema>;

export const MemoryRatingSchema = z.enum(['helpful', 'not_helpful']);
export type MemoryRating = z.infer<typeof MemoryRatingSchema>;

function hasControlCharacters(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    return (
      code <= 8 ||
      code === 11 ||
      code === 12 ||
      (code >= 14 && code <= 31) ||
      code === 127
    );
  });
}

export const MemoryTextSchema = z
  .string()
  .min(1)
  .max(4000)
  .refine(
    (value) => !hasControlCharacters(value),
    'Expected memory text without control characters',
  );

export const MemoryApplicabilitySchema = z
  .object({
    productIds: z.array(UuidSchema).max(20),
    supplierIds: z.array(UuidSchema).max(20),
  })
  .strict();
export type MemoryApplicability = z.infer<typeof MemoryApplicabilitySchema>;

export const MemoryRevisionSchema = z
  .object({
    id: EntityIdSchema,
    revisionNumber: z.number().int().min(1).max(1_000_000),
    summary: MemoryTextSchema,
    applicability: MemoryApplicabilitySchema,
    outcome: MemoryOutcomeSchema,
    sourceCaseVersion: z.number().int().nonnegative().max(2_147_483_647),
    sourceHash: HashSchema,
    authoredByKind: z.enum(['human', 'system']),
    authoredById: z.string().min(1).max(128),
    createdAt: IsoUtcTimestampSchema,
  })
  .strict();
export type MemoryRevision = z.infer<typeof MemoryRevisionSchema>;

export const MemoryProvenanceSchema = z
  .object({
    caseId: EntityIdSchema,
    caseVersion: z.number().int().nonnegative().max(2_147_483_647),
    evidenceIds: z.array(UuidSchema).max(50),
  })
  .strict();
export type MemoryProvenance = z.infer<typeof MemoryProvenanceSchema>;

export const MemoryEntrySchema = z
  .object({
    id: EntityIdSchema,
    sandboxId: EntityIdSchema,
    caseId: EntityIdSchema,
    state: MemoryEntryStateSchema,
    version: z.number().int().positive().max(2_147_483_647),
    currentRevision: MemoryRevisionSchema.nullable(),
    provenance: MemoryProvenanceSchema,
    reviewDueAt: IsoUtcTimestampSchema.nullable(),
    approvedAt: IsoUtcTimestampSchema.nullable(),
    approvedById: z.string().min(1).max(128).nullable(),
    requestedById: z.string().min(1).max(128).nullable(),
    revokedAt: IsoUtcTimestampSchema.nullable(),
    revokedReason: z.string().min(1).max(500).nullable(),
    createdAt: IsoUtcTimestampSchema,
    updatedAt: IsoUtcTimestampSchema,
  })
  .strict();
export type MemoryEntry = z.infer<typeof MemoryEntrySchema>;

export const MemoryEntryListResponseSchema = z
  .object({ items: z.array(MemoryEntrySchema).max(50) })
  .strict();
export type MemoryEntryListResponse = z.infer<
  typeof MemoryEntryListResponseSchema
>;

export const MemoryCandidateResponseSchema = z
  .object({
    entry: MemoryEntrySchema,
    created: z.boolean(),
  })
  .strict();
export type MemoryCandidateResponse = z.infer<
  typeof MemoryCandidateResponseSchema
>;

export const MemoryReviewRequestSchema = z
  .object({
    summary: MemoryTextSchema,
    applicability: MemoryApplicabilitySchema,
  })
  .strict();
export type MemoryReviewRequest = z.infer<typeof MemoryReviewRequestSchema>;

export const MemoryApproveRequestSchema = z
  .object({
    reviewDueDays: z.number().int().min(1).max(180).optional(),
    applicability: MemoryApplicabilitySchema.optional(),
  })
  .strict();
export type MemoryApproveRequest = z.infer<typeof MemoryApproveRequestSchema>;

export const MemoryRevokeRequestSchema = z
  .object({ reason: plainTextSchema(500) })
  .strict();
export type MemoryRevokeRequest = z.infer<typeof MemoryRevokeRequestSchema>;

export const MemoryReopenRequestSchema = z
  .object({ reason: plainTextSchema(500) })
  .strict();
export type MemoryReopenRequest = z.infer<typeof MemoryReopenRequestSchema>;

export const MemoryFeedbackRequestSchema = z
  .object({
    rating: MemoryRatingSchema,
    comment: plainTextSchema(500).optional(),
  })
  .strict();
export type MemoryFeedbackRequest = z.infer<typeof MemoryFeedbackRequestSchema>;

export const MemoryFeedbackResponseSchema = z
  .object({
    id: EntityIdSchema,
    entryId: EntityIdSchema,
    revisionId: EntityIdSchema,
    rating: MemoryRatingSchema,
    createdAt: IsoUtcTimestampSchema,
  })
  .strict();
export type MemoryFeedbackResponse = z.infer<
  typeof MemoryFeedbackResponseSchema
>;

export const MemorySearchRequestSchema = z
  .object({
    query: plainTextSchema(500),
    limit: z.number().int().min(1).max(5).optional(),
  })
  .strict();
export type MemorySearchRequest = z.infer<typeof MemorySearchRequestSchema>;

export const MemorySearchItemSchema = z
  .object({
    entryId: EntityIdSchema,
    revisionId: EntityIdSchema,
    summary: MemoryTextSchema,
    applicability: MemoryApplicabilitySchema,
    outcome: MemoryOutcomeSchema,
    approvedAt: IsoUtcTimestampSchema,
    reviewDueAt: IsoUtcTimestampSchema,
    sourceCaseId: EntityIdSchema,
    sourceCaseVersion: z.number().int().nonnegative().max(2_147_483_647),
    evidenceIds: z.array(UuidSchema).max(50),
    authority: z.literal('historical_experience'),
  })
  .strict();
export type MemorySearchItem = z.infer<typeof MemorySearchItemSchema>;

export const MemorySearchResponseSchema = z
  .object({
    queryId: UuidSchema,
    noEvidence: z.boolean(),
    items: z.array(MemorySearchItemSchema).max(5),
  })
  .strict();
export type MemorySearchResponse = z.infer<typeof MemorySearchResponseSchema>;

export const MemoryFeedbackListResponseSchema = z
  .object({
    items: z.array(
      z
        .object({
          id: EntityIdSchema,
          entryId: EntityIdSchema,
          revisionId: EntityIdSchema,
          actorId: z.string().min(1).max(128),
          rating: MemoryRatingSchema,
          comment: z.string().min(1).max(500).nullable(),
          createdAt: IsoUtcTimestampSchema,
        })
        .strict(),
    ),
  })
  .strict();
export type MemoryFeedbackListResponse = z.infer<
  typeof MemoryFeedbackListResponseSchema
>;
