import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Client, Pool as PgPoolType } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  HybridKnowledgeRetriever,
  InMemoryRetrievalCache,
  reciprocalRankFusion,
  type KnowledgeHybridStore,
} from '@nexus/application/knowledge/hybrid-retriever';
import {
  IndexGenerationManager,
  REPLAY_EMBEDDING_SPACE,
  type IndexState,
} from '@nexus/application/knowledge/index-generation';
import {
  EmbeddingJobService,
  type EmbeddingChunk,
  type EmbeddingJobStore,
} from '@nexus/application/knowledge/embedding-jobs';
import {
  KnowledgeEmbeddingBudgetError,
  type KnowledgeEmbeddingProvider,
} from '@nexus/application/ports/knowledge';
import { OpenRouterEmbeddingsClient } from '@nexus/ai/openrouter';
import { createNexusDb } from '@nexus/db/connection';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createKnowledgeVectorStore } from '@nexus/db/repositories/knowledge-vectors';
import {
  evaluateFixture,
  uuid,
} from '../../tools/lib/retrieval-fixture.mjs';

const { Client: PgClient, Pool: PgPool } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_SANDBOX_ID = '00000000-0000-4000-8000-000000000099';
const DIMENSIONS = 1536;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run through pnpm test:integration F27`);
  }
  return value;
}

function vectorWith(topic: number): number[] {
  const vector = new Array(DIMENSIONS).fill(0);
  vector[topic] = 1;
  return vector;
}

function row(
  id: string,
  score: number,
  text = `chunk ${id}`,
): {
  id: string;
  documentVersionId: string;
  policyBundleVersion: null;
  text: string;
  locator: {
    sourcePath: string;
    headingPath: string[];
    startOffset: number;
    endOffset: number;
  };
  score: number;
  evidenceId: string;
} {
  return {
    id,
    documentVersionId: uuid(1),
    policyBundleVersion: null,
    text,
    locator: {
      sourcePath: 'fixtures/knowledge/retrieval-v1.md',
      headingPath: [],
      startOffset: 0,
      endOffset: [...text].length,
    },
    score,
    evidenceId: uuid(2),
  };
}

function lexicalStore(rows: ReturnType<typeof row>[], generation = 1): KnowledgeHybridStore & {
  generation: number;
  calls: number;
} {
  return {
    generation,
    calls: 0,
    async currentRetrievalGeneration() {
      return this.generation;
    },
    async activeIndexState() {
      return {
        generation: 1,
        space: REPLAY_EMBEDDING_SPACE,
        model: REPLAY_EMBEDDING_SPACE,
        dimensions: DIMENSIONS,
      };
    },
    async searchFts() {
      this.calls += 1;
      return rows;
    },
    async searchVector() {
      return [];
    },
    async visibleChunkIds(input) {
      return [...input.ids];
    },
  };
}

function replayEmbedder(): KnowledgeEmbeddingProvider {
  return {
    async embed() {
      return [
        {
          vector: vectorWith(0),
          space: REPLAY_EMBEDDING_SPACE,
          model: REPLAY_EMBEDDING_SPACE,
          dimensions: DIMENSIONS,
        },
      ];
    },
  };
}

describe('F27 hybrid retrieval, index generations and embedding jobs', () => {
  it('improves recall/MRR over lexical-only on the labeled synonym fixtures', async () => {
    const result = await evaluateFixture(root, 'retrieval-v1');
    expect(result.dataset.queries.length).toBeGreaterThan(0);
    expect(result.hybridMetrics.recallAt6).toBeGreaterThanOrEqual(
      result.lexicalMetrics.recallAt6,
    );
    expect(result.hybridMetrics.mrr).toBeGreaterThanOrEqual(
      result.lexicalMetrics.mrr,
    );
    const synonymIndex = result.dataset.queries.findIndex(
      (query: { id: string }) => query.id === 'q-synonym',
    );
    const lexicalIds = result.lexicalResults[synonymIndex]!.chunks.map(
      (chunk: { id: string }) => chunk.id,
    );
    const hybridIds = result.hybridResults[synonymIndex]!.chunks.map(
      (chunk: { id: string }) => chunk.id,
    );
    expect(lexicalIds).not.toContain('chunk-supply');
    expect(hybridIds[0]).toBe('chunk-supply');
    expect(result.hybridResults[synonymIndex]!.mode).toBe('hybrid');
  });

  it('uses stable RRF order and breaks ties by chunk id', () => {
    const fused = reciprocalRankFusion(
      [row('b', 1), row('a', 0.9)],
      [row('b', 0.8), row('c', 0.7)],
      6,
    );
    expect(fused.map((entry) => entry.row.id)).toEqual(['b', 'a', 'c']);
    const tie = reciprocalRankFusion(
      [row('z', 1), row('a', 1)],
      [row('a', 1), row('z', 1)],
      6,
    );
    expect(tie.map((entry) => entry.row.id)).toEqual(['a', 'z']);
  });

  it('returns an honest lexical result when the embedding budget is exhausted', async () => {
    const store = lexicalStore([row('a', 1)]);
    const retriever = new HybridKnowledgeRetriever(
      store,
      {
        async embed() {
          throw new KnowledgeEmbeddingBudgetError();
        },
      },
      null,
    );
    const outcome = await retriever.search({
      sandboxId: SANDBOX_ID,
      query: 'supplier delay',
      budgetAccountId: uuid(900),
    });
    expect(outcome.mode).toBe('lexical');
    expect(outcome.chunks.map((chunk) => chunk.id)).toEqual(['a']);
  });

  it('rejects a stale or mixed embedding identity instead of mixing vectors', async () => {
    const store = lexicalStore([row('a', 1)]);
    const retriever = new HybridKnowledgeRetriever(
      store,
      {
        async embed() {
          return [
            {
              vector: [1, 2, 3],
              space: 'other-space',
              model: 'other-model',
              dimensions: 3,
            },
          ];
        },
      },
      null,
    );
    const outcome = await retriever.search({
      sandboxId: SANDBOX_ID,
      query: 'supplier delay',
      budgetAccountId: uuid(900),
    });
    expect(outcome.mode).toBe('lexical');
    expect(store.calls).toBe(1);
  });

  it('invalidates the exact cache key when the retrieval generation changes', async () => {
    const store = lexicalStore([row('a', 1)]);
    const cache = new InMemoryRetrievalCache();
    const retriever = new HybridKnowledgeRetriever(store, replayEmbedder(), cache);
    const first = await retriever.search({
      sandboxId: SANDBOX_ID,
      query: 'purchase order price',
      effectiveAt: '2026-11-02T09:00:00.000Z',
      budgetAccountId: uuid(900),
    });
    expect(first.chunks.map((chunk) => chunk.id)).toEqual(['a']);
    await retriever.search({
      sandboxId: SANDBOX_ID,
      query: 'purchase order price',
      effectiveAt: '2026-11-02T09:00:00.000Z',
      budgetAccountId: uuid(900),
    });
    expect(store.calls).toBe(1);
    store.generation = 2;
    store.searchFts = async () => {
      store.calls += 1;
      return [row('b', 1)];
    };
    const afterPublish = await retriever.search({
      sandboxId: SANDBOX_ID,
      query: 'purchase order price',
      effectiveAt: '2026-11-02T09:00:00.000Z',
      budgetAccountId: uuid(900),
    });
    expect(afterPublish.chunks.map((chunk) => chunk.id)).toEqual(['b']);
    expect(store.calls).toBe(2);
  });

  it('serves a cache hit when effectiveAt is omitted and issues a fresh queryId', async () => {
    const store = lexicalStore([row('a', 1)]);
    const cache = new InMemoryRetrievalCache();
    const retriever = new HybridKnowledgeRetriever(store, replayEmbedder(), cache);
    const first = await retriever.search({
      sandboxId: SANDBOX_ID,
      query: 'purchase order price',
      budgetAccountId: uuid(900),
    });
    const second = await retriever.search({
      sandboxId: SANDBOX_ID,
      query: 'purchase order price',
      budgetAccountId: uuid(900),
    });
    expect(store.calls).toBe(1);
    expect(second.chunks.map((chunk) => chunk.id)).toEqual(['a']);
    expect(second.queryId).not.toBe(first.queryId);
  });

  it('starts a new index generation for a changed identity and keeps the old vectors', async () => {
    const state: {
      current: IndexState | null;
      vectors: Map<string, number[]>;
    } = { current: null, vectors: new Map() };
    const store = {
      async getState() {
        return state.current;
      },
      async startBuilding(input: {
        sandboxId: string;
        generation: number;
        identity: { space: string; model: string; dimensions: number };
      }) {
        if (!state.current) {
          state.current = {
            sandboxId: input.sandboxId,
            activeGeneration: null,
            buildingGeneration: input.generation,
            active: null,
            building: input.identity,
          };
          return state.current;
        }
        state.current = {
          ...state.current,
          buildingGeneration: input.generation,
          building: input.identity,
        };
        return state.current;
      },
      async activate(input: { sandboxId: string; generation: number }) {
        if (!state.current || state.current.buildingGeneration !== input.generation) {
          return null;
        }
        state.current = {
          ...state.current,
          activeGeneration: input.generation,
          buildingGeneration: null,
          active: state.current.building ?? state.current.active,
          building: null,
        };
        return state.current;
      },
    };
    const manager = new IndexGenerationManager(store);
    const first = await manager.ensure(SANDBOX_ID, {
      space: REPLAY_EMBEDDING_SPACE,
      model: REPLAY_EMBEDDING_SPACE,
      dimensions: DIMENSIONS,
    });
    expect(first.activeGeneration).toBeNull();
    expect(first.buildingGeneration).toBe(1);
    expect(first.active).toBeNull();
    const firstActivated = await manager.activate(SANDBOX_ID, 1);
    expect(firstActivated.activeGeneration).toBe(1);
    expect(firstActivated.buildingGeneration).toBeNull();
    expect(firstActivated.active?.space).toBe(REPLAY_EMBEDDING_SPACE);
    const second = await manager.ensure(SANDBOX_ID, {
      space: 'live-space',
      model: 'live-model',
      dimensions: DIMENSIONS,
    });
    expect(second.buildingGeneration).toBe(2);
    expect(second.active?.space).toBe(REPLAY_EMBEDDING_SPACE);
    state.vectors.set('old-generation', vectorWith(0));
    const activated = await manager.activate(SANDBOX_ID, 2);
    expect(activated.activeGeneration).toBe(2);
    expect(activated.active?.space).toBe('live-space');
    expect(state.vectors.get('old-generation')).toEqual(vectorWith(0));
  });

  it('builds and activates an embedding generation without a budget charge on exhaustion', async () => {
    const chunks: EmbeddingChunk[] = [
      { id: 'chunk-a', text: 'alpha', contentSha256: 'a'.repeat(64) },
      { id: 'chunk-b', text: 'beta', contentSha256: 'b'.repeat(64) },
    ];
    const saved = new Map<string, number[]>();
    let building: number | null = 1;
    let active: number | null = null;
    const store: EmbeddingJobStore = {
      async getState() {
        return {
          sandboxId: SANDBOX_ID,
          activeGeneration: active,
          buildingGeneration: building,
          active:
            active === null
              ? null
              : {
                  space: REPLAY_EMBEDDING_SPACE,
                  model: REPLAY_EMBEDDING_SPACE,
                  dimensions: DIMENSIONS,
                },
          building: {
            space: REPLAY_EMBEDDING_SPACE,
            model: REPLAY_EMBEDDING_SPACE,
            dimensions: DIMENSIONS,
          },
        };
      },
      async startBuilding() {
        throw new Error('unexpected startBuilding');
      },
      async activate() {
        active = 1;
        building = null;
        return this.getState(SANDBOX_ID);
      },
      async pendingChunks(input) {
        return chunks.filter((chunk) => !saved.has(`${input.generation}:${chunk.id}`));
      },
      async countPending(input) {
        return chunks.filter((chunk) => !saved.has(`${input.generation}:${chunk.id}`))
          .length;
      },
      async saveEmbeddings(input) {
        for (const item of input.items) {
          saved.set(`${input.generation}:${item.chunkId}`, [...item.vector]);
        }
      },
    };
    const embedder: KnowledgeEmbeddingProvider = {
      async embed(input) {
        return input.texts.map((_, index) => ({
          vector: vectorWith(index),
          space: REPLAY_EMBEDDING_SPACE,
          model: REPLAY_EMBEDDING_SPACE,
          dimensions: DIMENSIONS,
        }));
      },
    };
    const service = new EmbeddingJobService(store, embedder);
    const result = await service.processBatch({
      sandboxId: SANDBOX_ID,
      identity: {
        space: REPLAY_EMBEDDING_SPACE,
        model: REPLAY_EMBEDDING_SPACE,
        dimensions: DIMENSIONS,
      },
      budgetAccountId: uuid(900),
      workflowRunId: null,
      batchSize: 10,
    });
    expect(result).toMatchObject({ kind: 'embedded', embedded: 2, activated: true });
    expect(saved.size).toBe(2);
    expect(active).toBe(1);
    expect(building).toBeNull();

    const budgetStore: EmbeddingJobStore = {
      ...store,
      async getState() {
        return {
          sandboxId: SANDBOX_ID,
          activeGeneration: 2,
          buildingGeneration: 3,
          active: {
            space: REPLAY_EMBEDDING_SPACE,
            model: REPLAY_EMBEDDING_SPACE,
            dimensions: DIMENSIONS,
          },
          building: {
            space: 'new-space',
            model: 'new-model',
            dimensions: DIMENSIONS,
          },
        };
      },
      async pendingChunks() {
        return chunks;
      },
      async countPending() {
        return chunks.length;
      },
      async saveEmbeddings() {
        throw new Error('must not save after a budget failure');
      },
      async activate() {
        throw new Error('must not activate after a budget failure');
      },
    };
    const budgetService = new EmbeddingJobService(budgetStore, {
      async embed() {
        throw new KnowledgeEmbeddingBudgetError();
      },
    });
    const budgetResult = await budgetService.processBatch({
      sandboxId: SANDBOX_ID,
      identity: {
        space: 'new-space',
        model: 'new-model',
        dimensions: DIMENSIONS,
      },
      budgetAccountId: uuid(900),
      workflowRunId: null,
      batchSize: 10,
    });
    expect(budgetResult).toEqual({ kind: 'budget_exhausted', embedded: 0 });
  });

  it('returns identity_mismatch for a wrong-length vector instead of throwing', async () => {
    const saved: string[] = [];
    const store: EmbeddingJobStore = {
      async getState() {
        return {
          sandboxId: SANDBOX_ID,
          activeGeneration: null,
          buildingGeneration: 1,
          active: null,
          building: {
            space: REPLAY_EMBEDDING_SPACE,
            model: REPLAY_EMBEDDING_SPACE,
            dimensions: DIMENSIONS,
          },
        };
      },
      async startBuilding() {
        throw new Error('unexpected startBuilding');
      },
      async activate() {
        throw new Error('must not activate a malformed generation');
      },
      async pendingChunks() {
        return [{ id: 'chunk-a', text: 'alpha', contentSha256: 'a'.repeat(64) }];
      },
      async countPending() {
        return 1;
      },
      async saveEmbeddings() {
        saved.push('saved');
      },
    };
    const service = new EmbeddingJobService(store, {
      async embed() {
        return [
          {
            vector: [1, 2, 3],
            space: REPLAY_EMBEDDING_SPACE,
            model: REPLAY_EMBEDDING_SPACE,
            dimensions: DIMENSIONS,
          },
        ];
      },
    });
    const result = await service.processBatch({
      sandboxId: SANDBOX_ID,
      identity: {
        space: REPLAY_EMBEDDING_SPACE,
        model: REPLAY_EMBEDDING_SPACE,
        dimensions: DIMENSIONS,
      },
      budgetAccountId: uuid(900),
      workflowRunId: null,
      batchSize: 10,
    });
    expect(result).toMatchObject({ kind: 'identity_mismatch' });
    expect(saved).toHaveLength(0);
  });

  it('calls a fake embeddings endpoint and rejects a wrong dimension', async () => {
    let handler: (response: ServerResponse) => void = () => {
      throw new Error('unset');
    };
    const server = createServer((_request, response) => handler(response));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address() as AddressInfo;
    const client = new OpenRouterEmbeddingsClient({
      baseUrl: `http://127.0.0.1:${address.port}/api/v1`,
      apiKey: 'f27-test',
      timeoutMs: 5_000,
      providerConstraint: 'azure',
      model: 'openai/text-embedding-3-small',
      dimensions: 3,
      maxPromptPriceUsdPerMillion: '0.02',
    });
    try {
      handler = (response) => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            data: [{ embedding: [0.1, 0.2, 0.3] }],
            usage: { prompt_tokens: 3, cost: 0.000001 },
          }),
        );
      };
      const result = await client.embed({ texts: ['hello'] });
      expect(result.vectors).toEqual([[0.1, 0.2, 0.3]]);
      expect(result.inputTokens).toBe(3);
      expect(result.actualCostMicrousd).toBe('1');

      handler = (response) => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ data: [{ embedding: [0.1, 0.2] }] }));
      };
      await expect(client.embed({ texts: ['hello'] })).rejects.toMatchObject({
        code: 'UNAVAILABLE',
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('F27 vector store filters', () => {
  let superuser: Client;
  let apiPool: PgPoolType;
  let apiDb: ReturnType<typeof createNexusDb>;
  let workerPool: PgPoolType;
  let workerDb: ReturnType<typeof createNexusDb>;

  beforeAll(async () => {
    superuser = new PgClient({
      host: requiredEnv('NEXUS_TEST_PG_HOST'),
      port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
      database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
      user: requiredEnv('NEXUS_TEST_SUPERUSER_USER'),
      password: requiredEnv('NEXUS_TEST_SUPERUSER_PASSWORD'),
      connectionTimeoutMillis: 5000,
    });
    const migrator = new PgClient({
      host: requiredEnv('NEXUS_TEST_PG_HOST'),
      port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
      database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
      user: requiredEnv('NEXUS_TEST_NEXUS_MIGRATOR_USER'),
      password: requiredEnv('NEXUS_TEST_NEXUS_MIGRATOR_PASSWORD'),
      connectionTimeoutMillis: 5000,
    });
    await superuser.connect();
    await migrator.connect();
    try {
      await applyMigrations(migrator, {
        schema: 'nexus',
        migrations: loadMigrations(path.join(root, 'packages/db/migrations')),
      });
    } finally {
      await migrator.end();
    }
    apiPool = new PgPool({
      host: requiredEnv('NEXUS_TEST_PG_HOST'),
      port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
      database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
      user: requiredEnv('NEXUS_TEST_NEXUS_API_USER'),
      password: requiredEnv('NEXUS_TEST_NEXUS_API_PASSWORD'),
      max: 2,
    });
    apiDb = createNexusDb(apiPool);
    workerPool = new PgPool({
      host: requiredEnv('NEXUS_TEST_PG_HOST'),
      port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
      database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
      user: requiredEnv('NEXUS_TEST_NEXUS_WORKER_USER'),
      password: requiredEnv('NEXUS_TEST_NEXUS_WORKER_PASSWORD'),
      max: 2,
    });
    workerDb = createNexusDb(workerPool);
  }, 120_000);

  afterAll(async () => {
    await workerPool?.end();
    await apiPool?.end();
    await superuser?.end();
  });

  beforeEach(async () => {
    await superuser.query(
      `TRUNCATE TABLE
         nexus.knowledge_chunk_embeddings,
         nexus.knowledge_index_state,
         nexus.knowledge_chunks,
         nexus.knowledge_versions,
         nexus.knowledge_documents,
         nexus.knowledge_retrieval_state,
         nexus.evidence
       CASCADE`,
    );
  });

  async function seedChunk(input: {
    sandboxId: string;
    text: string;
    state: 'published' | 'withdrawn';
  }): Promise<{ chunkId: string; versionId: string }> {
    const documentId = randomUUID();
    const versionId = randomUUID();
    const chunkId = randomUUID();
    const evidenceId = randomUUID();
    await superuser.query(
      `INSERT INTO nexus.knowledge_documents
         (id, sandbox_id, kind, policy_id, source_path, created_at)
       VALUES ($1, $2, 'informational', NULL, $3, clock_timestamp())`,
      [documentId, input.sandboxId, 'fixtures/knowledge/retrieval-v1.md'],
    );
    await superuser.query(
      `INSERT INTO nexus.knowledge_versions
         (id, sandbox_id, document_id, version_no, state, content_sha256,
          policy_bundle_version, policy_content_hash, effective_from,
          effective_until, published_at, withdrawn_at, source_path, char_count,
          chunk_count, created_at, updated_at)
       VALUES ($1, $2, $3, 1, $4, $5, NULL, NULL, '2026-01-01T00:00:00Z',
               $6, '2026-01-01T00:00:00Z', $7, $8, $9, 1, clock_timestamp(),
               clock_timestamp())`,
      [
        versionId,
        input.sandboxId,
        documentId,
        input.state,
        'a'.repeat(64),
        input.state === 'withdrawn' ? '2026-06-01T00:00:00Z' : null,
        input.state === 'withdrawn' ? '2026-06-01T00:00:00Z' : null,
        'fixtures/knowledge/retrieval-v1.md',
        [...input.text].length,
      ],
    );
    await superuser.query(
      `INSERT INTO nexus.evidence (
         id, sandbox_id, case_id, kind, source_status, source_system, source_type,
         source_id, source_version, source_sandbox_id, content_hash, locator,
         captured_facts, missing_reason, captured_at
       ) VALUES ($1, $2, NULL, 'knowledge_chunk', 'available', 'nexus',
                 'knowledge_chunk', $3, 1, $2, $4, $5::jsonb, $6::jsonb, NULL,
                 clock_timestamp())`,
      [
        evidenceId,
        input.sandboxId,
        chunkId,
        'b'.repeat(64),
        JSON.stringify({
          documentVersionId: versionId,
          page: null,
          startOffset: 0,
          endOffset: [...input.text].length,
        }),
        JSON.stringify({ text: input.text }),
      ],
    );
    await superuser.query(
      `INSERT INTO nexus.knowledge_chunks (
         id, sandbox_id, document_version_id, chunk_index, heading_path, text,
         char_count, token_count, locator, content_sha256, evidence_id, created_at
       ) VALUES ($1, $2, $3, 0, '[]'::jsonb, $4, $5, 3, $6::jsonb, $7, $8,
                 clock_timestamp())`,
      [
        chunkId,
        input.sandboxId,
        versionId,
        input.text,
        [...input.text].length,
        JSON.stringify({
          sourcePath: 'fixtures/knowledge/retrieval-v1.md',
          headingPath: [],
          startOffset: 0,
          endOffset: [...input.text].length,
        }),
        'c'.repeat(64),
        evidenceId,
      ],
    );
    return { chunkId, versionId };
  }

  it('excludes withdrawn and cross-sandbox chunks from FTS and vector search', async () => {
    await superuser.query(
      `INSERT INTO nexus.sandboxes
         (id, name, status, business_effective_at, version, created_at, updated_at)
       VALUES ($1, 'F27 foreign sandbox', 'active', '2026-11-02T09:00:00Z', 1,
               clock_timestamp(), clock_timestamp())
       ON CONFLICT (id) DO NOTHING`,
      [OTHER_SANDBOX_ID],
    );
    const primary = await seedChunk({
      sandboxId: SANDBOX_ID,
      text: 'supplier delay guidance unique primary',
      state: 'published',
    });
    const withdrawn = await seedChunk({
      sandboxId: SANDBOX_ID,
      text: 'supplier delay guidance unique withdrawn',
      state: 'withdrawn',
    });
    const foreign = await seedChunk({
      sandboxId: OTHER_SANDBOX_ID,
      text: 'supplier delay guidance unique foreign',
      state: 'published',
    });
    await superuser.query(
      `INSERT INTO nexus.knowledge_index_state
         (sandbox_id, active_generation, active_space, active_model,
          active_dimensions, building_generation, updated_at)
       VALUES ($1, 1, $2, $2, 1536, NULL, clock_timestamp())
       ON CONFLICT (sandbox_id) DO UPDATE SET
         active_generation = 1, active_space = EXCLUDED.active_space,
         active_model = EXCLUDED.active_model, active_dimensions = 1536,
         building_generation = NULL, building_space = NULL,
         building_model = NULL, building_dimensions = NULL,
         updated_at = clock_timestamp()`,
      [SANDBOX_ID, REPLAY_EMBEDDING_SPACE],
    );
    const vector = `[${vectorWith(0).join(',')}]`;
    for (const chunk of [primary, withdrawn, foreign]) {
      await superuser.query(
        `INSERT INTO nexus.knowledge_chunk_embeddings (
           id, sandbox_id, chunk_id, index_generation, space, model, dimensions,
           embedding, content_sha256, created_at
         ) VALUES ($1, $2, $3, 1, $4, $4, 1536, $5::nexus.vector, $6, clock_timestamp())`,
        [
          randomUUID(),
          chunk === foreign ? OTHER_SANDBOX_ID : SANDBOX_ID,
          chunk.chunkId,
          REPLAY_EMBEDDING_SPACE,
          vector,
          'c'.repeat(64),
        ],
      );
    }
    const store = createKnowledgeVectorStore(apiDb);
    const fts = await store.searchFts({
      sandboxId: SANDBOX_ID,
      query: 'supplier delay guidance',
      limit: 20,
      effectiveAt: '2026-11-02T09:00:00Z',
    });
    expect(fts.map((entry) => entry.id)).toEqual([primary.chunkId]);
    const vectorRows = await store.searchVector({
      sandboxId: SANDBOX_ID,
      vector: vectorWith(0),
      indexGeneration: 1,
      space: REPLAY_EMBEDDING_SPACE,
      model: REPLAY_EMBEDDING_SPACE,
      dimensions: DIMENSIONS,
      limit: 20,
      effectiveAt: '2026-11-02T09:00:00Z',
    });
    expect(vectorRows.map((entry) => entry.id)).toEqual([primary.chunkId]);
    expect(vectorRows[0]!.score).toBeGreaterThan(0.99);
  }, 60_000);

  it('keeps the first generation building until it is activated', async () => {
    const store = createKnowledgeVectorStore(workerDb);
    const manager = new IndexGenerationManager(store);
    const identity = {
      space: REPLAY_EMBEDDING_SPACE,
      model: REPLAY_EMBEDDING_SPACE,
      dimensions: DIMENSIONS,
    };
    expect(await store.getState(SANDBOX_ID)).toBeNull();
    const building = await manager.ensure(SANDBOX_ID, identity);
    expect(building.activeGeneration).toBeNull();
    expect(building.buildingGeneration).toBe(1);
    expect(building.building).toEqual(identity);
    expect(await store.activeIndexState(SANDBOX_ID)).toBeNull();
    const activated = await manager.activate(SANDBOX_ID, 1);
    expect(activated.activeGeneration).toBe(1);
    expect(activated.buildingGeneration).toBeNull();
    expect(await store.activeIndexState(SANDBOX_ID)).toEqual({
      generation: 1,
      ...identity,
    });
  }, 60_000);

  it('returns the full candidate limit when most embedding rows are filtered out', async () => {
    await superuser.query(
      `INSERT INTO nexus.sandboxes
         (id, name, status, business_effective_at, version, created_at, updated_at)
       VALUES ($1, 'F27 candidate sandbox', 'active', '2026-11-02T09:00:00Z', 1,
               clock_timestamp(), clock_timestamp())
       ON CONFLICT (id) DO NOTHING`,
      [OTHER_SANDBOX_ID],
    );
    const target: Array<{ chunkId: string }> = [];
    for (let index = 0; index < 20; index += 1) {
      target.push(
        await seedChunk({
          sandboxId: SANDBOX_ID,
          text: `target candidate ${index}`,
          state: 'published',
        }),
      );
    }
    const otherGeneration: Array<{ chunkId: string }> = [];
    for (let index = 0; index < 80; index += 1) {
      otherGeneration.push(
        await seedChunk({
          sandboxId: SANDBOX_ID,
          text: `other generation candidate ${index}`,
          state: 'published',
        }),
      );
    }
    const foreign: Array<{ chunkId: string }> = [];
    for (let index = 0; index < 20; index += 1) {
      foreign.push(
        await seedChunk({
          sandboxId: OTHER_SANDBOX_ID,
          text: `foreign candidate ${index}`,
          state: 'published',
        }),
      );
    }
    await superuser.query(
      `INSERT INTO nexus.knowledge_index_state
         (sandbox_id, active_generation, active_space, active_model,
          active_dimensions, building_generation, updated_at)
       VALUES ($1, 1, $2, $2, 1536, NULL, clock_timestamp())`,
      [SANDBOX_ID, REPLAY_EMBEDDING_SPACE],
    );
    const vector = `[${vectorWith(0).join(',')}]`;
    async function insertEmbedding(
      chunkId: string,
      sandboxId: string,
      generation: number,
    ): Promise<void> {
      await superuser.query(
        `INSERT INTO nexus.knowledge_chunk_embeddings (
           id, sandbox_id, chunk_id, index_generation, space, model, dimensions,
           embedding, content_sha256, created_at
         ) VALUES ($1, $2, $3, $4, $5, $5, 1536, $6::nexus.vector, $7,
                   clock_timestamp())`,
        [
          randomUUID(),
          sandboxId,
          chunkId,
          generation,
          REPLAY_EMBEDDING_SPACE,
          vector,
          'c'.repeat(64),
        ],
      );
    }
    for (const chunk of target) {
      await insertEmbedding(chunk.chunkId, SANDBOX_ID, 1);
    }
    for (const chunk of otherGeneration) {
      await insertEmbedding(chunk.chunkId, SANDBOX_ID, 2);
    }
    for (const chunk of foreign) {
      await insertEmbedding(chunk.chunkId, OTHER_SANDBOX_ID, 1);
    }
    const store = createKnowledgeVectorStore(apiDb);
    const rows = await store.searchVector({
      sandboxId: SANDBOX_ID,
      vector: vectorWith(0),
      indexGeneration: 1,
      space: REPLAY_EMBEDDING_SPACE,
      model: REPLAY_EMBEDDING_SPACE,
      dimensions: DIMENSIONS,
      limit: 20,
      effectiveAt: '2026-11-02T09:00:00Z',
    });
    expect(rows).toHaveLength(20);
    expect(new Set(rows.map((entry) => entry.id))).toEqual(
      new Set(target.map((chunk) => chunk.chunkId)),
    );
  }, 120_000);
});
