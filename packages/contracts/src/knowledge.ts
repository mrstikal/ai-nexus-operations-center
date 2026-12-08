import { z } from 'zod';
import {
  CursorPageSchema,
  EntityIdSchema,
  HashSchema,
  IsoUtcTimestampSchema,
  UuidSchema,
  plainTextSchema,
} from './common.js';

export const KNOWLEDGE_SOURCE_PATH_PATTERN =
  /^fixtures\/(?:knowledge\/[a-z0-9][a-z0-9._-]{0,99}\.md|security\/inject-policy\.md)$/;

export const MEMORY_PROJECTION_SOURCE_PATH_PATTERN =
  /^memory\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const KnowledgeDocumentKindSchema = z.enum([
  'policy',
  'informational',
  'memory',
]);
export type KnowledgeDocumentKind = z.infer<typeof KnowledgeDocumentKindSchema>;

/** Only reviewed repository sources may be ingested; memory is derived. */
export const KnowledgeIngestKindSchema = z.enum(['policy', 'informational']);
export type KnowledgeIngestKind = z.infer<typeof KnowledgeIngestKindSchema>;

export const KnowledgeVersionStateSchema = z.enum([
  'draft',
  'published',
  'superseded',
  'withdrawn',
]);
export type KnowledgeVersionState = z.infer<typeof KnowledgeVersionStateSchema>;

export const KnowledgePolicyIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9-]*$/, 'Expected a lowercase policy identifier');

export const KnowledgeSourcePathSchema = z
  .string()
  .max(120)
  .refine(
    (value) =>
      KNOWLEDGE_SOURCE_PATH_PATTERN.test(value) ||
      MEMORY_PROJECTION_SOURCE_PATH_PATTERN.test(value),
    'Expected a registered knowledge markdown or memory projection path',
  );

function hasControlCharacters(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code <= 8 || code === 11 || code === 12 || (code >= 14 && code <= 31) || code === 127;
  });
}

export const KnowledgeTextSchema = z
  .string()
  .min(1)
  .max(20_000)
  .refine(
    (value) => !hasControlCharacters(value),
    'Expected text without control characters',
  );

export const KnowledgeChunkLocatorSchema = z
  .object({
    sourcePath: KnowledgeSourcePathSchema,
    headingPath: z.array(z.string().min(1).max(200)).max(8),
    startOffset: z.number().int().nonnegative().max(10_000_000),
    endOffset: z.number().int().nonnegative().max(10_000_000),
  })
  .strict()
  .refine(
    (locator) => locator.endOffset > locator.startOffset,
    'endOffset must be greater than startOffset',
  );
export type KnowledgeChunkLocator = z.infer<typeof KnowledgeChunkLocatorSchema>;

export const KnowledgeChunkSchema = z
  .object({
    id: EntityIdSchema,
    documentVersionId: EntityIdSchema,
    policyBundleVersion: z.string().min(1).max(100).nullable(),
    text: KnowledgeTextSchema,
    locator: KnowledgeChunkLocatorSchema,
    score: z.number().finite().nonnegative(),
    evidenceId: EntityIdSchema,
  })
  .strict();
export type KnowledgeChunk = z.infer<typeof KnowledgeChunkSchema>;

export const KnowledgeSearchRequestSchema = z
  .object({
    query: plainTextSchema(500),
    limit: z.number().int().min(1).max(6).optional(),
    policyId: KnowledgePolicyIdSchema.optional(),
    kind: KnowledgeDocumentKindSchema.optional(),
    effectiveAt: IsoUtcTimestampSchema.optional(),
  })
  .strict();
export type KnowledgeSearchRequest = z.infer<typeof KnowledgeSearchRequestSchema>;

export const KnowledgeSearchModeSchema = z.enum(['lexical', 'hybrid']);
export type KnowledgeSearchMode = z.infer<typeof KnowledgeSearchModeSchema>;

export const KnowledgeSearchResponseSchema = z
  .object({
    mode: KnowledgeSearchModeSchema,
    queryId: UuidSchema,
    noEvidence: z.boolean(),
    chunks: z.array(KnowledgeChunkSchema).max(6),
    /** Why an authorized hybrid query returned the lexical fallback, if it did. */
    fallbackReason: z.string().min(1).max(500).nullable().optional(),
  })
  .strict();
export type KnowledgeSearchResponse = z.infer<typeof KnowledgeSearchResponseSchema>;

export const KnowledgeVersionSchema = z
  .object({
    id: EntityIdSchema,
    documentId: EntityIdSchema,
    versionNo: z.number().int().min(1).max(1_000_000),
    state: KnowledgeVersionStateSchema,
    contentSha256: HashSchema,
    policyBundleVersion: z.string().min(1).max(100).nullable(),
    policyContentHash: HashSchema.nullable(),
    effectiveFrom: IsoUtcTimestampSchema,
    effectiveUntil: IsoUtcTimestampSchema.nullable(),
    publishedAt: IsoUtcTimestampSchema.nullable(),
    withdrawnAt: IsoUtcTimestampSchema.nullable(),
    sourcePath: KnowledgeSourcePathSchema,
    charCount: z.number().int().nonnegative().max(10_000_000),
    chunkCount: z.number().int().nonnegative().max(10_000),
    createdAt: IsoUtcTimestampSchema,
  })
  .strict();
export type KnowledgeVersion = z.infer<typeof KnowledgeVersionSchema>;

export const KnowledgeDocumentSchema = z
  .object({
    id: EntityIdSchema,
    sandboxId: EntityIdSchema,
    kind: KnowledgeDocumentKindSchema,
    policyId: KnowledgePolicyIdSchema.nullable(),
    sourcePath: KnowledgeSourcePathSchema,
    createdAt: IsoUtcTimestampSchema,
    latestVersion: KnowledgeVersionSchema.nullable(),
  })
  .strict();
export type KnowledgeDocument = z.infer<typeof KnowledgeDocumentSchema>;

export const KnowledgeIngestRequestSchema = z
  .object({
    kind: KnowledgeIngestKindSchema,
    policyId: KnowledgePolicyIdSchema.optional(),
    path: KnowledgeSourcePathSchema,
    effectiveFrom: IsoUtcTimestampSchema.optional(),
  })
  .strict();
export type KnowledgeIngestRequest = z.infer<typeof KnowledgeIngestRequestSchema>;

export const KnowledgeIngestResponseSchema = z
  .object({
    document: KnowledgeDocumentSchema,
    deduplicated: z.boolean(),
  })
  .strict();
export type KnowledgeIngestResponse = z.infer<typeof KnowledgeIngestResponseSchema>;

export const KnowledgePublicationResponseSchema = z
  .object({
    document: KnowledgeDocumentSchema,
    version: KnowledgeVersionSchema,
    retrievalGeneration: z.number().int().positive().max(2_147_483_647),
    changed: z.boolean(),
    expiredProposalIds: z.array(UuidSchema).max(1000),
  })
  .strict();
export type KnowledgePublicationResponse = z.infer<
  typeof KnowledgePublicationResponseSchema
>;

export const KnowledgeRevokeRequestSchema = z
  .object({
    versionId: UuidSchema.optional(),
    reason: plainTextSchema(500),
  })
  .strict();
export type KnowledgeRevokeRequest = z.infer<typeof KnowledgeRevokeRequestSchema>;

export const KnowledgeDocumentDetailSchema = z
  .object({
    document: KnowledgeDocumentSchema,
    versions: z.array(KnowledgeVersionSchema).max(200),
    // Explicit control targets so a UI selection can never diverge from the
    // server's highest-numbered published/draft version when the bounded
    // history window excludes them.
    currentPublishedVersion: KnowledgeVersionSchema.nullable(),
    currentDraftVersion: KnowledgeVersionSchema.nullable(),
  })
  .strict();
export type KnowledgeDocumentDetail = z.infer<
  typeof KnowledgeDocumentDetailSchema
>;

export const KnowledgeIndexIdentitySchema = z
  .object({
    space: z.string().min(1).max(100),
    model: z.string().min(1).max(200),
    dimensions: z.literal(1536),
  })
  .strict();
export type KnowledgeIndexIdentity = z.infer<typeof KnowledgeIndexIdentitySchema>;

export const KnowledgeIndexGenerationSchema = z
  .object({
    generation: z.number().int().positive().max(2_147_483_647),
    identity: KnowledgeIndexIdentitySchema,
    embeddedChunks: z.number().int().nonnegative().max(10_000_000),
    publishedChunks: z.number().int().nonnegative().max(10_000_000),
  })
  .strict();
export type KnowledgeIndexGeneration = z.infer<
  typeof KnowledgeIndexGenerationSchema
>;

export const KnowledgeIndexStatusSchema = z
  .object({
    searchMode: KnowledgeSearchModeSchema,
    lexicalFallback: z.boolean(),
    retrievalGeneration: z.number().int().positive().max(2_147_483_647).nullable(),
    active: KnowledgeIndexGenerationSchema.nullable(),
    building: KnowledgeIndexGenerationSchema.nullable(),
  })
  .strict();
export type KnowledgeIndexStatus = z.infer<typeof KnowledgeIndexStatusSchema>;

export const KnowledgeListResponseSchema = CursorPageSchema(KnowledgeDocumentSchema);
export type KnowledgeListResponse = z.infer<typeof KnowledgeListResponseSchema>;

/**
 * F86 durable admitted indexing and worker-backed hybrid queries. A batch or a
 * query job is written from an explicit indexing admission and carries the
 * immutable pinned execution context; publication, activation or flag changes
 * alone never create one and never spend inference money.
 */
export const KNOWLEDGE_OPERATION_JOB_STATES = [
  'queued',
  'running',
  'succeeded',
  'failed',
  'cancelled',
] as const;
export const KnowledgeOperationJobStateSchema = z.enum(
  KNOWLEDGE_OPERATION_JOB_STATES,
);
export type KnowledgeOperationJobState = z.infer<
  typeof KnowledgeOperationJobStateSchema
>;

export const KNOWLEDGE_INDEX_BATCH_AMOUNT_PATTERN = /^(?:0|[1-9]\d{0,15})$/;
export const KnowledgeIndexBatchAmountSchema = z
  .string()
  .regex(KNOWLEDGE_INDEX_BATCH_AMOUNT_PATTERN);

export const KnowledgeIndexBatchRequestSchema = z
  .object({
    admissionId: UuidSchema,
    /** A full rebuild starts a new generation; a top-up fills the active one. */
    rebuild: z.boolean().optional(),
    /** Optional bounded selection of published documents for this batch. */
    documentIds: z.array(UuidSchema).max(100).optional(),
  })
  .strict();
export type KnowledgeIndexBatchRequest = z.infer<
  typeof KnowledgeIndexBatchRequestSchema
>;

export const KnowledgeIndexBatchSchema = z
  .object({
    id: UuidSchema,
    sandboxId: UuidSchema,
    admissionId: UuidSchema,
    mode: z.enum(['replay', 'live']),
    state: KnowledgeOperationJobStateSchema,
    rebuild: z.boolean(),
    maxMicrousd: KnowledgeIndexBatchAmountSchema,
    identity: KnowledgeIndexIdentitySchema,
    documentIds: z.array(UuidSchema).max(100),
    embeddedChunks: z.number().int().nonnegative().max(10_000_000),
    activated: z.boolean(),
    attemptCount: z.number().int().nonnegative().max(3),
    maxAttempts: z.number().int().min(1).max(3),
    errorClass: z.string().min(1).max(100).nullable(),
    createdAt: IsoUtcTimestampSchema,
    updatedAt: IsoUtcTimestampSchema,
    finishedAt: IsoUtcTimestampSchema.nullable(),
  })
  .strict();
export type KnowledgeIndexBatch = z.infer<typeof KnowledgeIndexBatchSchema>;

export const KnowledgeIndexBatchResponseSchema = z
  .object({ batch: KnowledgeIndexBatchSchema })
  .strict();
export type KnowledgeIndexBatchResponse = z.infer<
  typeof KnowledgeIndexBatchResponseSchema
>;

export const KnowledgeIndexBatchLatestResponseSchema = z
  .object({ batch: KnowledgeIndexBatchSchema.nullable() })
  .strict();
export type KnowledgeIndexBatchLatestResponse = z.infer<
  typeof KnowledgeIndexBatchLatestResponseSchema
>;

export const KnowledgeQueryJobRequestSchema = z
  .object({
    admissionId: UuidSchema,
    query: plainTextSchema(500),
    limit: z.number().int().min(1).max(6).optional(),
    policyId: KnowledgePolicyIdSchema.optional(),
    kind: KnowledgeDocumentKindSchema.optional(),
    effectiveAt: IsoUtcTimestampSchema.optional(),
  })
  .strict();
export type KnowledgeQueryJobRequest = z.infer<
  typeof KnowledgeQueryJobRequestSchema
>;

/** The browser and the server compute the same authorized index request. */
export function knowledgeIndexAdmissionParts(input: {
  readonly rebuild: boolean;
  readonly documentIds?: readonly string[] | undefined;
}): string[] {
  return [
    'knowledge-index-batch',
    input.rebuild ? 'rebuild' : 'top-up',
    [...(input.documentIds ?? [])].sort().join(','),
  ];
}

/** The browser and the server compute the same authorized query request. */
export function knowledgeQueryAdmissionParts(input: {
  readonly query: string;
  readonly limit?: number | undefined;
  readonly policyId?: string | undefined;
  readonly kind?: string | undefined;
  readonly effectiveAt?: string | undefined;
}): string[] {
  return [
    'knowledge-hybrid-query',
    input.query.trim(),
    String(input.limit ?? 6),
    input.policyId ?? '',
    input.kind ?? '',
    input.effectiveAt ?? '',
  ];
}

export const KnowledgeQueryJobSchema = z
  .object({
    id: UuidSchema,
    sandboxId: UuidSchema,
    admissionId: UuidSchema,
    mode: z.enum(['replay', 'live']),
    state: KnowledgeOperationJobStateSchema,
    limit: z.number().int().min(1).max(6),
    result: KnowledgeSearchResponseSchema.nullable(),
    errorClass: z.string().min(1).max(100).nullable(),
    attemptCount: z.number().int().nonnegative().max(3),
    maxAttempts: z.number().int().min(1).max(3),
    createdAt: IsoUtcTimestampSchema,
    updatedAt: IsoUtcTimestampSchema,
    finishedAt: IsoUtcTimestampSchema.nullable(),
  })
  .strict();
export type KnowledgeQueryJob = z.infer<typeof KnowledgeQueryJobSchema>;

export const KnowledgeQueryJobResponseSchema = z
  .object({ job: KnowledgeQueryJobSchema })
  .strict();
export type KnowledgeQueryJobResponse = z.infer<
  typeof KnowledgeQueryJobResponseSchema
>;

/**
 * Durable knowledge job conflicts are raised from the database boundary, so
 * the error lives next to the wire contracts rather than in an application
 * module the repository layer may not import as a value.
 */
export class KnowledgeIndexJobConflictError extends Error {
  constructor(
    readonly code:
      | 'DUPLICATE_BATCH'
      | 'IDEMPOTENCY_MISMATCH'
      | 'ADMISSION_ALREADY_USED',
    message: string,
  ) {
    super(message);
    this.name = 'KnowledgeIndexJobConflictError';
  }
}
