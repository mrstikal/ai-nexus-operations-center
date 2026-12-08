import {
  KnowledgeIndexBatchRequestSchema,
  KnowledgeIndexBatchLatestResponseSchema,
  KnowledgeIndexBatchResponseSchema,
  knowledgeIndexAdmissionParts,
  type ExecutionContext,
  type KnowledgeIndexBatch,
} from '@nexus/contracts';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import { assertAdmissionInput } from '../admission/operations.js';
import {
  EmbeddingJobService,
  type EmbeddingJobStore,
} from './embedding-jobs.js';
import { KnowledgeConflictError, KnowledgeValidationError } from './errors.js';
import type { IndexIdentity } from './index-generation.js';
import {
  assertKnowledgeAdmission,
  knowledgeExecutionContext,
  knowledgeIndexIdentity,
  type KnowledgeAdmissionRecord,
} from './operations.js';
import type { KnowledgeEmbeddingProvider } from '../ports/knowledge.js';
import {
  KnowledgeEmbeddingAuthorityError,
  KnowledgeEmbeddingBudgetError,
} from '../ports/knowledge.js';

export interface KnowledgeIndexBatchClaim {
  readonly batch: KnowledgeIndexBatch;
  readonly executionContext: ExecutionContext;
}

export interface KnowledgeIndexBatchStore {
  resolveActiveSandboxId(): Promise<string | null>;
  findAdmission(
    sandboxId: string,
    admissionId: string,
  ): Promise<KnowledgeAdmissionRecord | null>;
  /** Published document IDs in the sandbox, validated against a selection. */
  publishedDocumentIds(
    sandboxId: string,
    requested: readonly string[] | undefined,
  ): Promise<{ readonly documentIds: readonly string[]; readonly missing: readonly string[] }>;
  latestBatch(sandboxId: string): Promise<KnowledgeIndexBatch | null>;
  createBatch(input: {
    readonly sandboxId: string;
    readonly admission: KnowledgeAdmissionRecord;
    readonly executionContext: ExecutionContext;
    readonly identity: IndexIdentity;
    readonly rebuild: boolean;
    readonly documentIds: readonly string[];
    readonly inputHash: string;
    readonly idempotencyKey: string;
  }): Promise<{ readonly batch: KnowledgeIndexBatch; readonly idempotent: boolean }>;
  claimNext(
    ownerId: string,
    leaseMs: number,
  ): Promise<KnowledgeIndexBatchClaim | null>;
  /**
   * Starts the fresh building generation for an admitted rebuild. The target
   * generation is persisted on the batch so a worker retry never starts a
   * second generation for the same admitted rebuild.
   */
  prepareRebuild(
    claim: KnowledgeIndexBatchClaim,
    ownerId: string,
  ): Promise<number>;
  ensureBudgetAccount(claim: KnowledgeIndexBatchClaim): Promise<string>;
  heartbeat(batchId: string, ownerId: string, leaseMs: number): Promise<boolean>;
  recordProgress(input: {
    readonly batchId: string;
    readonly ownerId: string;
    readonly embeddedDelta: number;
  }): Promise<boolean>;
  complete(input: {
    readonly batchId: string;
    readonly ownerId: string;
    readonly activated: boolean;
  }): Promise<boolean>;
  fail(input: {
    readonly batchId: string;
    readonly ownerId: string;
    readonly errorClass: string;
    readonly message: string;
    readonly retryable: boolean;
  }): Promise<void>;
}

export type KnowledgeIndexBatchResponseShape = ReturnType<
  typeof KnowledgeIndexBatchResponseSchema.parse
>;
export type KnowledgeIndexBatchLatestResponseShape = ReturnType<
  typeof KnowledgeIndexBatchLatestResponseSchema.parse
>;

/**
 * Explicit indexing command. It performs no provider I/O: it validates the
 * indexing admission and the selected published sources, then writes a durable
 * queued batch with the pinned embedding identity and budget. Publication,
 * activation and feature-flag changes alone never create a batch.
 */
export class KnowledgeIndexBatchService {
  constructor(private readonly store: KnowledgeIndexBatchStore) {}

  async create(input: {
    readonly body: unknown;
    readonly idempotencyKey: string;
  }): Promise<KnowledgeIndexBatchResponseShape> {
    const parsed = KnowledgeIndexBatchRequestSchema.safeParse(input.body);
    if (!parsed.success) {
      throw new KnowledgeValidationError(
        'The indexing batch request does not match its contract',
      );
    }
    const sandboxId = await this.store.resolveActiveSandboxId();
    if (sandboxId === null) {
      throw new KnowledgeValidationError('No active sandbox is available');
    }
    const admission = await this.store.findAdmission(
      sandboxId,
      parsed.data.admissionId,
    );
    assertKnowledgeAdmission(admission);
    assertAdmissionInput(
      admission,
      knowledgeIndexAdmissionParts({
        rebuild: parsed.data.rebuild === true,
        documentIds: parsed.data.documentIds,
      }),
    );
    const identity = knowledgeIndexIdentity(admission);
    const rebuild = parsed.data.rebuild === true;
    const selection =
      parsed.data.documentIds === undefined ||
      parsed.data.documentIds.length === 0
        ? undefined
        : parsed.data.documentIds;
    if (rebuild && selection !== undefined) {
      throw new KnowledgeValidationError(
        'A full rebuild indexes every published source; omit documentIds',
      );
    }
    const published = await this.store.publishedDocumentIds(
      sandboxId,
      selection,
    );
    if (published.documentIds.length === 0) {
      throw new KnowledgeConflictError(
        'NO_PUBLISHED_SOURCES',
        'No published knowledge source is available to index',
      );
    }
    if (published.missing.length > 0) {
      throw new KnowledgeValidationError(
        'Every selected source must have a published version in this sandbox',
      );
    }
    // An explicitly selected source list is pinned verbatim. An empty list
    // means "all published sources at execution time", which is what a normal
    // top-up of newly published chunks and every full rebuild needs.
    const documentIds =
      rebuild || selection === undefined ? [] : [...published.documentIds];
    const inputHash = canonicalJsonSha256({
      kind: 'nexus.knowledge-index-batch.v1',
      sandboxId,
      admissionId: admission.admissionId,
      identity,
      rebuild,
      documentIds,
    });
    const created = await this.store.createBatch({
      sandboxId,
      admission,
      executionContext: knowledgeExecutionContext({
        admission,
        inputHash,
        provenance: rebuild
          ? 'explicit-index-rebuild'
          : 'explicit-index-topup',
      }),
      identity,
      rebuild,
      documentIds,
      inputHash,
      idempotencyKey: input.idempotencyKey,
    });
    return KnowledgeIndexBatchResponseSchema.parse({ batch: created.batch });
  }

  async latest(): Promise<KnowledgeIndexBatchLatestResponseShape> {
    const sandboxId = await this.store.resolveActiveSandboxId();
    if (sandboxId === null) {
      throw new KnowledgeValidationError('No active sandbox is available');
    }
    const batch = await this.store.latestBatch(sandboxId);
    return KnowledgeIndexBatchLatestResponseSchema.parse({ batch });
  }
}

export interface KnowledgeIndexBatchRunnerOptions {
  readonly store: KnowledgeIndexBatchStore;
  readonly vectorStore: EmbeddingJobStore;
  /** Builds the pinned embedder from the batch's stored execution context. */
  readonly embedderFor: (
    context: ExecutionContext,
  ) => Promise<KnowledgeEmbeddingProvider>;
  readonly ownerId: string;
  readonly leaseMs: number;
  readonly heartbeatMs: number;
  readonly batchSize?: number;
  readonly maxRounds?: number;
}

export const KNOWLEDGE_INDEX_BATCH_SIZE = 32;

/**
 * Worker-side admitted index/rebuild runner. It fills the generation in
 * bounded batches, keeps progress and reservations across retries/restarts, and
 * activates only through the existing generation manager. A budget failure
 * stops the batch without mixing spaces or spending beyond the admitted cap.
 */
export class KnowledgeIndexBatchRunner {
  constructor(private readonly options: KnowledgeIndexBatchRunnerOptions) {}

  async processNext(): Promise<'idle' | 'succeeded' | 'failed'> {
    const claim = await this.options.store.claimNext(
      this.options.ownerId,
      this.options.leaseMs,
    );
    if (claim === null) {
      return 'idle';
    }
    const batchSize = this.options.batchSize ?? KNOWLEDGE_INDEX_BATCH_SIZE;
    const maxRounds = this.options.maxRounds ?? 500;
    let heartbeat: NodeJS.Timeout | null = null;
    try {
      heartbeat = setInterval(() => {
        void this.options.store
          .heartbeat(claim.batch.id, this.options.ownerId, this.options.leaseMs)
          .catch(() => undefined);
      }, this.options.heartbeatMs);
      heartbeat.unref();

      const budgetAccountId =
        await this.options.store.ensureBudgetAccount(claim);
      // A rebuild must start a fresh generation even when the pinned identity
      // already matches the active one. The persisted target keeps a retried
      // claim on the same generation instead of restarting it.
      if (claim.batch.rebuild) {
        await this.options.store.prepareRebuild(claim, this.options.ownerId);
      }
      const embedder = await this.options.embedderFor(claim.executionContext);
      const service = new EmbeddingJobService(
        this.options.vectorStore,
        embedder,
      );
      const config = {
        sandboxId: claim.batch.sandboxId,
        identity: claim.batch.identity,
        budgetAccountId,
        workflowRunId: null,
        batchSize,
        ...(claim.batch.documentIds.length === 0
          ? {}
          : { documentIds: claim.batch.documentIds }),
      };
      for (let round = 0; round < maxRounds; round += 1) {
        let result = await service.processBatch(config);
        if (result.kind === 'budget_exhausted' && config.batchSize > 1) {
          // A conservative batch reservation can exceed the remaining cap even
          // though a smaller batch still fits.
          result = await service.processBatch({ ...config, batchSize: 1 });
        }
        if (result.kind === 'budget_exhausted') {
          await this.options.store.fail({
            batchId: claim.batch.id,
            ownerId: this.options.ownerId,
            errorClass: 'BUDGET_EXHAUSTED',
            message:
              'The admitted indexing budget is exhausted; the previous active generation stays queryable',
            retryable: false,
          });
          return 'failed';
        }
        if (result.kind === 'identity_mismatch') {
          await this.options.store.fail({
            batchId: claim.batch.id,
            ownerId: this.options.ownerId,
            errorClass: 'IDENTITY_MISMATCH',
            message: result.message,
            retryable: false,
          });
          return 'failed';
        }
        if (result.kind === 'idle') {
          await this.options.store.complete({
            batchId: claim.batch.id,
            ownerId: this.options.ownerId,
            activated: false,
          });
          return 'succeeded';
        }
        if (result.embedded > 0) {
          await this.options.store.recordProgress({
            batchId: claim.batch.id,
            ownerId: this.options.ownerId,
            embeddedDelta: result.embedded,
          });
        }
        if (result.activated) {
          await this.options.store.complete({
            batchId: claim.batch.id,
            ownerId: this.options.ownerId,
            activated: true,
          });
          return 'succeeded';
        }
        if (result.embedded === 0) {
          await this.options.store.complete({
            batchId: claim.batch.id,
            ownerId: this.options.ownerId,
            activated: false,
          });
          return 'succeeded';
        }
      }
      await this.options.store.fail({
        batchId: claim.batch.id,
        ownerId: this.options.ownerId,
        errorClass: 'BATCH_INCOMPLETE',
        message: 'The indexing batch did not finish in the bounded round limit',
        retryable: true,
      });
      return 'failed';
    } catch (error) {
      await this.options.store.fail({
        batchId: claim.batch.id,
        ownerId: this.options.ownerId,
        errorClass: errorClassFor(error),
        message:
          error instanceof Error ? error.message : 'Knowledge indexing failed',
        retryable:
          !(error instanceof KnowledgeEmbeddingAuthorityError) &&
          !(error instanceof KnowledgeEmbeddingBudgetError),
      });
      return 'failed';
    } finally {
      if (heartbeat !== null) {
        clearInterval(heartbeat);
      }
    }
  }
}

function errorClassFor(error: unknown): string {
  if (error instanceof KnowledgeEmbeddingAuthorityError) {
    return 'EMBEDDING_AUTHORITY_INVALID';
  }
  if (error instanceof KnowledgeEmbeddingBudgetError) {
    return 'BUDGET_EXHAUSTED';
  }
  const message = error instanceof Error ? error.message : '';
  if (/api key|key is not configured/i.test(message)) {
    return 'PROVIDER_KEY_UNAVAILABLE';
  }
  if (/price|pricing/i.test(message)) {
    return 'PRICING_UNAVAILABLE';
  }
  return 'EMBEDDING_FAILED';
}
