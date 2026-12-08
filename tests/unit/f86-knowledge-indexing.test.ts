import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  knowledgeIndexAdmissionParts,
  knowledgeQueryAdmissionParts,
  type KnowledgeIndexBatch,
} from '@nexus/contracts';
import {
  KnowledgeIndexBatchRunner,
  KnowledgeIndexBatchService,
  type KnowledgeIndexBatchClaim,
  type KnowledgeIndexBatchStore,
} from '@nexus/application/knowledge/index-batches';
import {
  KnowledgeQueryJobRunner,
  KnowledgeQueryJobService,
  type KnowledgeQueryJobRecord,
  type KnowledgeQueryJobStore,
} from '@nexus/application/knowledge/query-jobs';
import type {
  EmbeddingChunk,
  EmbeddingJobStore,
} from '@nexus/application/knowledge/embedding-jobs';
import { EmbeddingJobService } from '@nexus/application/knowledge/embedding-jobs';
import {
  LIVE_EMBEDDING_MODEL,
  LIVE_EMBEDDING_SPACE,
  REPLAY_EMBEDDING_SPACE,
  REPLAY_INDEX_IDENTITY,
  embeddingIdentityForModel,
  embeddingSpaceForModel,
} from '@nexus/application/knowledge/index-generation';
import { InMemoryRetrievalCache } from '@nexus/application/knowledge/hybrid-retriever';
import {
  ReplayKnowledgeEmbedder,
  replayVectorForText,
} from '@nexus/application/knowledge/replay-embeddings';
import {
  knowledgeExecutionContext,
  knowledgeIndexIdentity,
  type KnowledgeAdmissionRecord,
} from '@nexus/application/knowledge/operations';
import type { KnowledgeConflictError } from '@nexus/application/knowledge/errors';
import {
  KnowledgeNotFoundError,
  KnowledgeValidationError,
} from '@nexus/application/knowledge/errors';
import { KnowledgeEmbeddingBudgetError } from '@nexus/application/ports/knowledge';

const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const ADMISSION_ID = '00000000-0000-4000-8000-0000000000a1';

function route(capabilities: readonly string[]): Record<string, unknown> {
  return {
    provider: 'openrouter',
    model: 'anthropic/claude-haiku-5.5',
    capabilities,
    promptVersion: 'v1',
    maxOutputTokens: 800,
    pricing: { inputMicrousdPerToken: '1', outputMicrousdPerToken: '1' },
  };
}

function liveConfig(embedModel = LIVE_EMBEDDING_MODEL): Record<string, unknown> {
  return {
    revision: 'models-live-f86',
    mode: 'live',
    roles: {
      classify: route(['structured_json']),
      extract: route(['structured_json']),
      vision: route(['structured_json', 'vision']),
      embed: {
        ...route(['embedding']),
        model: embedModel,
        maxOutputTokens: 1,
        pricing: { inputMicrousdPerToken: '1', outputMicrousdPerToken: '0' },
      },
      analyse: route(['structured_json']),
      verify: route(['structured_json']),
      write: route(['structured_json']),
    },
    fallback: null,
  };
}

function inputHashFor(parts: readonly string[]): string {
  return createHash('sha256')
    .update(JSON.stringify({ kind: 'nexus.ui.execution.input.v1', parts }), 'utf8')
    .digest('hex');
}

function batchAdmission(
  input: { readonly rebuild?: boolean; readonly documentIds?: readonly string[] } = {},
  overrides: Partial<KnowledgeAdmissionRecord> = {},
): KnowledgeAdmissionRecord {
  return admission({
    inputHash: inputHashFor(
      knowledgeIndexAdmissionParts({
        rebuild: input.rebuild === true,
        documentIds: input.documentIds,
      }),
    ),
    ...overrides,
  });
}

function queryAdmission(
  input: { readonly query: string; readonly limit?: number } = { query: 'supplier delay' },
  overrides: Partial<KnowledgeAdmissionRecord> = {},
): KnowledgeAdmissionRecord {
  return admission({
    inputHash: inputHashFor(knowledgeQueryAdmissionParts(input)),
    ...overrides,
  });
}

function admission(overrides: Partial<KnowledgeAdmissionRecord> = {}): KnowledgeAdmissionRecord {
  const configContent = (overrides.config?.configContent ?? liveConfig()) as Record<
    string,
    unknown
  >;
  return {
    admissionId: ADMISSION_ID,
    sandboxId: SANDBOX_ID,
    operationKind: 'indexing',
    mode: 'live',
    state: 'admitted',
    maxMicrousd: '500000',
    inputHash: 'a'.repeat(64),
    provenance: 'explicit-live-admission',
    admittedAt: '2026-12-08T00:00:00.000Z',
    expiresAt: '2030-01-01T00:00:00.000Z',
    config: {
      revisionId: '00000000-0000-4000-8000-0000000000c1',
      configRevision: 'models-live-f86',
      configHash: 'b'.repeat(64),
      configContent,
      promptHashes: [],
      priceIdentity: 'pricing:f86',
      expiresAt: null,
    },
    ...overrides,
  };
}

function replayAdmission(): KnowledgeAdmissionRecord {
  return admission({
    mode: 'replay',
    maxMicrousd: '0',
    inputHash: inputHashFor(knowledgeIndexAdmissionParts({ rebuild: false })),
    config: {
      revisionId: null,
      configRevision: 'models-default-2026-11-26',
      configHash: 'c'.repeat(64),
      configContent: { revision: 'models-default-2026-11-26', roles: {} },
      promptHashes: [],
      priceIdentity: 'checked-in',
      expiresAt: null,
    },
  });
}

describe('F86 embedding identity derivation', () => {
  it('derives the live identity space from the pinned model', () => {
    expect(embeddingSpaceForModel(LIVE_EMBEDDING_MODEL)).toBe(LIVE_EMBEDDING_SPACE);
    const other = embeddingIdentityForModel('some/other-embed-model');
    expect(other.space).toBe('some-other-embed-model-1536-v1');
    expect(other).not.toEqual(embeddingIdentityForModel(LIVE_EMBEDDING_MODEL));
    expect(() => embeddingSpaceForModel('///')).toThrow(/index space/);
  });

  it('pins replay to its own deterministic space and live to the admitted route', () => {
    expect(knowledgeIndexIdentity(replayAdmission())).toEqual(REPLAY_INDEX_IDENTITY);
    expect(knowledgeIndexIdentity(admission())).toEqual(
      embeddingIdentityForModel(LIVE_EMBEDDING_MODEL),
    );
    const missingEmbed = admission({
      config: {
        revisionId: '00000000-0000-4000-8000-0000000000c1',
        configRevision: 'x',
        configHash: 'b'.repeat(64),
        configContent: {
          ...liveConfig(),
          revision: 'x',
          roles: {
            ...(liveConfig() as { roles: Record<string, unknown> }).roles,
            embed: { ...route(['embedding']), provider: 'replay' },
          },
        },
        promptHashes: [],
        priceIdentity: 'p',
        expiresAt: null,
      },
    });
    expect(() => knowledgeIndexIdentity(missingEmbed)).toThrow(
      /no OpenRouter embedding route/,
    );
  });

  it('builds the full immutable execution context from the admission', () => {
    const inputHash = 'd'.repeat(64);
    const context = knowledgeExecutionContext({
      admission: admission(),
      inputHash,
      provenance: 'explicit-index-rebuild',
    });
    expect(context).toMatchObject({
      admissionId: ADMISSION_ID,
      operationKind: 'indexing',
      mode: 'live',
      inputHash,
      maxMicrousd: '500000',
      provenance: 'explicit-index-rebuild',
    });
    expect(context.configContent).toEqual(liveConfig());
  });
});

describe('F86 replay embedding adapter', () => {
  it('is deterministic, fixed at 1536 dimensions and stays in the replay space', async () => {
    const embedder = new ReplayKnowledgeEmbedder();
    const [first] = await embedder.embed({
      texts: ['supplier delay'],
      budgetAccountId: 'account',
      workflowRunId: null,
    });
    const [second] = await embedder.embed({
      texts: ['supplier delay'],
      budgetAccountId: 'account',
      workflowRunId: null,
    });
    expect(first!.vector).toEqual(second!.vector);
    expect(first!.vector).toHaveLength(1536);
    expect(first!.space).toBe(REPLAY_EMBEDDING_SPACE);
    expect(first!.model).toBe(REPLAY_EMBEDDING_SPACE);
    expect(replayVectorForText('a')).not.toEqual(replayVectorForText('b'));
    const magnitude = Math.sqrt(
      first!.vector.reduce((total, value) => total + value * value, 0),
    );
    expect(magnitude).toBeCloseTo(1, 6);
  });
});

function publishedSourceStore(
  documents: Record<string, readonly string[]>,
): Pick<KnowledgeIndexBatchStore, 'publishedDocumentIds'> {
  return {
    async publishedDocumentIds(_sandboxId, requested) {
      const published = Object.keys(documents).sort();
      if (requested === undefined) {
        return { documentIds: published, missing: [] };
      }
      return {
        documentIds: [...new Set(requested)],
        missing: requested.filter((id) => !(id in documents)),
      };
    },
  };
}

function batchService(
  options: {
    readonly admission?: KnowledgeAdmissionRecord | null;
    readonly input?: { readonly rebuild?: boolean; readonly documentIds?: readonly string[] };
    readonly published?: Record<string, readonly string[]>;
    readonly createBatch?: KnowledgeIndexBatchStore['createBatch'];
  } = {},
): KnowledgeIndexBatchService {
  const store: KnowledgeIndexBatchStore = {
    async resolveActiveSandboxId() {
      return SANDBOX_ID;
    },
    async findAdmission() {
      return options.admission === undefined
        ? batchAdmission(options.input)
        : options.admission;
    },
    ...publishedSourceStore(options.published ?? { '00000000-0000-4000-8000-0000000000d1': ['chunk'] }),
    async latestBatch() {
      return null;
    },
    async createBatch(input) {
      if (options.createBatch) {
        return options.createBatch(input);
      }
      return {
        batch: {
          id: '00000000-0000-4000-8000-0000000000e1',
          sandboxId: input.sandboxId,
          admissionId: input.admission.admissionId,
          mode: input.admission.mode,
          state: 'queued',
          rebuild: input.rebuild,
          maxMicrousd: input.admission.maxMicrousd,
          identity: input.identity as KnowledgeIndexBatch['identity'],
          documentIds: [...input.documentIds],
          embeddedChunks: 0,
          activated: false,
          attemptCount: 0,
          maxAttempts: 3,
          errorClass: null,
          createdAt: '2026-12-08T00:00:00.000Z',
          updatedAt: '2026-12-08T00:00:00.000Z',
          finishedAt: null,
        },
        idempotent: false,
      };
    },
    async claimNext() {
      return null;
    },
    async prepareRebuild() {
      return 1;
    },
    async ensureBudgetAccount() {
      return 'account';
    },
    async heartbeat() {
      return true;
    },
    async recordProgress() {
      return true;
    },
    async complete() {
      return true;
    },
    async fail() {
      return undefined;
    },
  };
  return new KnowledgeIndexBatchService(store);
}

describe('F86 explicit indexing command', () => {
  it('queues a durable batch with the pinned identity and admitted maximum', async () => {
    const response = await batchService({ input: { rebuild: true } }).create({
      body: { admissionId: ADMISSION_ID, rebuild: true },
      idempotencyKey: 'f86-batch-1',
    });
    expect(response.batch.mode).toBe('live');
    expect(response.batch.identity).toEqual(
      embeddingIdentityForModel(LIVE_EMBEDDING_MODEL),
    );
    expect(response.batch.maxMicrousd).toBe('500000');
    expect(response.batch.rebuild).toBe(true);
  });

  it('rejects a missing admission, an unpublished selection and no published sources', async () => {
    await expect(
      batchService({ admission: null }).create({
        body: { admissionId: ADMISSION_ID },
        idempotencyKey: 'f86-batch-2',
      }),
    ).rejects.toBeInstanceOf(KnowledgeNotFoundError);
    await expect(
      batchService({
        input: { documentIds: ['00000000-0000-4000-8000-0000000000ff'] },
      }).create({
        body: {
          admissionId: ADMISSION_ID,
          documentIds: ['00000000-0000-4000-8000-0000000000ff'],
        },
        idempotencyKey: 'f86-batch-3',
      }),
    ).rejects.toBeInstanceOf(KnowledgeValidationError);
    await expect(
      batchService({ published: {} }).create({
        body: { admissionId: ADMISSION_ID },
        idempotencyKey: 'f86-batch-4',
      }),
    ).rejects.toMatchObject({
      code: 'NO_PUBLISHED_SOURCES',
    } satisfies Partial<KnowledgeConflictError>);
  });

  it('accepts a replay admission but never a non-indexing kind', async () => {
    const replay = await batchService({ admission: replayAdmission() }).create({
      body: { admissionId: ADMISSION_ID },
      idempotencyKey: 'f86-batch-5',
    });
    expect(replay.batch.mode).toBe('replay');
    expect(replay.batch.identity).toEqual(REPLAY_INDEX_IDENTITY);
    await expect(
      batchService({
        admission: { ...batchAdmission(), operationKind: 'assistant' },
      }).create({
        body: { admissionId: ADMISSION_ID },
        idempotencyKey: 'f86-batch-6',
      }),
    ).rejects.toBeInstanceOf(KnowledgeValidationError);
  });

  it('rejects a partial source selection for a full rebuild', async () => {
    await expect(
      batchService({
        input: {
          rebuild: true,
          documentIds: ['00000000-0000-4000-8000-0000000000d1'],
        },
      }).create({
        body: {
          admissionId: ADMISSION_ID,
          rebuild: true,
          documentIds: ['00000000-0000-4000-8000-0000000000d1'],
        },
        idempotencyKey: 'f86-batch-7',
      }),
    ).rejects.toThrow(/omit documentIds/);
  });
});

function memoryEmbeddingStore(
  chunks: EmbeddingChunk[],
  saved: Map<string, number[]>,
  identity = embeddingIdentityForModel(LIVE_EMBEDDING_MODEL),
  generation = 1,
): EmbeddingJobStore {
  let active = false;
  const state = () => ({
    sandboxId: SANDBOX_ID,
    activeGeneration: active ? generation : null,
    buildingGeneration: active ? null : generation,
    active: active ? identity : null,
    building: active ? null : identity,
  });
  return {
    async getState() {
      return state();
    },
    async startBuilding() {
      return state();
    },
    async activate() {
      active = true;
      return state();
    },
    async pendingChunks(input) {
      return chunks
        .filter((chunk) => !saved.has(`${input.generation}:${chunk.id}`))
        .slice(0, input.limit);
    },
    async countPending(input) {
      return chunks.filter((chunk) => !saved.has(`${input.generation}:${chunk.id}`)).length;
    },
    async saveEmbeddings(input) {
      for (const item of input.items) {
        saved.set(`${input.generation}:${item.chunkId}`, [...item.vector]);
      }
    },
  };
}

describe('F86 admitted batch runner', () => {
  it('embeds the selected sources, records progress and activates the generation', async () => {
    const chunks: EmbeddingChunk[] = [
      { id: 'chunk-a', text: 'alpha', contentSha256: 'a'.repeat(64) },
      { id: 'chunk-b', text: 'beta', contentSha256: 'b'.repeat(64) },
    ];
    const saved = new Map<string, number[]>();
    const store = memoryEmbeddingStore(chunks, saved);
    const progress: number[] = [];
    let completed: boolean | null = null;
    const claim: KnowledgeIndexBatchClaim = {
      batch: {
        id: '00000000-0000-4000-8000-0000000000e1',
        sandboxId: SANDBOX_ID,
        admissionId: ADMISSION_ID,
        mode: 'live',
        state: 'running',
        rebuild: false,
        maxMicrousd: '500000',
        identity: embeddingIdentityForModel(
          LIVE_EMBEDDING_MODEL,
        ) as KnowledgeIndexBatch['identity'],
        documentIds: [],
        embeddedChunks: 0,
        activated: false,
        attemptCount: 1,
        maxAttempts: 3,
        errorClass: null,
        createdAt: '2026-12-08T00:00:00.000Z',
        updatedAt: '2026-12-08T00:00:00.000Z',
        finishedAt: null,
      },
      executionContext: knowledgeExecutionContext({
        admission: admission(),
        inputHash: 'd'.repeat(64),
        provenance: 'explicit-index-batch',
      }),
    };
    const batchStore: KnowledgeIndexBatchStore = {
      async resolveActiveSandboxId() {
        return SANDBOX_ID;
      },
      async findAdmission() {
        return admission();
      },
      async publishedDocumentIds() {
        return { documentIds: [], missing: [] };
      },
      async latestBatch() {
        return null;
      },
      async createBatch() {
        throw new Error('unexpected createBatch');
      },
      async claimNext() {
        return claim;
      },
      async prepareRebuild() {
        throw new Error('unexpected prepareRebuild');
      },
      async ensureBudgetAccount() {
        return 'account';
      },
      async heartbeat() {
        return true;
      },
      async recordProgress(input) {
        progress.push(input.embeddedDelta);
        return true;
      },
      async complete(input) {
        completed = input.activated;
        return true;
      },
      async fail() {
        throw new Error('unexpected failure');
      },
    };
    const runner = new KnowledgeIndexBatchRunner({
      store: batchStore,
      vectorStore: store,
      embedderFor: async () => ({
        async embed(input) {
          return input.texts.map((text) => ({
            vector: replayVectorForText(text),
            space: claim.batch.identity.space,
            model: claim.batch.identity.model,
            dimensions: claim.batch.identity.dimensions,
          }));
        },
      }),
      ownerId: 'f86-runner',
      leaseMs: 60_000,
      heartbeatMs: 60_000,
      batchSize: 1,
    });
    expect(await runner.processNext()).toBe('succeeded');
    expect(saved.size).toBe(2);
    expect(progress).toEqual([1, 1]);
    expect(completed).toBe(true);
  });

  it('stops on a budget failure without saving vectors or activating', async () => {
    const saved = new Map<string, number[]>();
    const store = memoryEmbeddingStore(
      [{ id: 'chunk-a', text: 'alpha', contentSha256: 'a'.repeat(64) }],
      saved,
    );
    let failedClass: string | null = null;
    const claim: KnowledgeIndexBatchClaim = {
      batch: {
        id: '00000000-0000-4000-8000-0000000000e2',
        sandboxId: SANDBOX_ID,
        admissionId: ADMISSION_ID,
        mode: 'live',
        state: 'running',
        rebuild: false,
        maxMicrousd: '1',
        identity: embeddingIdentityForModel(
          LIVE_EMBEDDING_MODEL,
        ) as KnowledgeIndexBatch['identity'],
        documentIds: [],
        embeddedChunks: 0,
        activated: false,
        attemptCount: 1,
        maxAttempts: 3,
        errorClass: null,
        createdAt: '2026-12-08T00:00:00.000Z',
        updatedAt: '2026-12-08T00:00:00.000Z',
        finishedAt: null,
      },
      executionContext: knowledgeExecutionContext({
        admission: { ...admission(), maxMicrousd: '1' },
        inputHash: 'd'.repeat(64),
        provenance: 'explicit-index-batch',
      }),
    };
    const batchStore: KnowledgeIndexBatchStore = {
      async resolveActiveSandboxId() {
        return SANDBOX_ID;
      },
      async findAdmission() {
        return admission();
      },
      async publishedDocumentIds() {
        return { documentIds: [], missing: [] };
      },
      async latestBatch() {
        return null;
      },
      async createBatch() {
        throw new Error('unexpected createBatch');
      },
      async claimNext() {
        return claim;
      },
      async prepareRebuild() {
        throw new Error('unexpected prepareRebuild');
      },
      async ensureBudgetAccount() {
        return 'account';
      },
      async heartbeat() {
        return true;
      },
      async recordProgress() {
        return true;
      },
      async complete() {
        throw new Error('must not complete after a budget failure');
      },
      async fail(input) {
        failedClass = input.errorClass;
      },
    };
    const runner = new KnowledgeIndexBatchRunner({
      store: batchStore,
      vectorStore: store,
      embedderFor: async () => ({
        async embed() {
          throw new KnowledgeEmbeddingBudgetError();
        },
      }),
      ownerId: 'f86-runner',
      leaseMs: 60_000,
      heartbeatMs: 60_000,
      batchSize: 1,
    });
    expect(await runner.processNext()).toBe('failed');
    expect(failedClass).toBe('BUDGET_EXHAUSTED');
    expect(saved.size).toBe(0);
  });
});

function queryService(
  options: {
    readonly admission?: KnowledgeAdmissionRecord | null;
    readonly input?: { readonly query: string; readonly limit?: number };
  } = {},
): KnowledgeQueryJobService {
  const store: KnowledgeQueryJobStore = {
    async resolveActiveSandboxId() {
      return SANDBOX_ID;
    },
    async findAdmission() {
      return options.admission === undefined
        ? queryAdmission(options.input)
        : options.admission;
    },
    async createJob(input) {
      return {
        job: {
          id: '00000000-0000-4000-8000-0000000000e3',
          sandboxId: input.sandboxId,
          admissionId: input.admission.admissionId,
          mode: input.admission.mode,
          state: 'queued',
          limit: input.limit,
          result: null,
          errorClass: null,
          attemptCount: 0,
          maxAttempts: 3,
          createdAt: '2026-12-08T00:00:00.000Z',
          updatedAt: '2026-12-08T00:00:00.000Z',
          finishedAt: null,
        },
        idempotent: false,
      };
    },
    async getJob() {
      return null;
    },
    async claimNext() {
      return null;
    },
    async ensureBudgetAccount() {
      return 'account';
    },
    async heartbeat() {
      return true;
    },
    async complete() {
      return true;
    },
    async fail() {
      return undefined;
    },
  };
  return new KnowledgeQueryJobService(store);
}

describe('F86 admitted hybrid query jobs', () => {
  it('queues a query only from an explicit indexing admission', async () => {
    const response = await queryService().create({
      body: { admissionId: ADMISSION_ID, query: 'supplier delay' },
      idempotencyKey: 'f86-query-1',
    });
    expect(response.job.mode).toBe('live');
    expect(response.job.limit).toBe(6);
    await expect(
      queryService({ admission: null }).create({
        body: { admissionId: ADMISSION_ID, query: 'supplier delay' },
        idempotencyKey: 'f86-query-2',
      }),
    ).rejects.toBeInstanceOf(KnowledgeNotFoundError);
    await expect(
      queryService().create({
        body: { admissionId: ADMISSION_ID, query: '   ' },
        idempotencyKey: 'f86-query-3',
      }),
    ).rejects.toBeInstanceOf(KnowledgeValidationError);
  });

  it('reports an honest fallback reason when the pinned embedding fails', async () => {
    const record: KnowledgeQueryJobRecord = {
      job: {
        id: '00000000-0000-4000-8000-0000000000e4',
        sandboxId: SANDBOX_ID,
        admissionId: ADMISSION_ID,
        mode: 'live',
        state: 'running',
        limit: 6,
        result: null,
        errorClass: null,
        attemptCount: 1,
        maxAttempts: 3,
        createdAt: '2026-12-08T00:00:00.000Z',
        updatedAt: '2026-12-08T00:00:00.000Z',
        finishedAt: null,
      },
      maxMicrousd: '500000',
      query: 'supplier delay',
      policyId: null,
      kind: null,
      effectiveAt: null,
      executionContext: knowledgeExecutionContext({
        admission: admission(),
        inputHash: 'd'.repeat(64),
        provenance: 'explicit-hybrid-query',
      }),
    };
    const observed: { value: { readonly fallbackReason?: string | null | undefined } | null } = {
      value: null,
    };
    const store: KnowledgeQueryJobStore = {
      async resolveActiveSandboxId() {
        return SANDBOX_ID;
      },
      async findAdmission() {
        return admission();
      },
      async createJob() {
        throw new Error('unexpected createJob');
      },
      async getJob() {
        return null;
      },
      async claimNext() {
        return record;
      },
      async ensureBudgetAccount() {
        return 'account';
      },
      async heartbeat() {
        return true;
      },
      async complete(input) {
        observed.value = input.result;
        return true;
      },
      async fail() {
        throw new Error('unexpected failure');
      },
    };
    const storeHybrid = {
      async currentRetrievalGeneration() {
        return 1;
      },
      async activeIndexState() {
        return {
          generation: 1,
          ...embeddingIdentityForModel(LIVE_EMBEDDING_MODEL),
        };
      },
      async searchFts() {
        return [];
      },
      async searchVector() {
        return [];
      },
      async visibleChunkIds(input: { readonly ids: readonly string[] }) {
        return [...input.ids];
      },
    };
    const runner = new KnowledgeQueryJobRunner({
      store,
      vectorStore: storeHybrid,
      embedderFor: async () => ({
        async embed() {
          throw new Error('provider unavailable');
        },
      }),
      cache: new InMemoryRetrievalCache(),
      ownerId: 'f86-runner',
      leaseMs: 60_000,
      heartbeatMs: 60_000,
    });
    expect(await runner.processNext()).toBe('succeeded');
    expect(observed.value).toMatchObject({ mode: 'lexical' });
    expect(observed.value?.fallbackReason ?? '').toContain('embedding-unavailable');
  });
});

describe('F86 partial source selection activation', () => {
  it('never activates a generation while unselected published chunks remain pending', async () => {
    const identity = embeddingIdentityForModel(LIVE_EMBEDDING_MODEL);
    const saved: string[] = [];
    const store: EmbeddingJobStore = {
      async getState() {
        return {
          sandboxId: SANDBOX_ID,
          activeGeneration: null,
          buildingGeneration: 1,
          active: null,
          building: identity,
        };
      },
      async startBuilding() {
        throw new Error('unexpected startBuilding');
      },
      async activate() {
        throw new Error('must not activate an incomplete generation');
      },
      async pendingChunks() {
        return [{ id: 'chunk-a', text: 'alpha', contentSha256: 'a'.repeat(64) }];
      },
      async countPending() {
        return 2;
      },
      async saveEmbeddings(input) {
        saved.push(...input.items.map((item) => item.chunkId));
      },
    };
    const service = new EmbeddingJobService(store, {
      async embed() {
        return [
          {
            vector: replayVectorForText('alpha'),
            space: identity.space,
            model: identity.model,
            dimensions: identity.dimensions,
          },
        ];
      },
    });
    const result = await service.processBatch({
      sandboxId: SANDBOX_ID,
      identity,
      budgetAccountId: 'account',
      workflowRunId: null,
      batchSize: 10,
      documentIds: ['00000000-0000-4000-8000-0000000000d1'],
    });
    expect(result).toEqual({ kind: 'embedded', embedded: 1, activated: false });
    expect(saved).toEqual(['chunk-a']);
  });

  it('activates only when the unfiltered generation has no pending chunk', async () => {
    const identity = embeddingIdentityForModel(LIVE_EMBEDDING_MODEL);
    const store: EmbeddingJobStore = {
      async getState() {
        return {
          sandboxId: SANDBOX_ID,
          activeGeneration: null,
          buildingGeneration: 1,
          active: null,
          building: identity,
        };
      },
      async startBuilding() {
        throw new Error('unexpected startBuilding');
      },
      async activate() {
        return {
          sandboxId: SANDBOX_ID,
          activeGeneration: 1,
          buildingGeneration: null,
          active: identity,
          building: null,
        };
      },
      async pendingChunks() {
        return [{ id: 'chunk-a', text: 'alpha', contentSha256: 'a'.repeat(64) }];
      },
      async countPending() {
        return 0;
      },
      async saveEmbeddings() {
        return undefined;
      },
    };
    const service = new EmbeddingJobService(store, {
      async embed() {
        return [
          {
            vector: replayVectorForText('alpha'),
            space: identity.space,
            model: identity.model,
            dimensions: identity.dimensions,
          },
        ];
      },
    });
    const result = await service.processBatch({
      sandboxId: SANDBOX_ID,
      identity,
      budgetAccountId: 'account',
      workflowRunId: null,
      batchSize: 10,
      documentIds: ['00000000-0000-4000-8000-0000000000d1'],
    });
    expect(result).toEqual({ kind: 'embedded', embedded: 1, activated: true });
  });
});

describe('F86 admitted rebuild semantics', () => {
  it('starts and fills a fresh generation instead of topping up the active one', async () => {
    const chunks: EmbeddingChunk[] = [
      { id: 'chunk-a', text: 'alpha', contentSha256: 'a'.repeat(64) },
      { id: 'chunk-b', text: 'beta', contentSha256: 'b'.repeat(64) },
    ];
    const saved = new Map<string, number[]>();
    const store = memoryEmbeddingStore(
      chunks,
      saved,
      embeddingIdentityForModel(LIVE_EMBEDDING_MODEL),
      2,
    );
    let prepared = 0;
    let completed: boolean | null = null;
    const claim: KnowledgeIndexBatchClaim = {
      batch: {
        id: '00000000-0000-4000-8000-0000000000e5',
        sandboxId: SANDBOX_ID,
        admissionId: ADMISSION_ID,
        mode: 'live',
        state: 'running',
        rebuild: true,
        maxMicrousd: '500000',
        identity: embeddingIdentityForModel(
          LIVE_EMBEDDING_MODEL,
        ) as KnowledgeIndexBatch['identity'],
        documentIds: [],
        embeddedChunks: 0,
        activated: false,
        attemptCount: 1,
        maxAttempts: 3,
        errorClass: null,
        createdAt: '2026-12-08T00:00:00.000Z',
        updatedAt: '2026-12-08T00:00:00.000Z',
        finishedAt: null,
      },
      executionContext: knowledgeExecutionContext({
        admission: admission(),
        inputHash: 'd'.repeat(64),
        provenance: 'explicit-index-rebuild',
      }),
    };
    const batchStore: KnowledgeIndexBatchStore = {
      async resolveActiveSandboxId() {
        return SANDBOX_ID;
      },
      async findAdmission() {
        return admission();
      },
      async publishedDocumentIds() {
        return { documentIds: [], missing: [] };
      },
      async latestBatch() {
        return null;
      },
      async createBatch() {
        throw new Error('unexpected createBatch');
      },
      async claimNext() {
        return claim;
      },
      async prepareRebuild() {
        prepared += 1;
        return 2;
      },
      async ensureBudgetAccount() {
        return 'account';
      },
      async heartbeat() {
        return true;
      },
      async recordProgress() {
        return true;
      },
      async complete(input) {
        completed = input.activated;
        return true;
      },
      async fail() {
        throw new Error('unexpected failure');
      },
    };
    const runner = new KnowledgeIndexBatchRunner({
      store: batchStore,
      vectorStore: store,
      embedderFor: async () => ({
        async embed(input) {
          return input.texts.map((text) => ({
            vector: replayVectorForText(text),
            space: claim.batch.identity.space,
            model: claim.batch.identity.model,
            dimensions: claim.batch.identity.dimensions,
          }));
        },
      }),
      ownerId: 'f86-runner',
      leaseMs: 60_000,
      heartbeatMs: 60_000,
      batchSize: 10,
    });
    expect(await runner.processNext()).toBe('succeeded');
    expect(prepared).toBe(1);
    expect(completed).toBe(true);
    expect([...saved.keys()]).toEqual(['2:chunk-a', '2:chunk-b']);
  });
});
