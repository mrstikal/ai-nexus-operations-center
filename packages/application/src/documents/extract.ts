import {
  DocumentExtractionRevisionSchema,
  type DocumentExtractionField,
  type DocumentExtractionRevision,
  type DocumentKind,
  type ModelGateway,
} from '@nexus/contracts';
import {
  DocumentExtractionV1Schema,
  parseAiOutput,
} from '@nexus/contracts/ai-outputs';
import {
  DocumentExtractionGatewayError,
  classificationRequest,
  classifyDocument,
  extractionRequest,
  extractionSourceText,
  type ExtractionPageText,
} from './classify.js';
import {
  requiredFieldNames,
  validateExtraction,
  validateValueFormat,
} from './validate-fields.js';
import {
  MAX_VISION_CROPS,
  type VisionFallbackOutcome,
} from './vision-fallback.js';

export interface DocumentVisionFallbackPort {
  run(input: {
    readonly documentVersionId: string;
    readonly pageNumbers: readonly number[];
    readonly fields: readonly string[];
    readonly budgetAccountId: string;
    readonly workflowRunId: string | null;
    readonly admissionId?: string | null;
    readonly requestId: string;
    readonly correlationId: string;
    readonly signal?: AbortSignal | undefined;
  }): Promise<VisionFallbackOutcome>;
}

export interface ReadyDocumentForExtraction {
  readonly sandboxId: string;
  readonly documentId: string;
  readonly documentVersionId: string;
  readonly caseId: string | null;
  readonly pages: readonly ExtractionPageText[];
}

export interface SaveExtractionInput {
  readonly sandboxId: string;
  readonly documentId: string;
  readonly documentVersionId: string;
  readonly caseId: string | null;
  readonly kind: DocumentKind;
  readonly fields: readonly DocumentExtractionField[];
  readonly reviewRequired: boolean;
  readonly reviewReason: string | null;
  readonly authoredById: string;
  readonly requestId: string;
  readonly correlationId: string;
  /** Durable job claim fencing for standalone extraction persistence. */
  readonly jobId?: string | null;
  readonly ownerId?: string | null;
}

export interface DocumentExtractionStore {
  loadReadyDocument(input: {
    readonly sandboxId: string;
    readonly documentId: string;
    /** Standalone vision jobs may read a parsed image that needs review. */
    readonly allowNeedsReview?: boolean;
  }): Promise<ReadyDocumentForExtraction | null>;
  saveExtraction(input: SaveExtractionInput): Promise<DocumentExtractionRevision>;
}

export class DocumentExtractionNotFoundError extends Error {
  constructor() {
    super('The document is not ready for structured extraction');
    this.name = 'DocumentExtractionNotFoundError';
  }
}

export class DocumentExtractionCancelledError extends Error {
  constructor() {
    super('The document extraction was cancelled');
    this.name = 'DocumentExtractionCancelledError';
  }
}

export interface DetailedExtraction {
  readonly revision: DocumentExtractionRevision;
  readonly vision: VisionFallbackOutcome | null;
}

const FIELD_PAGE_KEYWORDS: Readonly<Record<string, readonly string[]>> = {
  supplier_name: ['supplier', 'vendor', 'seller'],
  purchase_order_number: ['purchase order', 'p.o.', 'po number', 'order'],
  invoice_number: ['invoice', 'invoice no', 'invoice number'],
  delivery_note_number: ['delivery note', 'delivery', 'note number'],
  currency: ['currency', 'eur', 'usd', 'gbp'],
  net_amount_minor: ['net', 'subtotal'],
  tax_amount_minor: ['tax', 'vat'],
  gross_amount_minor: ['total', 'gross', 'amount due'],
  unit_price_minor: ['unit price', 'price'],
  tax_rate_bps: ['tax rate', 'vat rate'],
  total_quantity: ['quantity', 'qty'],
  document_date: ['date'],
  delivery_date: ['delivery date'],
  due_date: ['due date'],
};

/** Pick at most the crop limit of pages most likely to contain the unreadable fields. */
export function selectVisionPages(
  pages: readonly ExtractionPageText[],
  fields: readonly string[],
): number[] {
  if (pages.length === 0) {
    return [];
  }
  const keywords = fields.flatMap((field) => FIELD_PAGE_KEYWORDS[field] ?? []);
  const scored = pages.map((page) => {
    const text = page.text.toLowerCase();
    const score = keywords.reduce(
      (total, keyword) => total + (text.includes(keyword) ? 1 : 0),
      0,
    );
    return { page: page.page, score };
  });
  const relevant = scored
    .filter((entry) => entry.score > 0)
    .sort((left, right) =>
      right.score === left.score
        ? left.page - right.page
        : right.score - left.score,
    )
    .slice(0, MAX_VISION_CROPS)
    .map((entry) => entry.page);
  if (relevant.length > 0) {
    return relevant;
  }
  return pages.slice(0, MAX_VISION_CROPS).map((page) => page.page);
}

export class DocumentExtractionService {
  constructor(
    private readonly store: DocumentExtractionStore,
    private readonly gateway: ModelGateway,
    private readonly vision: DocumentVisionFallbackPort | null = null,
  ) {}

  async extract(input: {
    readonly sandboxId: string;
    readonly documentId: string;
    readonly budgetAccountId: string;
    readonly workflowRunId: string | null;
    readonly admissionId?: string | null;
    readonly requestId: string;
    readonly correlationId: string;
    readonly signal?: AbortSignal | undefined;
  }): Promise<DocumentExtractionRevision> {
    return (await this.extractDetailed(input)).revision;
  }

  async extractDetailed(input: {
    readonly sandboxId: string;
    readonly documentId: string;
    readonly budgetAccountId: string;
    readonly workflowRunId: string | null;
    /** The durable standalone owner's admitted identity, when it has one. */
    readonly admissionId?: string | null;
    readonly requestId: string;
    readonly correlationId: string;
    readonly signal?: AbortSignal | undefined;
    /** Durable job claim fencing for standalone extraction persistence. */
    readonly jobId?: string | null;
    readonly ownerId?: string | null;
    /** Case-owned workflows may interpret a parsed scan that needs review. */
    readonly allowNeedsReview?: boolean;
    /** A job runner may already have loaded the parsed document and pages. */
    readonly document?: ReadyDocumentForExtraction;
  }): Promise<DetailedExtraction> {
    const document =
      input.document ??
      (await this.store.loadReadyDocument({
        sandboxId: input.sandboxId,
        documentId: input.documentId,
        allowNeedsReview: input.allowNeedsReview === true,
      }));
    if (!document) {
      throw new DocumentExtractionNotFoundError();
    }
    const sourceText = extractionSourceText(document.pages);

    const classification = await classifyDocument(
      this.gateway,
      classificationRequest({
        sourceText,
        budgetAccountId: input.budgetAccountId,
        workflowRunId: input.workflowRunId,
      }),
      {
        admissionId: input.admissionId ?? null,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      },
    );
    if (input.signal?.aborted === true) {
      throw new DocumentExtractionCancelledError();
    }
    const result = await this.gateway.invoke(
      extractionRequest({
        kind: classification.kind,
        sourceText,
        budgetAccountId: input.budgetAccountId,
        workflowRunId: input.workflowRunId,
      }),
      {
        ...(input.admissionId === undefined || input.admissionId === null
          ? {}
          : { admissionId: input.admissionId }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      },
    );
    if (!result.ok) {
      throw new DocumentExtractionGatewayError(
        result.code,
        `Document extraction failed: ${result.message}`,
        result.retryable,
      );
    }
    const output = DocumentExtractionV1Schema.parse(
      parseAiOutput('document.extraction.v1', 'extract', result.output),
    );
    const validated = validateExtraction({
      kind: classification.kind,
      output,
      pages: document.pages,
      documentVersionId: document.documentVersionId,
    });

    let fields: readonly DocumentExtractionField[] = validated.fields;
    let reviewRequired = validated.reviewRequired;
    let reviewReason = validated.reviewReason;
    let visionOutcome: VisionFallbackOutcome | null = null;
    if (this.vision !== null) {
      const required = new Set(requiredFieldNames(classification.kind));
      const unreadable = validated.fields.filter(
        (field) =>
          required.has(field.field) &&
          (field.status === 'missing' || field.status === 'ambiguous'),
      );
      if (unreadable.length > 0) {
        visionOutcome = await this.vision.run({
          documentVersionId: document.documentVersionId,
          pageNumbers: selectVisionPages(
            document.pages,
            unreadable.map((field) => field.field),
          ),
          fields: unreadable.map((field) => field.field),
          budgetAccountId: input.budgetAccountId,
          workflowRunId: input.workflowRunId,
          admissionId: input.admissionId ?? null,
          requestId: input.requestId,
          correlationId: input.correlationId,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        });
        if (visionOutcome.kind === 'extracted') {
          const values = new Map(
            visionOutcome.values.map((value) => [value.field, value] as const),
          );
          const visionPages = visionOutcome.pages;
          let visionReason: string | null = null;
          fields = validated.fields.map((field) => {
            const vision = values.get(field.field);
            if (
              vision === undefined ||
              (field.status !== 'missing' && field.status !== 'ambiguous')
            ) {
              return field;
            }
            const reason =
              vision.reviewReason ??
              (vision.confidence < 80 ? 'VISION_LOW_CONFIDENCE' : null);
            if (reason !== null) {
              visionReason ??= reason;
            }
            if (vision.value === null) {
              visionReason ??= 'VISION_VALUE_UNREADABLE';
              return field;
            }
            const visionPage =
              vision.page !== null &&
              vision.page !== undefined &&
              visionPages.includes(vision.page)
                ? vision.page
                : visionPages.length === 1
                  ? visionPages[0]!
                  : null;
            if (!validateValueFormat(field.field, vision.value)) {
              visionReason ??= 'VISION_VALUE_INVALID';
              return {
                ...field,
                value: null,
                status: 'ambiguous' as const,
                source: null,
                evidenceId: null,
                visionPage,
                alternatives: [...(field.alternatives ?? []), vision.value].slice(0, 10),
              };
            }
            // Vision has no verifiable source span. Keep the value visible as
            // an alternative, but never promote an unverified guess to a
            // canonical extracted value before a human correction.
            return {
              ...field,
              value: null,
              status: 'ambiguous' as const,
              source: null,
              evidenceId: null,
              visionPage,
              alternatives: [...(field.alternatives ?? []), vision.value].slice(0, 10),
            };
          });
          reviewRequired = true;
          reviewReason = visionReason ?? 'VISION_FALLBACK_REVIEW';
        } else if (visionOutcome.kind === 'review') {
          reviewRequired = true;
          reviewReason = visionOutcome.reasonCode;
        }
      }
    }

    const revision = DocumentExtractionRevisionSchema.parse(
      await this.store.saveExtraction({
        sandboxId: document.sandboxId,
        documentId: document.documentId,
        documentVersionId: document.documentVersionId,
        caseId: document.caseId,
        kind: classification.kind,
        fields,
        reviewRequired,
        reviewReason,
        authoredById: 'workflow:document-extraction',
        requestId: input.requestId,
        correlationId: input.correlationId,
        jobId: input.jobId ?? null,
        ownerId: input.ownerId ?? null,
      }),
    );
    return { revision, vision: visionOutcome };
  }
}
