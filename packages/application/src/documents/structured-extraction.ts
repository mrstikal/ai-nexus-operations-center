import type {
  DocumentExtractionRevision,
  ExecutionContext,
  StructuredExtractionJob,
  StructuredExtractionVisionStatus,
} from '@nexus/contracts';
import {
  StructuredExtractionLatestResponseSchema,
  StructuredExtractionRequestSchema,
  StructuredExtractionResponseSchema,
  StructuredExtractionLeaseLostError,
  StructuredExtractionUnavailableError,
  StructuredExtractionValidationError,
} from '@nexus/contracts';
import type { ModelGateway } from '@nexus/contracts';
import type { DocumentExtractionStore } from './extract.js';
import { DocumentExtractionService } from './extract.js';
import { DocumentExtractionGatewayError } from './classify.js';
import {
  DocumentExtractionCancelledError,
  DocumentExtractionNotFoundError,
} from './extract.js';
import { DocumentExtractionValidationError } from './validate-fields.js';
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
  usageForDocument(
    sandboxId: string,
    documentId: string,
  ): Promise<{
    readonly calls: number;
    readonly settledMicrousd: string;
    readonly reservedMicrousd: string;
    readonly uncertainMicrousd: string;
    readonly model: string | null;
    readonly configRevision: string | null;
  } | null>;
  claimNext(ownerId: string, leaseMs: number): Promise<StructuredExtractionJob | null>;
  ensureBudgetAccount(job: StructuredExtractionJob): Promise<string>;
  /** The exact admitted pin, used to decide whether vision is priced. */
  loadExecutionContextForAdmission(
    admissionId: string,
  ): Promise<ExecutionContext | null>;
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
    const usage = await this.store.usageForDocument(sandboxId, documentId);
    return StructuredExtractionLatestResponseSchema.parse({ job, usage });
  }
}

function visionPriceKnown(context: ExecutionContext | null): boolean {
  if (context === null || context.mode !== 'live') {
    return false;
  }
  const roles = context.configContent['roles'];
  if (typeof roles !== 'object' || roles === null || Array.isArray(roles)) {
    return false;
  }
  const vision = (roles as Record<string, unknown>)['vision'];
  if (typeof vision !== 'object' || vision === null || Array.isArray(vision)) {
    return false;
  }
  const pricing = (vision as Record<string, unknown>)['pricing'];
  if (typeof pricing !== 'object' || pricing === null || Array.isArray(pricing)) {
    return false;
  }
  const imagePrice = (pricing as Record<string, unknown>)['imageMicrousdPerImage'];
  return typeof imagePrice === 'string' && imagePrice !== '';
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
    const controller = new AbortController();
    try {
      heartbeat = setInterval(() => {
        void this.options.store
          .heartbeat(job.id, this.options.ownerId, this.options.leaseMs)
          .then((held) => {
            if (!held) {
              controller.abort();
            }
          })
          .catch(() => {
            controller.abort();
          });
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
      const executionContext =
        job.mode === 'live'
          ? await this.options.store.loadExecutionContextForAdmission(
              job.admissionId,
            )
          : null;
      const priceKnown = visionPriceKnown(executionContext);
      const visionPort =
        job.mode === 'live' && vision.ready
          ? {
              run: (input: {
                documentVersionId: string;
                pageNumbers: readonly number[];
                fields: readonly string[];
                budgetAccountId: string;
                workflowRunId: string | null;
                admissionId?: string | null;
                requestId: string;
                correlationId: string;
                signal?: AbortSignal | undefined;
              }) =>
                new VisionFallbackService(this.options.gateway, this.options.crops).run({
                  enabled: true,
                  priceKnown,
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
        admissionId: job.admissionId,
        requestId: job.id,
        correlationId: job.id,
        signal: controller.signal,
        jobId: job.id,
        ownerId: this.options.ownerId,
        document,
      });
      if (controller.signal.aborted) {
        return 'failed';
      }
      const visionStatus = visionStatusFor(job.mode, vision, detailed.vision);
      const completed = await this.options.store.complete({
        jobId: job.id,
        ownerId: this.options.ownerId,
        revision: detailed.revision,
        visionStatus: visionStatus.status,
        visionReason: visionStatus.reason,
      });
      return completed ? 'succeeded' : 'failed';
    } catch (error) {
      if (error instanceof StructuredExtractionLeaseLostError) {
        return 'failed';
      }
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
  if (error instanceof DocumentExtractionGatewayError) {
    return error.retryable;
  }
  if (
    error instanceof DocumentExtractionNotFoundError ||
    error instanceof DocumentExtractionValidationError ||
    error instanceof DocumentExtractionCancelledError ||
    error instanceof StructuredExtractionValidationError
  ) {
    return false;
  }
  return false;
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
