import type {
  DocumentExtractionRevision,
  StructuredExtractionJob,
  StructuredExtractionVisionStatus,
} from '@nexus/contracts';
import {
  StructuredExtractionLatestResponseSchema,
  StructuredExtractionRequestSchema,
  StructuredExtractionResponseSchema,
  StructuredExtractionUnavailableError,
  StructuredExtractionValidationError,
} from '@nexus/contracts';
import type { ModelGateway } from '@nexus/contracts';
import type { DocumentExtractionStore } from './extract.js';
import { DocumentExtractionService } from './extract.js';
import { DocumentExtractionGatewayError } from './classify.js';
import { DocumentExtractionNotFoundError } from './extract.js';
import type { VisionCropProvider, VisionFallbackOutcome } from './vision-fallback.js';
import { VisionFallbackService } from './vision-fallback.js';

export interface StructuredExtractionStore {
  resolveActiveSandboxId(): Promise<string | null>;
  createJob(input: {
    readonly sandboxId: string;
    readonly documentId: string;
    readonly admissionId: string;
    readonly idempotencyKey: string;
  }): Promise<{ readonly job: StructuredExtractionJob; readonly idempotent: boolean }>;
  latestForDocument(
    sandboxId: string,
    documentId: string,
  ): Promise<StructuredExtractionJob | null>;
  claimNext(ownerId: string, leaseMs: number): Promise<StructuredExtractionJob | null>;
  ensureBudgetAccount(job: StructuredExtractionJob): Promise<string>;
  heartbeat(jobId: string, ownerId: string, leaseMs: number): Promise<boolean>;
  complete(input: {
    readonly jobId: string;
    readonly ownerId: string;
    readonly revision: DocumentExtractionRevision;
    readonly visionStatus: StructuredExtractionVisionStatus;
    readonly visionReason: string | null;
  }): Promise<boolean>;
  fail(input: {
    readonly jobId: string;
    readonly ownerId: string;
    readonly errorClass: string;
    readonly message: string;
    readonly retryable: boolean;
    readonly visionStatus: StructuredExtractionVisionStatus | null;
    readonly visionReason: string | null;
  }): Promise<void>;
}

export interface StructuredExtractionService {
  create(input: {
    readonly documentId: string;
    readonly body: unknown;
    readonly idempotencyKey: string;
  }): Promise<StructuredExtractionResponseShape>;
  latest(
    documentId: string,
  ): Promise<ReturnType<typeof StructuredExtractionLatestResponseSchema.parse>>;
}

export type StructuredExtractionResponseShape = ReturnType<
  typeof StructuredExtractionResponseSchema.parse
>;

/**
 * Standalone document extraction command. It performs no provider I/O: it
 * validates parser readiness and the explicit document admission, then writes
 * a durable queued job for the worker.
 */
export class StructuredExtractionCommandService {
  constructor(private readonly store: StructuredExtractionStore) {}

  async create(input: {
    readonly documentId: string;
    readonly body: unknown;
    readonly idempotencyKey: string;
  }): Promise<StructuredExtractionResponseShape> {
    const parsed = StructuredExtractionRequestSchema.safeParse(input.body);
    if (!parsed.success) {
      throw new StructuredExtractionValidationError(
        'The structured extraction request does not match its contract',
      );
    }
    const sandboxId = await this.store.resolveActiveSandboxId();
    if (sandboxId === null) {
      throw new StructuredExtractionUnavailableError(
        'No active sandbox is available',
      );
    }
    const created = await this.store.createJob({
      sandboxId,
      documentId: input.documentId,
      admissionId: parsed.data.admissionId,
      idempotencyKey: input.idempotencyKey,
    });
    return StructuredExtractionResponseSchema.parse({ job: created.job });
  }

  async latest(documentId: string) {
    const sandboxId = await this.store.resolveActiveSandboxId();
    if (sandboxId === null) {
      throw new StructuredExtractionUnavailableError(
        'No active sandbox is available',
      );
    }
    const job = await this.store.latestForDocument(sandboxId, documentId);
    return StructuredExtractionLatestResponseSchema.parse({ job });
  }
}

export interface VisionReadiness {
  readonly ready: boolean;
  readonly reason: string | null;
}

export class StructuredExtractionRunner {
  constructor(
    private readonly options: {
      readonly store: StructuredExtractionStore;
      readonly extractionStore: DocumentExtractionStore;
      readonly gateway: ModelGateway;
      readonly crops: VisionCropProvider;
      readonly visionReadiness: () => Promise<VisionReadiness>;
      readonly ownerId: string;
      readonly leaseMs: number;
      readonly heartbeatMs: number;
    },
  ) {}

  async processNext(): Promise<'idle' | 'succeeded' | 'failed'> {
    const job = await this.options.store.claimNext(
      this.options.ownerId,
      this.options.leaseMs,
    );
    if (job === null) {
      return 'idle';
    }
    let heartbeat: NodeJS.Timeout | null = null;
    try {
      heartbeat = setInterval(() => {
        void this.options.store
          .heartbeat(job.id, this.options.ownerId, this.options.leaseMs)
          .catch(() => undefined);
      }, this.options.heartbeatMs);
      heartbeat.unref();

      const budgetAccountId = await this.options.store.ensureBudgetAccount(job);
      const document = await this.options.extractionStore.loadReadyDocument({
        sandboxId: job.sandboxId,
        documentId: job.documentId,
        allowNeedsReview: true,
      });
      if (document === null) {
        await this.options.store.fail({
          jobId: job.id,
          ownerId: this.options.ownerId,
          errorClass: 'DOCUMENT_NOT_PARSED',
          message: 'The document is not parsed enough for structured extraction',
          retryable: false,
          visionStatus: null,
          visionReason: null,
        });
        return 'failed';
      }
      const vision = await this.options.visionReadiness();
      const visionPort =
        job.mode === 'live' && vision.ready
          ? {
              run: (input: {
                documentVersionId: string;
                pageNumbers: readonly number[];
                fields: readonly string[];
                budgetAccountId: string;
                workflowRunId: string | null;
                requestId: string;
                correlationId: string;
              }) =>
                new VisionFallbackService(this.options.gateway, this.options.crops).run({
                  enabled: true,
                  priceKnown: true,
                  sandboxId: job.sandboxId,
                  ...input,
                }),
            }
          : null;

      const service = new DocumentExtractionService(
        this.options.extractionStore,
        this.options.gateway,
        visionPort,
      );
      const detailed = await service.extractDetailed({
        sandboxId: job.sandboxId,
        documentId: job.documentId,
        budgetAccountId,
        workflowRunId: null,
        requestId: job.id,
        correlationId: job.id,
        document,
      });
      const visionStatus = visionStatusFor(job.mode, vision, detailed.vision);
      await this.options.store.complete({
        jobId: job.id,
        ownerId: this.options.ownerId,
        revision: detailed.revision,
        visionStatus: visionStatus.status,
        visionReason: visionStatus.reason,
      });
      return 'succeeded';
    } catch (error) {
      const errorClass = errorClassFor(error);
      await this.options.store.fail({
        jobId: job.id,
        ownerId: this.options.ownerId,
        errorClass,
        message: error instanceof Error ? error.message : 'Structured extraction failed',
        retryable: retryableError(error),
        visionStatus: null,
        visionReason: null,
      });
      return 'failed';
    } finally {
      if (heartbeat) {
        clearInterval(heartbeat);
      }
    }
  }
}

function retryableError(error: unknown): boolean {
  return (
    error instanceof DocumentExtractionGatewayError ||
    error instanceof DocumentExtractionNotFoundError ||
    !(error instanceof StructuredExtractionValidationError)
  );
}

function errorClassFor(error: unknown): string {
  if (error instanceof DocumentExtractionGatewayError) {
    return `MODEL_${error.code}`.slice(0, 100);
  }
  if (error instanceof DocumentExtractionNotFoundError) {
    return 'DOCUMENT_NOT_READY';
  }
  return 'EXTRACTION_FAILED';
}

function visionStatusFor(
  mode: 'replay' | 'live',
  readiness: VisionReadiness,
  outcome: VisionFallbackOutcome | null,
): { status: StructuredExtractionVisionStatus; reason: string | null } {
  if (mode === 'replay') {
    return {
      status: 'skipped',
      reason: 'Replay uses the recorded inference adapter only; vision fallback is not replayed.',
    };
  }
  if (!readiness.ready) {
    return {
      status: 'unavailable',
      reason: readiness.reason ?? 'Vision fallback is not ready for this operation.',
    };
  }
  if (outcome === null) {
    return { status: 'not_needed', reason: null };
  }
  switch (outcome.kind) {
    case 'skipped':
      return {
        status: 'skipped',
        reason: outcome.reason === 'no_pages' ? 'No page crop was needed.' : null,
      };
    case 'review':
      return { status: 'review', reason: `${outcome.reasonCode}: ${outcome.message}` };
    case 'extracted':
      return {
        status: 'extracted',
        reason: 'Vision values are recorded for human review with no source span.',
      };
  }
}
