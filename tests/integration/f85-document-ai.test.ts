import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Client, Pool as PgPoolType } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Actor } from '@nexus/contracts';
import { RunModelCaps } from '@nexus/ai/budgets';
import { loadReplayManifest } from '@nexus/ai/replay';
import { loadGatewayLimits } from '@nexus/ai/router';
import {
  loadPricingSnapshot,
  OpenRouterClient,
} from '@nexus/ai/openrouter';
import { buildModelRevision } from '@nexus/application/admin/model-config';
import {
  RuntimeCapabilitiesService,
  loadFeatures,
} from '@nexus/application/admin/runtime-capabilities';
import { OperationAdmissionService } from '@nexus/application/admission/service';
import { FileBlobStore } from '@nexus/application/documents/blob-store';
import { DocumentCropProvider } from '@nexus/application/documents/crops';
import { createDocumentExtractionStore } from '@nexus/db/repositories/document-extraction';
import {
  StructuredExtractionCommandService,
  StructuredExtractionRunner,
} from '@nexus/application/documents/structured-extraction';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import { createNexusDb } from '@nexus/db/connection';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createModelCallLedger } from '@nexus/db/repositories/model-calls';
import { createOperationAdmissionStore } from '@nexus/db/repositories/operation-admissions';
import { createRuntimeCapabilitiesStore } from '@nexus/db/repositories/model-config-validations';
import { createStructuredExtractionStore } from '@nexus/db/repositories/structured-extraction-jobs';
import { PinnedWorkerGateway } from '../../apps/worker/src/model-runtime.js';

const { Client: PgClient, Pool: PgPool } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const ACTOR_ID = '00000000-0000-4000-8000-000000000185';
const pricingSnapshot = JSON.parse(
  JSON.stringify(loadPricingSnapshot(path.join(root, 'config/pricing.snapshot.json'))),
) as ReturnType<typeof loadPricingSnapshot>;
const replayManifest = loadReplayManifest(
  path.join(root, 'fixtures/replay/v1/manifest.json'),
);
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run through pnpm test:integration F85`);
  }
  return value;
}

let superuser: Client;
let apiPool: PgPoolType;
let workerPool: PgPoolType;
let apiDb: ReturnType<typeof createNexusDb>;
let workerDb: ReturnType<typeof createNexusDb>;
let blobRoot = '';
let previousBlobRoot: string | undefined;
let server: ReturnType<typeof createServer>;
let baseUrl = '';
let handler: (request: IncomingMessage, response: ServerResponse) => void;
let providerRequests = 0;
let capturedVisionBase64: string | null = null;

function json(response: ServerResponse, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(200, {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(body)),
  });
  response.end(body);
}

function routeChecks(): unknown[] {
  return ['classify', 'extract', 'analyse', 'verify', 'write', 'vision'].map((role) => ({
    role,
    kind: 'primary',
    status: 'ok',
    code: null,
    message: null,
    embeddingDimensions: null,
  }));
}

async function seedLiveValidation(revision: string): Promise<void> {
  const content = buildModelRevision(
    {
      configRevision: revision,
      mode: 'live',
      chatModel: 'anthropic/claude-haiku-5.5',
      verifyModel: 'anthropic/claude-sonnet-5.5',
      embedModel: 'openai/text-embedding-3-small',
      fallbackModel: null,
    },
    pricingSnapshot,
  ) as unknown as Record<string, unknown>;
  const configHash = canonicalJsonSha256(content);
  const id = randomUUID();
  await superuser.query(
    `INSERT INTO nexus.model_config_validations (
       id, sandbox_id, config_revision, config_hash, mode, status,
       key_configured, config_content, route_checks, privacy_zdr_only,
       privacy_attested_at, privacy_attested_by, privacy_attestation_source,
       expires_at, validated_at, version
     ) VALUES ($1, $2, $3, $4, 'live', 'active', true, $5::jsonb, $6::jsonb,
               true, clock_timestamp(), 'f85-test', 'f85-test',
               clock_timestamp() + interval '1 hour', clock_timestamp(), 1)`,
    [id, SANDBOX_ID, revision, configHash, JSON.stringify(content), JSON.stringify(routeChecks())],
  );
  await superuser.query(
    `INSERT INTO nexus.model_runtime_signals (
       sandbox_id, worker_available, key_configured, live_ready,
       config_revision, config_hash, detail, observed_at
     ) VALUES ($1, true, true, true, $2, $3, '{}'::jsonb, clock_timestamp())
     ON CONFLICT (sandbox_id) DO UPDATE SET
       worker_available = TRUE, key_configured = TRUE, live_ready = TRUE,
       config_revision = EXCLUDED.config_revision,
       config_hash = EXCLUDED.config_hash,
       detail = '{}'::jsonb, observed_at = clock_timestamp()`,
    [SANDBOX_ID, revision, configHash],
  );
}

function admissions(): OperationAdmissionService {
  const capabilities = new RuntimeCapabilitiesService(
    createRuntimeCapabilitiesStore(apiDb),
    loadFeatures(path.join(root, 'config/features.json')),
    { adapterInstalled: true },
  );
  return new OperationAdmissionService(
    createOperationAdmissionStore(apiDb, {
      replayConfigPath: path.join(root, 'config/models.default.json'),
      pricingPath: path.join(root, 'config/pricing.snapshot.json'),
    }),
    () => capabilities.get(),
  );
}

function testActor(): Actor {
  return { kind: 'human', id: ACTOR_ID, roles: ['operator'] };
}

async function documentAdmission(input: {
  mode: 'replay' | 'live';
  key: string;
  maxMicrousd: string;
}): Promise<string> {
  const service = admissions();
  const actor = testActor();
  const preview = await service.preview(
    {
      operationKind: 'document',
      mode: input.mode,
      maxMicrousd: input.maxMicrousd,
      inputHash: canonicalJsonSha256({ kind: 'f85-input', key: input.key }),
    },
    actor,
  );
  const admitted = await service.admit(
    {
      previewId: preview.previewId,
      maxMicrousd: input.mode === 'replay' ? '0' : input.maxMicrousd,
      consent: input.mode === 'live',
    },
    { actor, idempotencyKey: input.key },
  );
  return admitted.admissionId;
}

async function seedDocument(input: {
  status: 'ready' | 'needs_review';
  mediaType: 'text/plain' | 'image/png';
  bytes: Buffer;
  text: string;
  caseId?: string | null;
}): Promise<{ documentId: string; documentVersionId: string }> {
  const documentId = randomUUID();
  const documentVersionId = randomUUID();
  const blobId = randomUUID();
  const storageKey = randomUUID();
  const blobDirectory = path.join(blobRoot, 'blobs', storageKey.slice(0, 2));
  mkdirSync(blobDirectory, { recursive: true });
  writeFileSync(path.join(blobDirectory, storageKey), input.bytes);
  const sha = createHash('sha256').update(input.bytes).digest('hex');
  await superuser.query(
    `INSERT INTO nexus.blobs (id, sandbox_id, sha256, size_bytes, media_type, storage_key, state, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'available', clock_timestamp())`,
    [blobId, SANDBOX_ID, sha, input.bytes.length, input.mediaType, storageKey],
  );
  await superuser.query(
    `INSERT INTO nexus.documents (id, sandbox_id, case_id, status, version, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 1, clock_timestamp(), clock_timestamp())`,
    [documentId, SANDBOX_ID, input.caseId ?? null, input.status],
  );
  await superuser.query(
    `INSERT INTO nexus.document_versions (
       id, sandbox_id, document_id, version_no, blob_id, filename, media_type,
       size_bytes, sha256, status, page_count, parser_version, created_at
     ) VALUES ($1, $2, $3, 1, $4, $5, $6, $7, $8, $9, 1, 'f26-ocr-v1', clock_timestamp())`,
    [
      documentVersionId,
      SANDBOX_ID,
      documentId,
      blobId,
      input.mediaType === 'image/png' ? 'scan.png' : 'notice.txt',
      input.mediaType,
      input.bytes.length,
      sha,
      input.status,
    ],
  );
  await superuser.query(
    `INSERT INTO nexus.document_page_texts (
       id, sandbox_id, document_version_id, page_no, text, char_count, created_at
     ) VALUES ($1, $2, $3, 1, $4, $5, clock_timestamp())`,
    [randomUUID(), SANDBOX_ID, documentVersionId, input.text, input.text.length],
  );
  return { documentId, documentVersionId };
}

function commandService(): StructuredExtractionCommandService {
  return new StructuredExtractionCommandService(
    createStructuredExtractionStore(apiDb),
  );
}

function runner(visionReady = true): StructuredExtractionRunner {
  const client = new OpenRouterClient({
    baseUrl,
    apiKey: 'f85-synthetic-key',
    timeoutMs: 5_000,
    providerConstraint: pricingSnapshot.providerConstraint,
    maxPromptPriceUsdPerMillion:
      pricingSnapshot.models['anthropic/claude-haiku-5.5']!.inputUsdPerMillion,
    maxCompletionPriceUsdPerMillion:
      pricingSnapshot.models['anthropic/claude-haiku-5.5']!.outputUsdPerMillion,
    toolSchemas: {},
  });
  const gateway = new PinnedWorkerGateway(workerDb, {
    limits: loadGatewayLimits(path.join(root, 'config/limits.json')),
    ledger: createModelCallLedger(workerDb),
    replay: replayManifest.adapter,
    caps: new RunModelCaps({
      maxPhysicalAttempts: 6,
      maxToolRounds: 2,
      maxToolCalls: 12,
    }),
    fallbackConfigPath: path.join(root, 'config/models.default.json'),
    pricingPath: path.join(root, 'config/pricing.snapshot.json'),
    providerFactory: () => client,
  });
  const store = createStructuredExtractionStore(workerDb);
  return new StructuredExtractionRunner({
    store,
    extractionStore: createDocumentExtractionStore(workerDb),
    gateway,
    crops: new DocumentCropProvider(store, new FileBlobStore({ root: blobRoot })),
    visionReadiness: async () =>
      visionReady
        ? { ready: true, reason: null }
        : { ready: false, reason: 'VISION_PRICING_UNKNOWN: no image price' },
    ownerId: 'f85-worker',
    leaseMs: 60_000,
    heartbeatMs: 10_000,
  });
}

beforeAll(async () => {
  previousBlobRoot = process.env['NEXUS_BLOB_ROOT'];
  blobRoot = mkdtempSync(path.join(tmpdir(), 'nexus-f85-blobs-'));
  process.env['NEXUS_BLOB_ROOT'] = blobRoot;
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
    max: 4,
  });
  workerPool = new PgPool({
    host: requiredEnv('NEXUS_TEST_PG_HOST'),
    port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
    database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    user: requiredEnv('NEXUS_TEST_NEXUS_WORKER_USER'),
    password: requiredEnv('NEXUS_TEST_NEXUS_WORKER_PASSWORD'),
    max: 4,
  });
  apiDb = createNexusDb(apiPool);
  workerDb = createNexusDb(workerPool);
  server = createServer((request, response) => handler(request, response));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}/api/v1`;
}, 120_000);

afterAll(async () => {
  if (previousBlobRoot === undefined) {
    delete process.env['NEXUS_BLOB_ROOT'];
  } else {
    process.env['NEXUS_BLOB_ROOT'] = previousBlobRoot;
  }
  rmSync(blobRoot, { recursive: true, force: true });
  await new Promise<void>((resolve) => {
    if (!server) {
      resolve();
      return;
    }
    server.close(() => resolve());
  });
  await workerPool?.end();
  await apiPool?.end();
  await superuser?.end();
});

beforeEach(async () => {
  process.env['OPENROUTER_API_KEY'] = 'f85-synthetic-key';
  providerRequests = 0;
  capturedVisionBase64 = null;
  handler = (_request, response) => json(response, { error: { message: 'unset' } });
  await superuser.query(
    `TRUNCATE TABLE nexus.structured_extraction_jobs, nexus.model_calls,
       nexus.budget_accounts, nexus.operation_admissions,
       nexus.document_extraction_fields, nexus.document_extraction_revisions,
       nexus.document_page_texts, nexus.document_versions, nexus.documents,
       nexus.blobs, nexus.model_config_validations, nexus.model_runtime_signals
       CASCADE`,
  );
});

describe('F85 standalone document extraction and bounded vision', () => {
  it('queues a durable job after parser readiness with no provider request', async () => {
    await seedLiveValidation('models-live-f85-r1');
    const admissionId = await documentAdmission({
      mode: 'live',
      key: 'f85-admission-queue',
      maxMicrousd: '50000',
    });
    const document = await seedDocument({
      status: 'ready',
      mediaType: 'text/plain',
      bytes: Buffer.from('Synthetic notice without an invoice identity.'),
      text: 'Synthetic notice without an invoice identity.',
    });
    const created = await commandService().create({
      documentId: document.documentId,
      body: { admissionId },
      idempotencyKey: 'f85-job-queue',
    });
    expect(created.job.state).toBe('queued');
    expect(created.job.mode).toBe('live');
    expect(created.job.maxMicrousd).toBe('50000');
    expect(created.job.parserStatus).toBe('ready');
    expect(created.job.documentVersionId).toBe(document.documentVersionId);
    expect(providerRequests).toBe(0);
    const calls = await superuser.query('SELECT count(*)::int AS count FROM nexus.model_calls');
    expect((calls.rows[0] as { count: number }).count).toBe(0);

    const duplicate = await commandService().create({
      documentId: document.documentId,
      body: { admissionId },
      idempotencyKey: 'f85-job-queue',
    });
    expect(duplicate.job.id).toBe(created.job.id);
    await expect(
      commandService().create({
        documentId: document.documentId,
        body: { admissionId },
        idempotencyKey: 'f85-job-other',
      }),
    ).rejects.toMatchObject({ code: 'DUPLICATE_JOB' });
  });

  it('runs live classification and extraction through the pinned document account', async () => {
    await seedLiveValidation('models-live-f85-r2');
    const admissionId = await documentAdmission({
      mode: 'live',
      key: 'f85-admission-live',
      maxMicrousd: '50000',
    });
    const document = await seedDocument({
      status: 'ready',
      mediaType: 'text/plain',
      bytes: Buffer.from('Synthetic note for a standalone extraction test.'),
      text: 'Synthetic note for a standalone extraction test.',
    });
    handler = (request, response) => {
      providerRequests += 1;
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          response_format?: { json_schema?: { name?: string } };
        };
        const name = body.response_format?.json_schema?.name;
        const content =
          name === 'document.classification.v1'
            ? JSON.stringify({ kind: 'other', evidenceIds: [], missingFields: [] })
            : JSON.stringify({
                kind: 'other',
                fields: [
                  {
                    field: 'description',
                    value: null,
                    source: null,
                    status: 'missing',
                  },
                ],
              });
        json(response, {
          id: `f85-${providerRequests}`,
          choices: [{ message: { content }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.00001 },
        });
      });
    };
    const created = await commandService().create({
      documentId: document.documentId,
      body: { admissionId },
      idempotencyKey: 'f85-job-live',
    });
    const result = await runner().processNext();
    expect(result).toBe('succeeded');
    expect(providerRequests).toBe(2);

    const row = (
      await superuser.query(
        `SELECT state, revision_id, vision_status, budget_account_id
         FROM nexus.structured_extraction_jobs WHERE id = $1`,
        [created.job.id],
      )
    ).rows[0] as {
      state: string;
      revision_id: string;
      vision_status: string;
      budget_account_id: string;
    };
    expect(row.state).toBe('succeeded');
    expect(row.vision_status).toBe('not_needed');
    expect(row.revision_id).toBeTruthy();
    const calls = (
      await superuser.query(
        `SELECT mode, operation_owner_kind, operation_owner_id, admission_id
         FROM nexus.model_calls ORDER BY created_at`,
      )
    ).rows as Array<{
      mode: string;
      operation_owner_kind: string;
      operation_owner_id: string;
      admission_id: string;
    }>;
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => call.mode === 'live')).toBe(true);
    expect(calls[0]?.operation_owner_kind).toBe('document');
    expect(calls[0]?.operation_owner_id).toBe(created.job.id);
    expect(calls[0]?.admission_id).toBe(admissionId);
    expect(calls[0]?.admission_id).toBe(created.job.admissionId);

    const revision = await superuser.query(
      `SELECT revision_status, review_required FROM nexus.document_extraction_revisions
       WHERE id = $1`,
      [row.revision_id],
    );
    expect(revision.rows[0]).toMatchObject({
      revision_status: 'extracted',
      review_required: false,
    });
  });

  it('sends the actual image bytes to the bounded vision fallback', async () => {
    await seedLiveValidation('models-live-f85-r3');
    const admissionId = await documentAdmission({
      mode: 'live',
      key: 'f85-admission-vision',
      maxMicrousd: '50000',
    });
    const document = await seedDocument({
      status: 'needs_review',
      mediaType: 'image/png',
      bytes: PNG_1X1,
      text: '',
    });
    handler = (request, response) => {
      providerRequests += 1;
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          response_format?: { json_schema?: { name?: string } };
          messages?: Array<{
            content?: Array<{ kind?: string; base64?: string }>;
          }>;
        };
        const name = body.response_format?.json_schema?.name;
        if (name === 'document.vision_field.v1') {
          capturedVisionBase64 =
            JSON.stringify(body).match(/iVBORw0KGgo[A-Za-z0-9+/=]+/)?.[0] ?? null;
          json(response, {
            id: `f85-${providerRequests}`,
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    values: [
                      { field: 'supplier_name', value: 'Vision Supplier', confidence: 95, reviewReason: null },
                      { field: 'invoice_number', value: 'INV-F85', confidence: 95, reviewReason: null },
                      { field: 'currency', value: 'EUR', confidence: 95, reviewReason: null },
                      { field: 'net_amount_minor', value: '1000', confidence: 90, reviewReason: null },
                      { field: 'tax_amount_minor', value: '200', confidence: 90, reviewReason: null },
                      { field: 'gross_amount_minor', value: '1200', confidence: 90, reviewReason: null },
                    ],
                  }),
                },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 20, completion_tokens: 10, cost: 0.00002 },
          });
          return;
        }
        const content =
          name === 'document.classification.v1'
            ? JSON.stringify({ kind: 'invoice', evidenceIds: [], missingFields: [] })
            : JSON.stringify({
                kind: 'invoice',
                fields: [
                  { field: 'supplier_name', value: null, source: null, status: 'missing' },
                  { field: 'invoice_number', value: null, source: null, status: 'missing' },
                  { field: 'currency', value: null, source: null, status: 'missing' },
                  { field: 'net_amount_minor', value: null, source: null, status: 'missing' },
                  { field: 'tax_amount_minor', value: null, source: null, status: 'missing' },
                  { field: 'gross_amount_minor', value: null, source: null, status: 'missing' },
                ],
              });
        json(response, {
          id: `f85-${providerRequests}`,
          choices: [{ message: { content }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.00001 },
        });
      });
    };
    const created = await commandService().create({
      documentId: document.documentId,
      body: { admissionId },
      idempotencyKey: 'f85-job-vision',
    });
    const result = await runner(true).processNext();
    expect(result).toBe('succeeded');
    const visionJob = await superuser.query(
      `SELECT vision_status, vision_reason FROM nexus.structured_extraction_jobs WHERE id = $1`,
      [created.job.id],
    );
    expect(visionJob.rows[0]).toMatchObject({
      vision_status: 'extracted',
      vision_reason: 'Vision values are recorded for human review with no source span.',
    });
    expect(providerRequests).toBe(3);
    expect(capturedVisionBase64).toBe(PNG_1X1.toString('base64'));

    const job = (
      await superuser.query(
        `SELECT vision_status, vision_reason, review_required, revision_id
         FROM nexus.structured_extraction_jobs WHERE id = $1`,
        [created.job.id],
      )
    ).rows[0] as {
      vision_status: string;
      vision_reason: string;
      review_required: boolean;
      revision_id: string;
    };
    expect(job.vision_status).toBe('extracted');
    expect(job.review_required).toBe(true);
    const field = (
      await superuser.query(
        `SELECT value, status, source_page, alternatives, vision_page FROM nexus.document_extraction_fields
         WHERE revision_id = $1 AND field = 'invoice_number'`,
        [job.revision_id],
      )
    ).rows[0] as {
      value: string | null;
      status: string;
      source_page: number | null;
      alternatives: string[];
      vision_page: number | null;
    };
    expect(field).toMatchObject({
      value: null,
      status: 'ambiguous',
      source_page: null,
    });
    expect(field.alternatives).toContain('INV-F85');
    expect(field.vision_page).toBe(1);
  });

  it('records unavailable vision and keeps a budget-bound denial typed', async () => {
    await seedLiveValidation('models-live-f85-r5');
    const admissionId = await documentAdmission({
      mode: 'live',
      key: 'f85-admission-unavailable',
      maxMicrousd: '50000',
    });
    const document = await seedDocument({
      status: 'needs_review',
      mediaType: 'image/png',
      bytes: PNG_1X1,
      text: '',
    });
    handler = (request, response) => {
      providerRequests += 1;
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          response_format?: { json_schema?: { name?: string } };
        };
        const name = body.response_format?.json_schema?.name;
        const content =
          name === 'document.classification.v1'
            ? JSON.stringify({ kind: 'invoice', evidenceIds: [], missingFields: [] })
            : JSON.stringify({
                kind: 'invoice',
                fields: [
                  { field: 'supplier_name', value: null, source: null, status: 'missing' },
                ],
              });
        json(response, {
          id: `f85-${providerRequests}`,
          choices: [{ message: { content }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.00001 },
        });
      });
    };
    const created = await commandService().create({
      documentId: document.documentId,
      body: { admissionId },
      idempotencyKey: 'f85-job-unavailable',
    });
    expect(await runner(false).processNext()).toBe('succeeded');
    expect(providerRequests).toBe(2);
    const job = (
      await superuser.query(
        `SELECT vision_status, vision_reason FROM nexus.structured_extraction_jobs WHERE id = $1`,
        [created.job.id],
      )
    ).rows[0] as { vision_status: string; vision_reason: string };
    expect(job.vision_status).toBe('unavailable');
    expect(job.vision_reason).toContain('VISION_PRICING_UNKNOWN');

    const tinyAdmission = await documentAdmission({
      mode: 'live',
      key: 'f85-admission-tiny',
      maxMicrousd: '1',
    });
    const second = await seedDocument({
      status: 'ready',
      mediaType: 'text/plain',
      bytes: Buffer.from('Budget-bound extraction source.'),
      text: 'Budget-bound extraction source.',
    });
    providerRequests = 0;
    const denied = await commandService().create({
      documentId: second.documentId,
      body: { admissionId: tinyAdmission },
      idempotencyKey: 'f85-job-tiny',
    });
    expect(await runner(false).processNext()).toBe('failed');
    expect(await runner(false).processNext()).toBe('idle');
    expect(await runner(false).processNext()).toBe('idle');
    expect(providerRequests).toBe(0);
    const deniedJob = (
      await superuser.query(
        `SELECT state, error_class FROM nexus.structured_extraction_jobs WHERE id = $1`,
        [denied.job.id],
      )
    ).rows[0] as { state: string; error_class: string };
    expect(deniedJob.state).toBe('failed');
    expect(deniedJob.error_class).toMatch(/MODEL_BUDGET/);
  });

  it('reports unavailable vision and refuses attached or replay jobs safely', async () => {
    const replayAdmission = await documentAdmission({
      mode: 'replay',
      key: 'f85-admission-replay',
      maxMicrousd: '50000',
    });
    const document = await seedDocument({
      status: 'needs_review',
      mediaType: 'image/png',
      bytes: PNG_1X1,
      text: '',
    });
    handler = (request, response) => {
      providerRequests += 1;
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          response_format?: { json_schema?: { name?: string } };
        };
        const name = body.response_format?.json_schema?.name;
        const content =
          name === 'document.classification.v1'
            ? JSON.stringify({ kind: 'invoice', evidenceIds: [], missingFields: [] })
            : JSON.stringify({
                kind: 'invoice',
                fields: [
                  { field: 'supplier_name', value: null, source: null, status: 'missing' },
                ],
              });
        json(response, {
          id: `f85-${providerRequests}`,
          choices: [{ message: { content }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.00001 },
        });
      });
    };
    const created = await commandService().create({
      documentId: document.documentId,
      body: { admissionId: replayAdmission },
      idempotencyKey: 'f85-job-replay',
    });
    // Replay has no recorded record for this synthetic prompt, so the bounded
    // attempts fail without falling back to live or calling a provider.
    expect(await runner(false).processNext()).toBe('failed');
    expect(await runner(false).processNext()).toBe('idle');
    expect(await runner(false).processNext()).toBe('idle');
    expect(providerRequests).toBe(0);
    const job = (
      await superuser.query(
        `SELECT mode, state, error_class FROM nexus.structured_extraction_jobs WHERE id = $1`,
        [created.job.id],
      )
    ).rows[0] as { mode: string; state: string; error_class: string };
    expect(job.mode).toBe('replay');
    expect(job.state).toBe('failed');
    expect(job.error_class).toMatch(/MODEL_/);

    await superuser.query(
      `INSERT INTO nexus.cases (id, sandbox_id, title, summary, status, version, created_at, updated_at)
       VALUES ('00000000-0000-4000-8000-0000000000f5', $1, 'F85 attached case', NULL,
               'new', 1, clock_timestamp(), clock_timestamp())
       ON CONFLICT (id) DO NOTHING`,
      [SANDBOX_ID],
    );
    await seedLiveValidation('models-live-f85-r4');
    const attached = await seedDocument({
      status: 'ready',
      mediaType: 'text/plain',
      bytes: Buffer.from('Attached document content.'),
      text: 'Attached document content.',
      caseId: '00000000-0000-4000-8000-0000000000f5',
    });
    await expect(
      commandService().create({
        documentId: attached.documentId,
        body: { admissionId: await documentAdmission({ mode: 'live', key: 'f85-admission-attached', maxMicrousd: '50000' }) },
        idempotencyKey: 'f85-job-attached',
      }),
    ).rejects.toMatchObject({ code: 'DOCUMENT_OWNED_BY_CASE' });
  });
});
