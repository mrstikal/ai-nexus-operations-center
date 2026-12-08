import {
  KnowledgeQueryJobRequestSchema,
  KnowledgeQueryJobResponseSchema,
  KnowledgeSearchResponseSchema,
  knowledgeQueryAdmissionParts,
  type ExecutionContext,
  type KnowledgeDocumentKind,
  type KnowledgeQueryJob,
} from '@nexus/contracts';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import { assertAdmissionInput } from '../admission/operations.js';
import { KnowledgeNotFoundError, KnowledgeValidationError } from './errors.js';
import type { KnowledgeHybridStore, RetrievalCache } from './hybrid-retriever.js';
import { HybridKnowledgeRetriever } from './hybrid-retriever.js';
import {
  assertKnowledgeAdmission,
  knowledgeExecutionContext,
  type KnowledgeAdmissionRecord,
} from './operations.js';
import type { KnowledgeEmbeddingProvider } from '../ports/knowledge.js';
import {
  KnowledgeEmbeddingAuthorityError,
  KnowledgeEmbeddingBudgetError,
} from '../ports/knowledge.js';

export interface KnowledgeQueryJobRecord {
  readonly job: KnowledgeQueryJob;
  readonly maxMicrousd: string;
  readonly query: string;
  readonly policyId: string | null;
  readonly kind: KnowledgeDocumentKind | null;
  readonly effectiveAt: string | null;
  readonly executionContext: ExecutionContext;
}

export interface KnowledgeQueryJobStore {
  resolveActiveSandboxId(): Promise<string | null>;
  findAdmission(
    sandboxId: string,
    admissionId: string,
  ): Promise<KnowledgeAdmissionRecord | null>;
  createJob(input: {
    readonly sandboxId: string;
    readonly admission: KnowledgeAdmissionRecord;
    readonly executionContext: ExecutionContext;
    readonly query: string;
    readonly limit: number;
    readonly policyId: string | null;
    readonly kind: KnowledgeDocumentKind | null;
    readonly effectiveAt: string | null;
    readonly inputHash: string;
    readonly idempotencyKey: string;
  }): Promise<{ readonly job: KnowledgeQueryJob; readonly idempotent: boolean }>;
  getJob(sandboxId: string, jobId: string): Promise<KnowledgeQueryJob | null>;
  claimNext(
    ownerId: string,
    leaseMs: number,
  ): Promise<KnowledgeQueryJobRecord | null>;
  ensureBudgetAccount(record: KnowledgeQueryJobRecord): Promise<string>;
  heartbeat(jobId: string, ownerId: string, leaseMs: number): Promise<boolean>;
  complete(input: {
    readonly jobId: string;
    readonly ownerId: string;
    readonly result: ReturnType<typeof KnowledgeSearchResponseSchema.parse>;
  }): Promise<boolean>;
  fail(input: {
    readonly jobId: string;
    readonly ownerId: string;
    readonly errorClass: string;
    readonly message: string;
    readonly retryable: boolean;
  }): Promise<void>;
}

export type KnowledgeQueryJobResponseShape = ReturnType<
  typeof KnowledgeQueryJobResponseSchema.parse
>;

/**
 * Admitted query-embedding command. The ordinary `/knowledge/search` stays a
 * free lexical read. A paid hybrid query is a durable worker job created from
 * an explicit indexing admission (mode, maximum and consent); the API never
 * holds the provider key or an inference client.
 */
export class KnowledgeQueryJobService {
  constructor(private readonly store: KnowledgeQueryJobStore) {}

  async create(input: {
    readonly body: unknown;
    readonly idempotencyKey: string;
  }): Promise<KnowledgeQueryJobResponseShape> {
    const parsed = KnowledgeQueryJobRequestSchema.safeParse(input.body);
    if (!parsed.success) {
      throw new KnowledgeValidationError(
        'The hybrid query request does not match its contract',
      );
    }
    const request = parsed.data;
    const query = request.query.trim();
    if (query.length === 0) {
      throw new KnowledgeValidationError('Search query must not be empty');
    }
    const sandboxId = await this.store.resolveActiveSandboxId();
    if (sandboxId === null) {
      throw new KnowledgeValidationError('No active sandbox is available');
    }
    const admission = await this.store.findAdmission(
      sandboxId,
      request.admissionId,
    );
    assertKnowledgeAdmission(admission);
    assertAdmissionInput(
      admission,
      knowledgeQueryAdmissionParts({
        query,
        limit: request.limit,
        policyId: request.policyId,
        kind: request.kind,
        effectiveAt: request.effectiveAt,
      }),
    );
    const inputHash = canonicalJsonSha256({
      hashKind: 'nexus.knowledge-query.v1',
      sandboxId,
      admissionId: admission.admissionId,
      query,
      limit: request.limit ?? null,
      policyId: request.policyId ?? null,
      kind: request.kind ?? null,
      effectiveAt: request.effectiveAt ?? null,
    });
    const created = await this.store.createJob({
      sandboxId,
      admission,
      executionContext: knowledgeExecutionContext({
        admission,
        inputHash,
        provenance: 'explicit-hybrid-query',
      }),
      query,
      limit: request.limit ?? 6,
      policyId: request.policyId ?? null,
      kind: request.kind ?? null,
      effectiveAt: request.effectiveAt ?? null,
      inputHash,
      idempotencyKey: input.idempotencyKey,
    });
    return KnowledgeQueryJobResponseSchema.parse({ job: created.job });
  }

  async get(jobId: string): Promise<KnowledgeQueryJobResponseShape> {
    const sandboxId = await this.store.resolveActiveSandboxId();
    if (sandboxId === null) {
      throw new KnowledgeValidationError('No active sandbox is available');
    }
    const job = await this.store.getJob(sandboxId, jobId);
    if (job === null) {
      throw new KnowledgeNotFoundError('The hybrid query job was not found');
    }
    return KnowledgeQueryJobResponseSchema.parse({ job });
  }
}

export interface KnowledgeQueryJobRunnerOptions {
  readonly store: KnowledgeQueryJobStore;
  readonly vectorStore: KnowledgeHybridStore;
  readonly embedderFor: (
    context: ExecutionContext,
  ) => Promise<KnowledgeEmbeddingProvider>;
  readonly cache?: RetrievalCache | null;
  readonly ownerId: string;
  readonly leaseMs: number;
  readonly heartbeatMs: number;
}

/**
 * Worker-side admitted query embedding and hybrid retrieval. The embedder is
 * resolved from the job's stored pin (so a configuration activated after
 * startup works and a retired pin never silently switches), and the query
 * consumes the job's own indexing budget account.
 */
export class KnowledgeQueryJobRunner {
  constructor(private readonly options: KnowledgeQueryJobRunnerOptions) {}

  async processNext(): Promise<'idle' | 'succeeded' | 'failed'> {
    const record = await this.options.store.claimNext(
      this.options.ownerId,
      this.options.leaseMs,
    );
    if (record === null) {
      return 'idle';
    }
    let heartbeat: NodeJS.Timeout | null = null;
    try {
      heartbeat = setInterval(() => {
        void this.options.store
          .heartbeat(record.job.id, this.options.ownerId, this.options.leaseMs)
          .catch(() => undefined);
      }, this.options.heartbeatMs);
      heartbeat.unref();
      const budgetAccountId =
        await this.options.store.ensureBudgetAccount(record);
      const embedder = await this.options.embedderFor(
        record.executionContext,
      );
      const retriever = new HybridKnowledgeRetriever(
        this.options.vectorStore,
        embedder,
        this.options.cache ?? null,
        `knowledge-query:${record.executionContext.configRevision}`,
      );
      const outcome = await retriever.search({
        sandboxId: record.job.sandboxId,
        query: record.query,
        limit: record.job.limit,
        ...(record.policyId === null ? {} : { policyId: record.policyId }),
        ...(record.kind === null ? {} : { kind: record.kind }),
        ...(record.effectiveAt === null
          ? {}
          : { effectiveAt: record.effectiveAt }),
        budgetAccountId,
        workflowRunId: null,
      });
      await this.options.store.complete({
        jobId: record.job.id,
        ownerId: this.options.ownerId,
        result: KnowledgeSearchResponseSchema.parse({
          mode: outcome.mode,
          queryId: outcome.queryId,
          noEvidence: outcome.noEvidence,
          chunks: [...outcome.chunks],
          fallbackReason: outcome.fallbackReason,
        }),
      });
      return 'succeeded';
    } catch (error) {
      await this.options.store.fail({
        jobId: record.job.id,
        ownerId: this.options.ownerId,
        errorClass:
          error instanceof KnowledgeValidationError
            ? 'QUERY_INVALID'
            : 'QUERY_FAILED',
        message:
          error instanceof Error ? error.message : 'Hybrid query failed',
        retryable:
          !(error instanceof KnowledgeValidationError) &&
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
