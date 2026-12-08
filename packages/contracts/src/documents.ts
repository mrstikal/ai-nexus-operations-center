import { z } from 'zod';
import {
  EntityIdSchema,
  HashSchema,
  IsoUtcTimestampSchema,
  UuidSchema,
} from './common.js';
import { BoundingBoxSchema, FieldSourceSchema } from './evidence.js';
import { MAX_VISION_CROP_BASE64_CHARS } from './models.js';

export const MAX_DOCUMENT_BYTES = 15 * 1024 * 1024;
export const MAX_DOCUMENT_FILENAME_LENGTH = 200;
export const MAX_EXTRACTED_PAGES = 20;
export const MAX_PAGE_TEXT_CHARS = 200_000;
export const MAX_EXTRACTED_WORDS_PER_PAGE = 5_000;
export const MAX_EXTRACTED_WORD_CHARS = 200;
export const MAX_EMAIL_ATTACHMENTS = 10;
export const MAX_ATTACHMENT_BASE64_CHARS =
  Math.ceil((MAX_DOCUMENT_BYTES * 4) / 3) + 16;
export const DOCUMENT_PARSER_VERSION = 'f26-ocr-v1';
export const DOCUMENT_TEXT_DENSITY_MIN_CHARS = 40;

export const DOCUMENT_STATUSES = [
  'uploaded',
  'validating',
  'extracting',
  'needs_review',
  'ready',
  'rejected',
  'failed',
] as const;
export const DocumentStatusSchema = z.enum(DOCUMENT_STATUSES);
export type DocumentStatus = z.infer<typeof DocumentStatusSchema>;

export const DOCUMENT_MEDIA_TYPES = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'message/rfc822',
  'text/plain',
] as const;
export const DocumentMediaTypeSchema = z.enum(DOCUMENT_MEDIA_TYPES);
export type DocumentMediaType = z.infer<typeof DocumentMediaTypeSchema>;

export const DocumentVersionSchema = z
  .object({
    id: EntityIdSchema,
    documentId: EntityIdSchema,
    sandboxId: EntityIdSchema,
    caseId: EntityIdSchema.nullable(),
    blobHash: HashSchema,
    mediaType: DocumentMediaTypeSchema,
    originalFilename: z
      .string()
      .min(1)
      .max(MAX_DOCUMENT_FILENAME_LENGTH),
    sizeBytes: z.number().int().positive().max(MAX_DOCUMENT_BYTES),
    pageCount: z.number().int().positive().max(1000).nullable(),
    sourceEventId: UuidSchema.nullable(),
    status: DocumentStatusSchema,
    parserVersion: z.string().min(1).max(100).nullable(),
    createdAt: IsoUtcTimestampSchema,
  })
  .strict();
export type DocumentVersion = z.infer<typeof DocumentVersionSchema>;

export const DocumentUploadResponseSchema = z
  .object({
    document: DocumentVersionSchema,
    jobId: UuidSchema,
    duplicateOf: UuidSchema.nullable(),
  })
  .strict();
export type DocumentUploadResponse = z.infer<typeof DocumentUploadResponseSchema>;

export const DocumentListResponseSchema = z
  .object({
    items: z.array(DocumentVersionSchema).max(100),
    nextCursor: z.string().min(1).max(512).nullable(),
  })
  .strict();
export type DocumentListResponse = z.infer<typeof DocumentListResponseSchema>;

export const DocumentDownloadTicketSchema = z
  .object({
    document: DocumentVersionSchema,
    blobKey: z.string().min(1).max(200),
  })
  .strict();
export type DocumentDownloadTicket = z.infer<typeof DocumentDownloadTicketSchema>;

export const DOCUMENT_EXTRACTION_FORMATS = [
  'digital_pdf',
  'email',
  'text',
  'image',
] as const;
export const DocumentExtractionFormatSchema = z.enum(DOCUMENT_EXTRACTION_FORMATS);
export type DocumentExtractionFormat = z.infer<
  typeof DocumentExtractionFormatSchema
>;

export const DOCUMENT_EXTRACTION_STATUSES = [
  'ready',
  'needs_review',
  'rejected',
] as const;
export const DocumentExtractionStatusSchema = z.enum(
  DOCUMENT_EXTRACTION_STATUSES,
);
export type DocumentExtractionStatus = z.infer<
  typeof DocumentExtractionStatusSchema
>;

export const EXTRACTION_REASON_CODES = [
  'OCR_REQUIRED',
  'LOW_OCR_CONFIDENCE',
  'OCR_FAILED',
  'OCR_TIMEOUT',
  'VISION_PRICING_UNKNOWN',
  'VISION_UNAVAILABLE',
  'ENCRYPTED',
  'MALFORMED',
  'PAGE_LIMIT',
  'PIXEL_LIMIT',
  'TEXT_LIMIT',
  'ATTACHMENT_LIMIT',
  'UNSUPPORTED_ATTACHMENT',
  'NO_TEXT',
  'UNSUPPORTED_MEDIA',
] as const;
export const ExtractionReasonCodeSchema = z.enum(EXTRACTION_REASON_CODES);
export type ExtractionReasonCode = z.infer<typeof ExtractionReasonCodeSchema>;

export const ExtractedWordSchema = z
  .object({
    text: z.string().min(1).max(MAX_EXTRACTED_WORD_CHARS),
    start: z.number().int().nonnegative().max(MAX_PAGE_TEXT_CHARS),
    end: z.number().int().positive().max(MAX_PAGE_TEXT_CHARS),
    confidence: z.number().min(0).max(100),
    bbox: BoundingBoxSchema,
  })
  .strict()
  .refine((word) => word.end > word.start, 'word end must be greater than start');
export type ExtractedWord = z.infer<typeof ExtractedWordSchema>;

export const ExtractedPageSchema = z
  .object({
    page: z.number().int().min(1).max(MAX_EXTRACTED_PAGES),
    text: z.string().max(MAX_PAGE_TEXT_CHARS),
    charCount: z.number().int().nonnegative().max(MAX_PAGE_TEXT_CHARS),
    words: z.array(ExtractedWordSchema).max(MAX_EXTRACTED_WORDS_PER_PAGE).optional(),
  })
  .strict()
  .superRefine((page, context) => {
    if (!page.words) {
      return;
    }
    const characters = Array.from(page.text);
    let previousEnd = 0;
    for (const word of page.words) {
      if (
        word.end > page.charCount ||
        characters.slice(word.start, word.end).join('') !== word.text
      ) {
        context.addIssue({
          code: 'custom',
          message: 'A word box must point at its exact page-text span',
          path: ['words'],
        });
        return;
      }
      if (word.start < previousEnd) {
        context.addIssue({
          code: 'custom',
          message: 'Word boxes must be ordered and must not overlap',
          path: ['words'],
        });
        return;
      }
      previousEnd = word.end;
    }
  });
export type ExtractedPage = z.infer<typeof ExtractedPageSchema>;

export const ExtractedAttachmentSchema = z
  .object({
    filename: z.string().min(1).max(MAX_DOCUMENT_FILENAME_LENGTH),
    mediaType: DocumentMediaTypeSchema,
    sizeBytes: z.number().int().positive().max(MAX_DOCUMENT_BYTES),
    sha256: HashSchema,
    contentBase64: z.string().min(1).max(MAX_ATTACHMENT_BASE64_CHARS),
  })
  .strict();
export type ExtractedAttachment = z.infer<typeof ExtractedAttachmentSchema>;

export const DocumentExtractionResultSchema = z
  .object({
    jobToken: UuidSchema,
    parserVersion: z.string().min(1).max(100),
    format: DocumentExtractionFormatSchema,
    status: DocumentExtractionStatusSchema,
    reasonCode: ExtractionReasonCodeSchema.nullable(),
    pageCount: z.number().int().min(1).max(MAX_EXTRACTED_PAGES),
    pages: z.array(ExtractedPageSchema).max(MAX_EXTRACTED_PAGES),
    attachments: z.array(ExtractedAttachmentSchema).max(MAX_EMAIL_ATTACHMENTS),
  })
  .strict()
  .superRefine((result, context) => {
    if (result.pages.length !== result.pageCount) {
      context.addIssue({
        code: 'custom',
        message: 'Page count does not match the extracted pages',
        path: ['pages'],
      });
    }
    const pageNumbers = new Set<number>();
    for (const page of result.pages) {
      if (pageNumbers.has(page.page) || page.page > result.pageCount) {
        context.addIssue({
          code: 'custom',
          message: 'Extracted page numbers must be unique and contiguous',
          path: ['pages'],
        });
      }
      pageNumbers.add(page.page);
      if (page.charCount !== [...page.text].length) {
        context.addIssue({
          code: 'custom',
          message: 'Page charCount does not match the stored text',
          path: ['pages'],
        });
      }
    }
    for (let page = 1; page <= result.pageCount; page += 1) {
      if (!pageNumbers.has(page)) {
        context.addIssue({
          code: 'custom',
          message: 'Extracted pages must cover every page number',
          path: ['pages'],
        });
        break;
      }
    }
    if (result.status === 'ready' && result.reasonCode !== null) {
      context.addIssue({
        code: 'custom',
        message: 'A ready extraction cannot carry a review reason',
        path: ['reasonCode'],
      });
    }
    if (result.status === 'rejected') {
      if (result.reasonCode === null) {
        context.addIssue({
          code: 'custom',
          message: 'A rejected extraction requires a reason',
          path: ['reasonCode'],
        });
      }
      if (result.attachments.length > 0) {
        context.addIssue({
          code: 'custom',
          message: 'A rejected extraction cannot store attachments',
          path: ['attachments'],
        });
      }
    }
  });
export type DocumentExtractionResult = z.infer<
  typeof DocumentExtractionResultSchema
>;

export const EXTRACTOR_JOB_TOKEN_HEADER = 'x-nexus-job-token';
export const EXTRACTOR_MEDIA_TYPE_HEADER = 'x-nexus-media-type';
export const EXTRACTOR_PAGES_HEADER = 'x-nexus-pages';

/** Bounded page rasterization for the isolated vision crop path. */
export const MAX_RASTER_PAGES = 3;
export const DocumentRasterizedPageSchema = z
  .object({
    page: z.number().int().positive().max(MAX_EXTRACTED_PAGES),
    mediaType: z.literal('image/png'),
    contentBase64: z.string().min(1).max(MAX_VISION_CROP_BASE64_CHARS),
    width: z.number().int().positive().max(10_000),
    height: z.number().int().positive().max(10_000),
  })
  .strict();
export const DocumentRasterizeResultSchema = z
  .object({
    jobToken: UuidSchema,
    parserVersion: z.string().min(1).max(100),
    pages: z.array(DocumentRasterizedPageSchema).min(1).max(MAX_RASTER_PAGES),
  })
  .strict()
  .superRefine((result, context) => {
    const pages = new Set<number>();
    for (const page of result.pages) {
      if (pages.has(page.page)) {
        context.addIssue({
          code: 'custom',
          message: 'Rasterized page numbers must be unique',
          path: ['pages'],
        });
      }
      pages.add(page.page);
    }
  });
export type DocumentRasterizeResult = z.infer<
  typeof DocumentRasterizeResultSchema
>;

export const DOCUMENT_KINDS = [
  'supply_exception',
  'invoice',
  'delivery_note',
  'customer_request',
  'knowledge_document',
  'other',
  'unknown',
] as const;
export const DocumentKindSchema = z.enum(DOCUMENT_KINDS);
export type DocumentKind = z.infer<typeof DocumentKindSchema>;

export const EXTRACTION_FIELD_NAMES = [
  'supplier_name',
  'customer_name',
  'purchase_order_number',
  'invoice_number',
  'delivery_note_number',
  'sales_order_number',
  'document_date',
  'delivery_date',
  'due_date',
  'currency',
  'net_amount_minor',
  'tax_amount_minor',
  'gross_amount_minor',
  'tax_rate_bps',
  'total_quantity',
  'unit_price_minor',
  'description',
] as const;
export const ExtractionFieldNameSchema = z.enum(EXTRACTION_FIELD_NAMES);
export type ExtractionFieldName = z.infer<typeof ExtractionFieldNameSchema>;

export const ExtractionFieldStatusSchema = z.enum([
  'extracted',
  'corrected',
  'missing',
  'ambiguous',
]);
export type ExtractionFieldStatus = z.infer<
  typeof ExtractionFieldStatusSchema
>;

export const DocumentExtractionFieldSchema = z
  .object({
    field: ExtractionFieldNameSchema,
    value: z.string().min(1).max(5000).nullable(),
    source: FieldSourceSchema.nullable(),
    status: ExtractionFieldStatusSchema,
    alternatives: z.array(z.string().min(1).max(5000)).max(10).optional(),
    /** Crop page for a source-unverified vision alternative. */
    visionPage: z.number().int().positive().max(1000).nullable().optional(),
    evidenceId: UuidSchema.nullable(),
  })
  .strict();
export type DocumentExtractionField = z.infer<
  typeof DocumentExtractionFieldSchema
>;

export const DocumentExtractionRevisionSchema = z
  .object({
    id: UuidSchema,
    documentId: UuidSchema,
    documentVersionId: UuidSchema,
    revisionNumber: z.number().int().positive().max(1_000_000),
    kind: DocumentKindSchema,
    revisionStatus: z.enum(['extracted', 'corrected']),
    authoredByKind: z.enum(['model', 'human']),
    authoredById: z.string().min(1).max(200),
    supersedesRevisionId: UuidSchema.nullable(),
    fields: z.array(DocumentExtractionFieldSchema).min(1).max(50),
    reviewRequired: z.boolean(),
    reviewReason: z.string().min(1).max(100).nullable(),
    requestReason: z.string().min(1).max(1000).nullable(),
    createdAt: IsoUtcTimestampSchema,
  })
  .strict();
export type DocumentExtractionRevision = z.infer<
  typeof DocumentExtractionRevisionSchema
>;

export const DocumentExtractionCorrectionFieldSchema = z
  .object({
    field: ExtractionFieldNameSchema,
    value: z.string().min(1).max(5000).nullable(),
    source: FieldSourceSchema.nullable().optional(),
    reason: z.string().min(1).max(1000),
  })
  .strict();
export type DocumentExtractionCorrectionField = z.infer<
  typeof DocumentExtractionCorrectionFieldSchema
>;

export const DocumentExtractionCorrectionRequestSchema = z
  .object({
    reason: z.string().min(1).max(1000),
    fields: z.array(DocumentExtractionCorrectionFieldSchema).min(1).max(50),
  })
  .strict()
  .superRefine((request, context) => {
    const seen = new Set<string>();
    for (const field of request.fields) {
      if (seen.has(field.field)) {
        context.addIssue({
          code: 'custom',
          path: ['fields'],
          message: 'A correction may name each field only once',
        });
      }
      seen.add(field.field);
    }
  });
export type DocumentExtractionCorrectionRequest = z.infer<
  typeof DocumentExtractionCorrectionRequestSchema
>;

export const DocumentPageTextSchema = z
  .object({
    page: z.number().int().min(1).max(MAX_EXTRACTED_PAGES),
    text: z.string().max(MAX_PAGE_TEXT_CHARS),
  })
  .strict();

export const DocumentExtractionViewSchema = z
  .object({
    latest: DocumentExtractionRevisionSchema,
    previous: DocumentExtractionRevisionSchema.nullable(),
    pages: z.array(DocumentPageTextSchema).max(MAX_EXTRACTED_PAGES),
  })
  .strict();
export type DocumentExtractionView = z.infer<
  typeof DocumentExtractionViewSchema
>;

export const DocumentPagesResponseSchema = z
  .object({
    pages: z.array(DocumentPageTextSchema).max(MAX_EXTRACTED_PAGES),
  })
  .strict();
export type DocumentPagesResponse = z.infer<typeof DocumentPagesResponseSchema>;

/**
 * F85 durable standalone structured extraction. The job pins the admitted
 * document execution identity and records parser, model, vision and human
 * review states separately.
 */
export const STRUCTURED_EXTRACTION_STATES = [
  'queued',
  'running',
  'succeeded',
  'failed',
  'cancelled',
] as const;
export const StructuredExtractionStateSchema = z.enum(
  STRUCTURED_EXTRACTION_STATES,
);
export type StructuredExtractionState = z.infer<
  typeof StructuredExtractionStateSchema
>;

export const STRUCTURED_EXTRACTION_VISION_STATUSES = [
  'not_needed',
  'skipped',
  'extracted',
  'review',
  'unavailable',
] as const;
export const StructuredExtractionVisionStatusSchema = z.enum(
  STRUCTURED_EXTRACTION_VISION_STATUSES,
);
export type StructuredExtractionVisionStatus = z.infer<
  typeof StructuredExtractionVisionStatusSchema
>;

export const StructuredExtractionRequestSchema = z
  .object({
    admissionId: UuidSchema,
  })
  .strict();
export type StructuredExtractionRequest = z.infer<
  typeof StructuredExtractionRequestSchema
>;

export const StructuredExtractionJobSchema = z
  .object({
    id: UuidSchema,
    sandboxId: UuidSchema,
    documentId: UuidSchema,
    documentVersionId: UuidSchema,
    admissionId: UuidSchema,
    mode: z.enum(['replay', 'live']),
    state: StructuredExtractionStateSchema,
    maxMicrousd: z.string().regex(/^(?:0|[1-9]\d{0,15})$/),
    parserStatus: DocumentExtractionStatusSchema,
    attemptCount: z.number().int().nonnegative().max(3),
    maxAttempts: z.number().int().min(1).max(3),
    revisionId: UuidSchema.nullable(),
    reviewRequired: z.boolean().nullable(),
    reviewReason: z.string().min(1).max(1000).nullable(),
    visionStatus: StructuredExtractionVisionStatusSchema.nullable(),
    visionReason: z.string().min(1).max(1000).nullable(),
    errorClass: z.string().min(1).max(100).nullable(),
    createdAt: IsoUtcTimestampSchema,
    updatedAt: IsoUtcTimestampSchema,
    finishedAt: IsoUtcTimestampSchema.nullable(),
  })
  .strict();
export type StructuredExtractionJob = z.infer<
  typeof StructuredExtractionJobSchema
>;

export const StructuredExtractionResponseSchema = z
  .object({
    job: StructuredExtractionJobSchema,
  })
  .strict();
export type StructuredExtractionResponse = z.infer<
  typeof StructuredExtractionResponseSchema
>;

export const StructuredExtractionUsageSchema = z
  .object({
    calls: z.number().int().nonnegative(),
    settledMicrousd: z.string().regex(/^(?:0|[1-9]\d{0,15})$/),
    reservedMicrousd: z.string().regex(/^(?:0|[1-9]\d{0,15})$/),
    uncertainMicrousd: z.string().regex(/^(?:0|[1-9]\d{0,15})$/),
    model: z.string().min(1).max(200).nullable(),
    configRevision: z.string().min(1).max(100).nullable(),
  })
  .strict();
export type StructuredExtractionUsage = z.infer<
  typeof StructuredExtractionUsageSchema
>;

export const StructuredExtractionLatestResponseSchema = z
  .object({
    job: StructuredExtractionJobSchema.nullable(),
    usage: StructuredExtractionUsageSchema.nullable(),
  })
  .strict();
export type StructuredExtractionLatestResponse = z.infer<
  typeof StructuredExtractionLatestResponseSchema
>;

export class StructuredExtractionValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StructuredExtractionValidationError';
  }
}

export class StructuredExtractionConflictError extends Error {
  constructor(
    readonly code:
      | 'DOCUMENT_OWNED_BY_CASE'
      | 'DUPLICATE_JOB'
      | 'IDEMPOTENCY_MISMATCH'
      | 'ADMISSION_ALREADY_USED',
    message: string,
  ) {
    super(message);
    this.name = 'StructuredExtractionConflictError';
  }
}

export class StructuredExtractionLeaseLostError extends Error {
  constructor(message = 'The structured extraction job lease is no longer held') {
    super(message);
    this.name = 'StructuredExtractionLeaseLostError';
  }
}

export class StructuredExtractionNotFoundError extends Error {
  constructor(message = 'The document or admitted execution was not found') {
    super(message);
    this.name = 'StructuredExtractionNotFoundError';
  }
}

export class StructuredExtractionUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StructuredExtractionUnavailableError';
  }
}
