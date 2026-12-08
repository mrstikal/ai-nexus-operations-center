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
} from './validate-fields.js';
import type { VisionFallbackOutcome } from './vision-fallback.js';

export interface DocumentVisionFallbackPort {
  run(input: {
    readonly documentVersionId: string;
    readonly pageNumbers: readonly number[];
    readonly fields: readonly string[];
    readonly budgetAccountId: string;
    readonly workflowRunId: string | null;
    readonly requestId: string;
    readonly correlationId: string;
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

export interface DetailedExtraction {
  readonly revision: DocumentExtractionRevision;
  readonly vision: VisionFallbackOutcome | null;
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
    readonly requestId: string;
    readonly correlationId: string;
  }): Promise<DocumentExtractionRevision> {
    return (await this.extractDetailed(input)).revision;
  }

  async extractDetailed(input: {
    readonly sandboxId: string;
    readonly documentId: string;
    readonly budgetAccountId: string;
    readonly workflowRunId: string | null;
    readonly requestId: string;
    readonly correlationId: string;
    /** A job runner may already have loaded the parsed document and pages. */
    readonly document?: ReadyDocumentForExtraction;
  }): Promise<DetailedExtraction> {
    const document =
      input.document ??
      (await this.store.loadReadyDocument({
        sandboxId: input.sandboxId,
        documentId: input.documentId,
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
    );
    const result = await this.gateway.invoke(
      extractionRequest({
        kind: classification.kind,
        sourceText,
        budgetAccountId: input.budgetAccountId,
        workflowRunId: input.workflowRunId,
      }),
    );
    if (!result.ok) {
      throw new DocumentExtractionGatewayError(
        result.code,
        `Document extraction failed: ${result.message}`,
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
          pageNumbers: document.pages.map((page) => page.page),
          fields: unreadable.map((field) => field.field),
          budgetAccountId: input.budgetAccountId,
          workflowRunId: input.workflowRunId,
          requestId: input.requestId,
          correlationId: input.correlationId,
        });
        if (visionOutcome.kind === 'extracted') {
          const values = new Map(
            visionOutcome.values
              .filter((value) => value.value !== null)
              .map((value) => [value.field, value.value!] as const),
          );
          fields = validated.fields.map((field) => {
            const value = values.get(field.field);
            if (
              value === undefined ||
              (field.status !== 'missing' && field.status !== 'ambiguous')
            ) {
              return field;
            }
            return {
              ...field,
              value,
              status: 'extracted' as const,
              source: null,
              evidenceId: null,
            };
          });
          reviewRequired = true;
          reviewReason = 'VISION_FALLBACK_REVIEW';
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
      }),
    );
    return { revision, vision: visionOutcome };
  }
}
