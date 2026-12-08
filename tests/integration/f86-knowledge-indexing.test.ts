import { createHash, randomUUID } from 'node:crypto';
import {
  knowledgeIndexAdmissionParts,
  knowledgeQueryAdmissionParts,
} from '@nexus/contracts';
import { executionInputHashFromParts } from '@nexus/application/admission/operations';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Client, Pool as PgPoolType } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Actor } from '@nexus/contracts';
import type { RuntimeCapabilities } from '@nexus/application/admin/runtime-capabilities';
import { loadPricingSnapshot } from '@nexus/ai/openrouter';
import { OperationAdmissionService } from '@nexus/application/admission/service';
import { buildModelRevision } from '@nexus/application/admin/model-config';
import {
  KnowledgeIndexBatchRunner,
  KnowledgeIndexBatchService,
} from '@nexus/application/knowledge/index-batches';
import {
  LIVE_EMBEDDING_SPACE,
  REPLAY_EMBEDDING_SPACE,
  REPLAY_INDEX_IDENTITY,
} from '@nexus/application/knowledge/index-generation';
import { LexicalKnowledgeRetriever } from '@nexus/application/knowledge/lexical-retriever';
import {
  KnowledgeQueryJobRunner,
  KnowledgeQueryJobService,
} from '@nexus/application/knowledge/query-jobs';
import { ReplayKnowledgeEmbedder } from '@nexus/application/knowledge/replay-embeddings';
import { InMemoryRetrievalCache } from '@nexus/application/knowledge/hybrid-retriever';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import { createNexusDb } from '@nexus/db/connection';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createKnowledgeStore } from '@nexus/db/repositories/knowledge';
import {
  createKnowledgeIndexBatchStore,
  createKnowledgeQueryJobStore,
} from '@nexus/db/repositories/knowledge-index-jobs';
import { createKnowledgeVectorStore } from '@nexus/db/repositories/knowledge-vectors';
import { createOperationAdmissionStore } from '@nexus/db/repositories/operation-admissions';
import { createLiveEmbedderFromContext } from '../../apps/worker/src/knowledge-embedding.js';

const { Client: PgClient, Pool: PgPool } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_SANDBOX_ID = '00000000-0000-4000-8000-000000000099';
const ACTOR: Actor = { kind: 'human', id: 'f86-integrator', roles: ['admin'] };
const pricingSnapshot = JSON.parse(
  JSON.stringify(loadPricingSnapshot(path.join(root, 'config/pricing.snapshot.json'))),
) as ReturnType<typeof loadPricingSnapshot>;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run through pnpm test:integration F86`);
  }
  return value;
}

function vectorWith(topic: number): number[] {
  const vector = new Array<number>(1536).fill(0);
  vector[topic] = 1;
  return vector;
}

function fakeVectorFor(text: string): number[] {
  if (text.includes('warehouse') || (text.includes('supplier delay') && !text.includes('guidance'))) {
    return vectorWith(0);
  }
  if (text.includes('supplier delay')) {
    return vectorWith(5);
  }
  return vectorWith(9);
}

let superuser: Client;
let apiPool: PgPoolType;
let workerPool: PgPoolType;
let apiDb: ReturnType<typeof createNexusDb>;
let workerDb: ReturnType<typeof createNexusDb>;

let server: ReturnType<typeof createServer>;
let baseUrl = '';
let providerRequests = 0;
let providerInputs: string[][] = [];
let includeProviderCost = true;
let previousKey: string | undefined;
let previousBaseUrl: string | undefined;

function json(response: ServerResponse, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(200, {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(body)),
  });
  response.end(body);
}

function fakeProvider(request: IncomingMessage, response: ServerResponse): void {
  let raw = '';
  request.on('data', (chunk: Buffer) => {
    raw += chunk.toString('utf8');
  });
  request.on('end', () => {
    providerRequests += 1;
    const body = JSON.parse(raw) as { input?: string[] | string };
    const texts = Array.isArray(body.input)
      ? body.input.map((value) => String(value))
      : [String(body.input ?? '')];
    providerInputs.push(texts);
    const tokens = texts.reduce((total, text) => total + Buffer.byteLength(text, 'utf8'), 0);
    json(response, {
      data: texts.map((text) => ({ embedding: fakeVectorFor(text) })),
      usage: {
        prompt_tokens: tokens,
        ...(includeProviderCost ? { cost: 0.000001 } : {}),
      },
    });
  });
}

async function seedLiveValidation(input: {
  readonly revision: string;
  readonly embedModel: string;
  readonly expiresAt?: string;
}): Promise<void> {
  const content = buildModelRevision(
    {
      configRevision: input.revision,
      mode: 'live',
      chatModel: 'anthropic/claude-haiku-5.5',
      verifyModel: 'anthropic/claude-sonnet-5.5',
      embedModel: input.embedModel,
      fallbackModel: null,
    },
    pricingSnapshot,
  ) as unknown as Record<string, unknown>;
  const configHash = canonicalJsonSha256(content);
  await superuser.query(
    `INSERT INTO nexus.model_config_validations (
       id, sandbox_id, config_revision, config_hash, mode, status,
       key_configured, config_content, route_checks, privacy_zdr_only,
       privacy_attested_at, privacy_attested_by, privacy_attestation_source,
       expires_at, validated_at, version
     ) VALUES ($1, $2, $3, $4, 'live', 'active', true, $5::jsonb, $6::jsonb,
               true, clock_timestamp(), 'f86-test', 'f86-test', $7,
               clock_timestamp(), 1)`,
    [
      randomUUID(),
      SANDBOX_ID,
      input.revision,
      configHash,
      JSON.stringify(content),
      JSON.stringify(
        ['classify', 'extract', 'analyse', 'verify', 'write', 'vision', 'embed'].map(
          (role) => ({
            role,
            kind: 'primary',
            status: 'ok',
            code: null,
            message: null,
            embeddingDimensions: role === 'embed' ? 1536 : null,
          }),
        ),
      ),
      input.expiresAt ?? null,
    ],
  );
  await superuser.query(
    `INSERT INTO nexus.model_runtime_signals (
       sandbox_id, worker_available, key_configured, live_ready,
       config_revision, config_hash, detail, observed_at
     ) VALUES ($1, true, true, true, $2, $3, '{}'::jsonb, clock_timestamp())
     ON CONFLICT (sandbox_id) DO UPDATE SET
       worker_available = true, key_configured = true, live_ready = true,
       config_revision = EXCLUDED.config_revision,
       config_hash = EXCLUDED.config_hash, detail = '{}'::jsonb,
       observed_at = clock_timestamp()`,
    [SANDBOX_ID, input.revision, configHash],
  );
}

function admissions(): OperationAdmissionService {
  const capabilities = {
    operations: [
      {
        operation: 'indexing',
        ready: true,
        blockers: [],
      },
    ],
  } as unknown as RuntimeCapabilities;
  return new OperationAdmissionService(
    createOperationAdmissionStore(apiDb),
    async () => capabilities,
  );
}

async function admit(input: {
  readonly mode: 'replay' | 'live';
  readonly maxMicrousd: string;
  readonly inputParts: readonly string[];
}): Promise<string> {
  const service = admissions();
  const preview = await service.preview(
    {
      operationKind: 'indexing',
      mode: input.mode,
      maxMicrousd: input.mode === 'replay' ? '0' : input.maxMicrousd,
      inputHash: executionInputHashFromParts(input.inputParts),
    },
    ACTOR,
  );
  const admitted = await service.admit(
    {
      previewId: preview.previewId,
      maxMicrousd: input.mode === 'replay' ? '0' : input.maxMicrousd,
      consent: input.mode === 'live',
    },
    { actor: ACTOR, idempotencyKey: randomUUID() },
  );
  return admitted.admissionId;
}

async function seedChunk(input: {
  readonly sandboxId?: string;
  readonly text: string;
}): Promise<{ chunkId: string; versionId: string; documentId: string }> {
  const sandboxId = input.sandboxId ?? SANDBOX_ID;
  const documentId = randomUUID();
  const versionId = randomUUID();
  const chunkId = randomUUID();
  const evidenceId = randomUUID();
  const sourcePath = `fixtures/knowledge/f86-${documentId.slice(0, 8)}.md`;
  await superuser.query(
    `INSERT INTO nexus.knowledge_documents
       (id, sandbox_id, kind, policy_id, source_path, created_at)
     VALUES ($1, $2, 'informational', NULL, $3, clock_timestamp())`,
    [documentId, sandboxId, sourcePath],
  );
  await superuser.query(
    `INSERT INTO nexus.knowledge_versions
       (id, sandbox_id, document_id, version_no, state, content_sha256,
        policy_bundle_version, policy_content_hash, effective_from,
        effective_until, published_at, withdrawn_at, source_path, char_count,
        chunk_count, created_at, updated_at)
     VALUES ($1, $2, $3, 1, 'published', $4, NULL, NULL,
             clock_timestamp() - interval '1 day', NULL,
             clock_timestamp() - interval '1 day', NULL, $5, $6, 1,
             clock_timestamp(), clock_timestamp())`,
    [
      versionId,
      sandboxId,
      documentId,
      createHash('sha256').update(input.text).digest('hex'),
      sourcePath,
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
      sandboxId,
      chunkId,
      createHash('sha256').update(input.text).digest('hex'),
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
      sandboxId,
      versionId,
      input.text,
      [...input.text].length,
      JSON.stringify({
        sourcePath,
        headingPath: [],
        startOffset: 0,
        endOffset: [...input.text].length,
      }),
      createHash('sha256').update(input.text).digest('hex'),
      evidenceId,
    ],
  );
  return { chunkId, versionId, documentId };
}

function batchService(): KnowledgeIndexBatchService {
  return new KnowledgeIndexBatchService(createKnowledgeIndexBatchStore(apiDb));
}

function batchRunner(options: { batchSize?: number; maxRounds?: number } = {}) {
  return new KnowledgeIndexBatchRunner({
    store: createKnowledgeIndexBatchStore(workerDb),
    vectorStore: createKnowledgeVectorStore(workerDb),
    embedderFor: async (context) =>
      context.mode === 'replay'
        ? new ReplayKnowledgeEmbedder()
        : createLiveEmbedderFromContext(workerDb, context),
    ownerId: 'f86-integration-worker',
    leaseMs: 60_000,
    heartbeatMs: 60_000,
    ...(options.batchSize === undefined ? {} : { batchSize: options.batchSize }),
    ...(options.maxRounds === undefined ? {} : { maxRounds: options.maxRounds }),
  });
}

function queryService(): KnowledgeQueryJobService {
  return new KnowledgeQueryJobService(createKnowledgeQueryJobStore(apiDb));
}

function queryRunner(cache = new InMemoryRetrievalCache()): KnowledgeQueryJobRunner {
  return new KnowledgeQueryJobRunner({
    store: createKnowledgeQueryJobStore(workerDb),
    vectorStore: createKnowledgeVectorStore(workerDb),
    embedderFor: async (context) =>
      context.mode === 'replay'
        ? new ReplayKnowledgeEmbedder()
        : createLiveEmbedderFromContext(workerDb, context),
    cache,
    ownerId: 'f86-integration-worker',
    leaseMs: 60_000,
    heartbeatMs: 60_000,
  });
}

async function liveIndexing(input: {
  readonly maxMicrousd?: string;
  readonly rebuild?: boolean;
  readonly documentIds?: readonly string[];
} = {}): Promise<{ admissionId: string; batchId: string }> {
  const admissionId = await admit({
    mode: 'live',
    maxMicrousd: input.maxMicrousd ?? '500000',
    inputParts: knowledgeIndexAdmissionParts({
      rebuild: input.rebuild === true,
      documentIds: input.documentIds,
    }),
  });
  const created = await batchService().create({
    body: {
      admissionId,
      ...(input.rebuild === undefined ? {} : { rebuild: input.rebuild }),
      ...(input.documentIds === undefined ? {} : { documentIds: input.documentIds }),
    },
    idempotencyKey: randomUUID(),
  });
  return { admissionId, batchId: created.batch.id };
}

async function runIndex(): Promise<void> {
  const status = await batchRunner().processNext();
  if (status !== 'succeeded') {
    const batch = (await batchService().latest()).batch;
    throw new Error(
      `Indexing batch did not succeed: ${batch?.state ?? 'missing'} ${batch?.errorClass ?? ''}`,
    );
  }
}

describe('F86 admitted indexing and worker-backed hybrid retrieval', () => {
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

    server = createServer(fakeProvider);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve()),
    );
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}/api/v1`;
    previousKey = process.env['OPENROUTER_API_KEY'];
    previousBaseUrl = process.env['OPENROUTER_BASE_URL'];
    process.env['OPENROUTER_API_KEY'] = 'f86-integration-key';
    process.env['OPENROUTER_BASE_URL'] = baseUrl;
  }, 180_000);

  afterAll(async () => {
    if (previousKey === undefined) {
      delete process.env['OPENROUTER_API_KEY'];
    } else {
      process.env['OPENROUTER_API_KEY'] = previousKey;
    }
    if (previousBaseUrl === undefined) {
      delete process.env['OPENROUTER_BASE_URL'];
    } else {
      process.env['OPENROUTER_BASE_URL'] = previousBaseUrl;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await workerPool?.end();
    await apiPool?.end();
    await superuser?.end();
  });

  beforeEach(async () => {
    providerRequests = 0;
    providerInputs = [];
    includeProviderCost = true;
    await superuser.query(
      `TRUNCATE TABLE
         nexus.knowledge_index_batches,
         nexus.knowledge_query_jobs,
         nexus.knowledge_chunk_embeddings,
         nexus.knowledge_index_state,
         nexus.knowledge_chunks,
         nexus.knowledge_versions,
         nexus.knowledge_documents,
         nexus.knowledge_retrieval_state,
         nexus.operation_admissions,
         nexus.budget_accounts,
         nexus.model_calls,
         nexus.model_config_validations,
         nexus.model_runtime_signals,
         nexus.evidence
       CASCADE`,
    );
    await seedLiveValidation({
      revision: 'models-live-f86-integration',
      embedModel: 'openai/text-embedding-3-small',
    });
  }, 120_000);

  it('embeds admitted sources over fake HTTP into a real generation and hybrid query improves recall', async () => {
    const synonym = await seedChunk({
      text: 'warehouse stock replenishment policy',
    });
    const lexical = await seedChunk({ text: 'supplier delay guidance' });
    await superuser.query(
      `INSERT INTO nexus.sandboxes
         (id, name, status, business_effective_at, version, created_at, updated_at)
       VALUES ($1, 'F86 foreign sandbox', 'active', clock_timestamp(), 1,
               clock_timestamp(), clock_timestamp())
       ON CONFLICT (id) DO NOTHING`,
      [OTHER_SANDBOX_ID],
    );
    const foreignSandbox = await seedChunk({
      sandboxId: OTHER_SANDBOX_ID,
      text: 'supplier delay guidance foreign sandbox',
    });
    expect(providerRequests).toBe(0);

    const { batchId } = await liveIndexing();
    await runIndex();
    expect(providerRequests).toBeGreaterThan(0);

    const batch = (await batchService().latest()).batch;
    expect(batch).toMatchObject({
      id: batchId,
      mode: 'live',
      state: 'succeeded',
      activated: true,
      embeddedChunks: 2,
      identity: {
        space: LIVE_EMBEDDING_SPACE,
        model: 'openai/text-embedding-3-small',
        dimensions: 1536,
      },
    });
    const vectors = await superuser.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM nexus.knowledge_chunk_embeddings`,
    );
    expect(vectors.rows[0]?.count).toBe(2);
    const state = await createKnowledgeVectorStore(apiDb).activeIndexState(SANDBOX_ID);
    expect(state).toMatchObject({ generation: 1, space: LIVE_EMBEDDING_SPACE });
    const settled = await superuser.query<{ settled_basis: string }>(
      `SELECT settled_basis FROM nexus.model_calls ORDER BY created_at`,
    );
    expect(settled.rows.map((row) => row.settled_basis)).toEqual(['reported']);

    const lexicalOnly = await new LexicalKnowledgeRetriever(
      createKnowledgeStore(apiDb),
    ).search({
      sandboxId: SANDBOX_ID,
      query: 'supplier delay',
      limit: 6,
    });
    expect(lexicalOnly.chunks.map((chunk) => chunk.id)).not.toContain(
      synonym.chunkId,
    );
    expect(lexicalOnly.chunks.map((chunk) => chunk.id)).toEqual([
      lexical.chunkId,
    ]);

    const queryAdmission = await admit({
      mode: 'live',
      maxMicrousd: '50000',
      inputParts: knowledgeQueryAdmissionParts({ query: 'supplier delay' }),
    });
    const job = await queryService().create({
      body: { admissionId: queryAdmission, query: 'supplier delay' },
      idempotencyKey: randomUUID(),
    });
    const requestsBeforeQuery = providerRequests;
    expect(await queryRunner().processNext()).toBe('succeeded');
    expect(providerRequests).toBe(requestsBeforeQuery + 1);
    const result = await queryService().get(job.job.id);
    expect(result.job.state).toBe('succeeded');
    expect(result.job.result?.mode).toBe('hybrid');
    const ids = result.job.result?.chunks.map((chunk) => chunk.id) ?? [];
    expect(ids).toContain(synonym.chunkId);
    expect(ids).toContain(lexical.chunkId);
    expect(ids).not.toContain(foreignSandbox.chunkId);
  }, 180_000);

  it('a full rebuild starts a new generation while a top-up stays on the active one', async () => {
    await seedChunk({ text: 'supplier delay guidance' });
    await seedChunk({ text: 'warehouse stock replenishment policy' });
    await liveIndexing();
    await runIndex();
    const vectorStore = createKnowledgeVectorStore(apiDb);
    expect(await vectorStore.activeIndexState(SANDBOX_ID)).toMatchObject({
      generation: 1,
    });

    const rebuild = await liveIndexing({ rebuild: true });
    const requestsBeforeRebuild = providerRequests;
    await runIndex();
    expect(providerRequests).toBeGreaterThan(requestsBeforeRebuild);
    const rebuilt = (await batchService().latest()).batch;
    expect(rebuilt).toMatchObject({
      id: rebuild.batchId,
      rebuild: true,
      state: 'succeeded',
      activated: true,
      embeddedChunks: 2,
    });
    expect(await vectorStore.activeIndexState(SANDBOX_ID)).toMatchObject({
      generation: 2,
    });
    const generations = await superuser.query<{ index_generation: number }>(
      `SELECT DISTINCT index_generation FROM nexus.knowledge_chunk_embeddings
       ORDER BY index_generation`,
    );
    expect(generations.rows.map((row) => row.index_generation)).toEqual([1, 2]);

    const requestsBeforeTopUp = providerRequests;
    await liveIndexing();
    await runIndex();
    expect(providerRequests).toBe(requestsBeforeTopUp);
    const topUp = (await batchService().latest()).batch;
    expect(topUp).toMatchObject({
      rebuild: false,
      state: 'succeeded',
      activated: false,
      embeddedChunks: 0,
    });
    expect(await vectorStore.activeIndexState(SANDBOX_ID)).toMatchObject({
      generation: 2,
    });
  }, 180_000);

  it('never activates an incomplete generation after a partial source selection', async () => {
    const selected = await seedChunk({ text: 'supplier delay guidance selected' });
    const unselected = await seedChunk({
      text: 'warehouse stock replenishment unselected',
    });
    const partial = await liveIndexing({ documentIds: [selected.documentId] });
    await runIndex();
    const partialBatch = (await batchService().latest()).batch;
    expect(partialBatch).toMatchObject({
      id: partial.batchId,
      mode: 'live',
      state: 'succeeded',
      activated: false,
      documentIds: [selected.documentId],
    });
    const vectorStore = createKnowledgeVectorStore(apiDb);
    expect(await vectorStore.activeIndexState(SANDBOX_ID)).toBeNull();
    const partialVectors = await superuser.query<{ chunk_id: string }>(
      `SELECT chunk_id FROM nexus.knowledge_chunk_embeddings`,
    );
    expect(partialVectors.rows.map((row) => row.chunk_id)).toEqual([
      selected.chunkId,
    ]);

    await liveIndexing();
    await runIndex();
    const completed = (await batchService().latest()).batch;
    expect(completed).toMatchObject({ state: 'succeeded', activated: true });
    expect(await vectorStore.activeIndexState(SANDBOX_ID)).toMatchObject({
      generation: 1,
    });
    const allVectors = await superuser.query<{ chunk_id: string }>(
      `SELECT chunk_id FROM nexus.knowledge_chunk_embeddings`,
    );
    expect(new Set(allVectors.rows.map((row) => row.chunk_id))).toEqual(
      new Set([selected.chunkId, unselected.chunkId]),
    );
  }, 180_000);

  it('replay indexing and replay queries stay network-free in their own space', async () => {
    const chunk = await seedChunk({ text: 'supplier delay guidance' });
    const admissionId = await admit({
      mode: 'replay',
      maxMicrousd: '0',
      inputParts: knowledgeIndexAdmissionParts({ rebuild: false }),
    });
    const batch = await batchService().create({
      body: { admissionId },
      idempotencyKey: randomUUID(),
    });
    expect(batch.batch).toMatchObject({
      mode: 'replay',
      maxMicrousd: '0',
      identity: REPLAY_INDEX_IDENTITY,
    });
    expect(await batchRunner().processNext()).toBe('succeeded');
    expect(providerRequests).toBe(0);

    const queryAdmission = await admit({
      mode: 'replay',
      maxMicrousd: '0',
      inputParts: knowledgeQueryAdmissionParts({ query: 'supplier delay' }),
    });
    const job = await queryService().create({
      body: { admissionId: queryAdmission, query: 'supplier delay' },
      idempotencyKey: randomUUID(),
    });
    expect(await queryRunner().processNext()).toBe('succeeded');
    expect(providerRequests).toBe(0);
    const result = await queryService().get(job.job.id);
    expect(result.job.result?.mode).toBe('hybrid');
    expect(result.job.result?.chunks.map((entry) => entry.id)).toContain(
      chunk.chunkId,
    );
    expect(result.job.result?.chunks[0]?.locator.sourcePath).toContain('fixtures/knowledge');
    expect(REPLAY_EMBEDDING_SPACE).not.toBe(LIVE_EMBEDDING_SPACE);
  }, 120_000);

  it('a zero admitted budget fails closed without vectors, activation or provider calls', async () => {
    await seedChunk({ text: 'supplier delay guidance' });
    const { batchId } = await liveIndexing({ maxMicrousd: '0' });
    expect(await batchRunner().processNext()).toBe('failed');
    expect(providerRequests).toBe(0);
    const batch = (await batchService().latest()).batch;
    expect(batch).toMatchObject({
      id: batchId,
      state: 'failed',
      errorClass: 'BUDGET_EXHAUSTED',
      embeddedChunks: 0,
      activated: false,
    });
    const vectors = await superuser.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM nexus.knowledge_chunk_embeddings`,
    );
    expect(vectors.rows[0]?.count).toBe(0);
    expect(await createKnowledgeVectorStore(apiDb).activeIndexState(SANDBOX_ID)).toBeNull();
  }, 120_000);

  it('refuses to mix a foreign generation identity and reports the lexical fallback reason', async () => {
    await seedChunk({ text: 'supplier delay guidance' });
    await liveIndexing();
    await runIndex();
    await superuser.query(
      `UPDATE nexus.knowledge_index_state
       SET active_space = 'foreign-embed-space', active_model = 'foreign/embed-model'
       WHERE sandbox_id = $1`,
      [SANDBOX_ID],
    );
    const admissionId = await admit({
      mode: 'live',
      maxMicrousd: '50000',
      inputParts: knowledgeQueryAdmissionParts({ query: 'supplier delay' }),
    });
    const job = await queryService().create({
      body: { admissionId, query: 'supplier delay' },
      idempotencyKey: randomUUID(),
    });
    expect(await queryRunner().processNext()).toBe('succeeded');
    const result = await queryService().get(job.job.id);
    expect(result.job.result?.mode).toBe('lexical');
    expect(result.job.result?.fallbackReason).toBe('embedding-identity-mismatch');
  }, 180_000);

  it('invalidates the cached hybrid result when a version is revoked', async () => {
    const chunk = await seedChunk({ text: 'supplier delay guidance' });
    await liveIndexing();
    await runIndex();
    const cache = new InMemoryRetrievalCache();
    async function query(): Promise<{ mode: string; chunkIds: string[] }> {
      const admissionId = await admit({
      mode: 'live',
      maxMicrousd: '50000',
      inputParts: knowledgeQueryAdmissionParts({ query: 'supplier delay' }),
    });
      const job = await queryService().create({
        body: { admissionId, query: 'supplier delay' },
        idempotencyKey: randomUUID(),
      });
      expect(await queryRunner(cache).processNext()).toBe('succeeded');
      const result = await queryService().get(job.job.id);
      return {
        mode: result.job.result?.mode ?? '',
        chunkIds: result.job.result?.chunks.map((entry) => entry.id) ?? [],
      };
    }
    const first = await query();
    expect(first.mode).toBe('hybrid');
    expect(first.chunkIds).toContain(chunk.chunkId);
    const requestsAfterFirst = providerRequests;
    const second = await query();
    expect(second).toEqual(first);
    // The repeat is served from the retrieval cache: no second query embedding.
    expect(providerRequests).toBe(requestsAfterFirst);

    await superuser.query(
      `UPDATE nexus.knowledge_versions
       SET state = 'withdrawn', withdrawn_at = clock_timestamp(),
           effective_until = clock_timestamp()
       WHERE id = $1`,
      [chunk.versionId],
    );
    await superuser.query(
      `INSERT INTO nexus.knowledge_retrieval_state (sandbox_id, generation)
       VALUES ($1, 2)
       ON CONFLICT (sandbox_id) DO UPDATE SET generation = EXCLUDED.generation`,
      [SANDBOX_ID],
    );
    const third = await query();
    expect(third.chunkIds).not.toContain(chunk.chunkId);
    expect(providerRequests).toBeGreaterThan(requestsAfterFirst);
  }, 180_000);

  it('keeps progress across a worker restart and reclaims an expired lease', async () => {
    const first = await seedChunk({ text: 'supplier delay guidance alpha' });
    const second = await seedChunk({ text: 'warehouse stock replenishment beta' });
    const { batchId } = await liveIndexing();
    expect(await batchRunner({ batchSize: 1, maxRounds: 1 }).processNext()).toBe(
      'failed',
    );
    const interrupted = (await batchService().latest()).batch;
    expect(interrupted).toMatchObject({
      id: batchId,
      state: 'queued',
      embeddedChunks: 1,
      attemptCount: 1,
    });
    expect(interrupted?.errorClass).toBe('BATCH_INCOMPLETE');
    expect(providerRequests).toBe(1);

    await superuser.query(
      `UPDATE nexus.knowledge_index_batches
       SET state = 'running', lease_owner = 'dead-worker',
           lease_expires_at = clock_timestamp() - interval '1 minute'
       WHERE id = $1`,
      [batchId],
    );
    expect(await batchRunner().processNext()).toBe('succeeded');
    const completed = (await batchService().latest()).batch;
    expect(completed).toMatchObject({
      id: batchId,
      state: 'succeeded',
      activated: true,
      embeddedChunks: 2,
    });
    const vectors = await superuser.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM nexus.knowledge_chunk_embeddings`,
    );
    expect(vectors.rows[0]?.count).toBe(2);
    const ids = await superuser.query<{ chunk_id: string }>(
      `SELECT chunk_id FROM nexus.knowledge_chunk_embeddings`,
    );
    expect(new Set(ids.rows.map((row) => row.chunk_id))).toEqual(
      new Set([first.chunkId, second.chunkId]),
    );
  }, 180_000);

  it('settles an uncertain provider cost as an estimated ledger basis', async () => {
    includeProviderCost = false;
    await seedChunk({ text: 'supplier delay guidance' });
    await liveIndexing();
    await runIndex();
    const rows = await superuser.query<{ settled_basis: string }>(
      `SELECT settled_basis FROM nexus.model_calls`,
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]?.settled_basis).toBe('estimated');
  }, 120_000);
});
