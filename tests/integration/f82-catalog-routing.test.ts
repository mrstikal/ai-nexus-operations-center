import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Client, Pool as PgPoolType } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ModelConfigAdminService,
  buildModelRevision,
  type ModelConfigAdminStore,
} from '@nexus/application/admin/model-config';
import {
  effectiveCatalog,
  importCatalogSnapshot,
} from '@nexus/application/admin/model-catalog';
import {
  ModelPreflightProcessor,
  modelPreflightStore,
} from '@nexus/application/admin/model-preflight';
import {
  RuntimeCapabilitiesService,
  loadFeatures,
} from '@nexus/application/admin/runtime-capabilities';
import { createNexusDb } from '@nexus/db/connection';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import {
  createAdminModelCandidateStore,
  createModelConfigValidationStore,
  createRuntimeCapabilitiesStore,
} from '@nexus/db/repositories/model-config-validations';
import { createModelCatalogStore } from '@nexus/db/repositories/model-catalog';
import { loadEffectivePricingSnapshot } from '../../apps/worker/src/effective-pricing.js';
import { metadataAiPorts, startMetadataFake, type MetadataFake } from '../helpers/f81-metadata-fake.js';

const { Client: PgClient, Pool: PgPool } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const pricingSnapshot = JSON.parse(
  readFileSync(path.join(root, 'config/pricing.snapshot.json'), 'utf8'),
) as Record<string, unknown>;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run through pnpm test:integration F82`);
  }
  return value;
}

let superuser: Client;
let apiClient: Client;
let apiPool: PgPoolType;
let workerPool: PgPoolType;
let apiDb: ReturnType<typeof createNexusDb>;
let workerDb: ReturnType<typeof createNexusDb>;
let fake: MetadataFake;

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
  apiClient = new PgClient({
    host: requiredEnv('NEXUS_TEST_PG_HOST'),
    port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
    database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    user: requiredEnv('NEXUS_TEST_NEXUS_API_USER'),
    password: requiredEnv('NEXUS_TEST_NEXUS_API_PASSWORD'),
    connectionTimeoutMillis: 5000,
  });
  await apiClient.connect();
  apiPool = new PgPool({
    host: requiredEnv('NEXUS_TEST_PG_HOST'),
    port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
    database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    user: requiredEnv('NEXUS_TEST_NEXUS_API_USER'),
    password: requiredEnv('NEXUS_TEST_NEXUS_API_PASSWORD'),
    max: 4,
  });
  apiDb = createNexusDb(apiPool);
  workerPool = new PgPool({
    host: requiredEnv('NEXUS_TEST_PG_HOST'),
    port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
    database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    user: requiredEnv('NEXUS_TEST_NEXUS_WORKER_USER'),
    password: requiredEnv('NEXUS_TEST_NEXUS_WORKER_PASSWORD'),
    max: 4,
  });
  workerDb = createNexusDb(workerPool);
  fake = await startMetadataFake({
    pricingSnapshotPath: path.join(root, 'config/pricing.snapshot.json'),
  });
}, 120_000);

afterAll(async () => {
  await fake?.close();
  await workerPool?.end();
  await apiPool?.end();
  await apiClient?.end();
  await superuser?.end();
});

beforeEach(async () => {
  await superuser.query(
    `TRUNCATE TABLE nexus.model_calls, nexus.budget_accounts,
       nexus.model_lifecycle_operations, nexus.model_validation_attempts,
       nexus.model_runtime_signals, nexus.model_config_validations,
       nexus.model_catalog_snapshots, nexus.workflow_runs CASCADE`,
  );
  fake.reset();
});

function reviewedSnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...(JSON.parse(JSON.stringify(pricingSnapshot)) as Record<string, unknown>),
    revision: 'pricing-f82-refresh',
    checkedAt: new Date().toISOString().slice(0, 10),
    expiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString().slice(0, 10),
    ...overrides,
  };
}

async function importReviewedCatalog(overrides: Record<string, unknown> = {}) {
  return importCatalogSnapshot({
    store: createModelCatalogStore(apiDb),
    sandboxId: SANDBOX_ID,
    actorId: 'f82-admin',
    value: reviewedSnapshot(overrides),
  });
}

function revisionRequest(name: string) {
  return {
    configRevision: name,
    mode: 'live' as const,
    chatModel: 'anthropic/claude-haiku-5.5',
    verifyModel: 'anthropic/claude-sonnet-5.5',
    embedModel: 'openai/text-embedding-3-small',
    fallbackModel: null,
  };
}

async function candidate(name: string, content?: Record<string, unknown>) {
  const configContent =
    content ??
    buildModelRevision(
      revisionRequest(name),
      (
        await effectiveCatalog({
          store: createModelCatalogStore(apiDb),
          sandboxId: SANDBOX_ID,
          checkedIn: pricingSnapshot,
        })
      ).snapshot,
    );
  return createAdminModelCandidateStore(apiDb).saveCandidate({
    sandboxId: SANDBOX_ID,
    configRevision: name,
    mode: 'live',
    configContent,
  });
}

function adminService(): ModelConfigAdminService {
  const validations = createModelConfigValidationStore(apiDb);
  const candidates = createAdminModelCandidateStore(apiDb);
  const store: ModelConfigAdminStore = {
    ...validations,
    saveCandidate: candidates.saveCandidate,
  };
  return new ModelConfigAdminService(store);
}

function processor(): ModelPreflightProcessor {
  const catalog = createModelCatalogStore(workerDb);
  return new ModelPreflightProcessor(
    modelPreflightStore({
      capabilities: createRuntimeCapabilitiesStore(workerDb),
      validations: createModelConfigValidationStore(workerDb),
      latestCatalog: (sandboxId) => catalog.latestForSandbox(sandboxId),
    }),
    metadataAiPorts(),
    {
      baseUrl: fake.baseUrl,
      pricingPath: path.join(root, 'config/pricing.snapshot.json'),
      limitsPath: path.join(root, 'config/limits.json'),
      keyConfigured: () => true,
      signalIntervalMs: 0,
      workerId: 'f82-worker',
    },
  );
}

async function latest() {
  const record = await createModelConfigValidationStore(workerDb).latestForSandbox(SANDBOX_ID);
  if (record === null) {
    throw new Error('expected a model configuration validation');
  }
  return record;
}

async function readyAndActive(name: string) {
  const stored = await candidate(name);
  expect(await processor().processOnce()).toBe(true);
  const validated = await latest();
  expect(validated.id).toBe(stored.id);
  expect(validated.status).toBe('ready');
  const service = adminService();
  const attested = await service.attestPrivacy({
    idempotencyKey: randomUUID(),
    id: validated.id,
    sandboxId: SANDBOX_ID,
    expectedVersion: validated.version,
    expectedConfigHash: validated.configHash,
    actorId: 'f82-admin',
    source: 'F82 reviewed catalog and ZDR-only guardrails',
    zdrOnly: true,
    requestId: `f82-${randomUUID()}`,
  });
  const activated = await service.activate({
    idempotencyKey: randomUUID(),
    id: attested.validation.id,
    sandboxId: SANDBOX_ID,
    expectedVersion: attested.validation.version,
    expectedConfigHash: attested.validation.configHash,
    actorId: 'f82-admin',
    requestId: `f82-${randomUUID()}`,
  });
  return activated.validation;
}

async function capabilities() {
  return new RuntimeCapabilitiesService(
    createRuntimeCapabilitiesStore(apiDb),
    loadFeatures(path.join(root, 'config/features.json')),
    { adapterInstalled: true },
  ).get();
}

describe('F82 catalog refresh, role routing and complete preflight', () => {
  it('imports a reviewed catalog, pins its identity and preflights role routes without inference', async () => {
    const imported = await importReviewedCatalog();
    expect(imported.view.source).toBe('admin-import');
    expect(imported.view.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(imported.view.providerConstraints).toEqual(['azure']);

    const catalog = await effectiveCatalog({
      store: createModelCatalogStore(apiDb),
      sandboxId: SANDBOX_ID,
      checkedIn: pricingSnapshot,
    });
    expect(catalog.view.revision).toBe('pricing-f82-refresh');

    const stored = await candidate('live-f82-catalog');
    expect(await processor().processOnce()).toBe(true);
    const validated = await latest();
    expect(validated.id).toBe(stored.id);
    expect(validated.status).toBe('ready');
    expect(validated.catalogRevision).toBe('pricing-f82-refresh');
    expect(validated.catalogHash).toBe(imported.view.contentHash);
    expect(validated.catalogCheckedAt).not.toBeNull();

    const checks = validated.routeChecks as Array<{
      role: string;
      kind: string;
      status: string;
      upstreamProvider: string;
      contextTokens: number | null;
      embeddingDimensions: number | null;
    }>;
    expect(checks.filter((check) => check.kind === 'primary')).toHaveLength(7);
    expect(checks.every((check) => check.status === 'ok')).toBe(true);
    expect(checks.find((check) => check.role === 'embed')?.embeddingDimensions).toBe(1536);
    expect(checks.every((check) => check.upstreamProvider === 'Azure')).toBe(true);
    expect(checks.every((check) => (check.contextTokens ?? 0) > 0)).toBe(true);

    // Refresh/preflight only used metadata GETs; no chat or embedding request.
    expect(fake.requests.length).toBeGreaterThan(0);
    expect(fake.requests.every((request) => request.method === 'GET')).toBe(true);
    expect(fake.requests.every((request) => request.path.includes('/endpoints'))).toBe(true);

    const active = await readyAndActive('live-f82-active');
    expect(active.catalogHash).toBe(imported.view.contentHash);
    const runtime = await capabilities();
    expect(runtime.liveReady).toBe(true);
    expect(runtime.operations.find((entry) => entry.operation === 'assistant')?.ready).toBe(true);
    expect(
      runtime.operations.find((entry) => entry.operation === 'consequential_workflow')?.ready,
    ).toBe(true);
  });

  it('rejects changed provider routes, incomplete catalogs, unpriced routes and stale metadata precisely', async () => {
    await importReviewedCatalog();
    fake.setModel('anthropic/claude-haiku-5.5', {
      endpoints: [
        {
          providerName: 'OtherCloud',
          contextLength: 200000,
          promptUsdPerMillion: '0.10',
          completionUsdPerMillion: '0.50',
          supportedParameters: ['response_format', 'stream', 'tools', 'vision'],
          inputModalities: ['text', 'image'],
        },
      ],
    });
    await candidate('live-f82-provider');
    expect(await processor().processOnce()).toBe(true);
    let record = await latest();
    expect(record.status).toBe('rejected');
    let checks = record.routeChecks as Array<{ code: string }>;
    expect(checks.some((check) => check.code === 'PROVIDER_MISMATCH')).toBe(true);

    fake.reset();
    fake.setModelStatus('anthropic/claude-sonnet-5.5', 404);
    await candidate('live-f82-missing');
    expect(await processor().processOnce()).toBe(true);
    record = await latest();
    expect(record.status).toBe('rejected');
    checks = record.routeChecks as Array<{ code: string }>;
    expect(checks.some((check) => check.code === 'ENDPOINT_MISSING')).toBe(true);

    fake.reset();
    fake.setModel('anthropic/claude-sonnet-5.5', {
      endpoints: [
        {
          providerName: 'Azure',
          contextLength: 200000,
          promptUsdPerMillion: '99',
          completionUsdPerMillion: '99',
          supportedParameters: ['response_format', 'stream', 'tools', 'vision'],
          inputModalities: ['text', 'image'],
        },
      ],
    });
    await candidate('live-f82-unpriced');
    expect(await processor().processOnce()).toBe(true);
    record = await latest();
    expect(record.status).toBe('rejected');
    checks = record.routeChecks as Array<{ code: string }>;
    expect(checks.some((check) => check.code === 'PRICE_TOO_HIGH')).toBe(true);

    fake.reset();
    await candidate('live-f82-stale');
    await superuser.query(
      `UPDATE nexus.model_catalog_snapshots
       SET checked_at = current_date - 200,
           expires_at = current_date - 100,
           payload = jsonb_set(
             jsonb_set(
               payload,
               '{checkedAt}',
               to_jsonb((current_date - 200)::text)
             ),
             '{expiresAt}',
             to_jsonb((current_date - 100)::text)
           )`,
    );
    expect(await processor().processOnce()).toBe(true);
    record = await latest();
    expect(record.status).toBe('rejected');
    checks = record.routeChecks as Array<{ code: string }>;
    expect(checks.some((check) => check.code === 'SNAPSHOT_STALE')).toBe(true);
  });

  it('rejects a catalog whose embedding route has the wrong dimension', async () => {
    const wrong = reviewedSnapshot();
    const models = wrong['models'] as Record<string, { embeddingDimensions: number | null }>;
    models['openai/text-embedding-3-small']!.embeddingDimensions = 1024;
    await superuser.query(
      `INSERT INTO nexus.model_catalog_snapshots
         (id, sandbox_id, revision, content_hash, checked_at, expires_at,
          provider_constraints, payload, source, imported_by)
       VALUES ($1, $2, 'pricing-f82-wrong-dim', $3,
               current_date, current_date + 90, '["azure"]'::jsonb, $4::jsonb,
               'admin-import', 'f82-admin')`,
      [randomUUID(), SANDBOX_ID, 'c'.repeat(64), JSON.stringify(wrong)],
    );
    await candidate(
      'live-f82-dimension',
      buildModelRevision(revisionRequest('live-f82-dimension'), pricingSnapshot),
    );
    expect(await processor().processOnce()).toBe(true);
    const record = await latest();
    expect(record.status).toBe('rejected');
    const checks = record.routeChecks as Array<{ role: string; code: string }>;
    expect(
      checks.some((check) => check.role === 'embed' && check.code === 'EMBEDDING_DIMENSION'),
    ).toBe(true);
  });

  it('recovers a rejected preflight through the supported retry and keeps the retried catalog pin', async () => {
    const imported = await importReviewedCatalog();
    fake.setFailure(500);
    const stored = await candidate('live-f82-retry');
    expect(await processor().processOnce()).toBe(true);
    let record = await latest();
    expect(record.id).toBe(stored.id);
    expect(record.status).toBe('rejected');
    expect(record.catalogHash).toBe(imported.view.contentHash);

    const retried = await adminService().retry({
      idempotencyKey: randomUUID(),
      id: record.id,
      sandboxId: SANDBOX_ID,
      expectedVersion: record.version,
      expectedConfigHash: record.configHash,
      actorId: 'f82-admin',
      requestId: 'f82-retry',
    });
    expect(retried.validation.status).toBe('candidate');

    fake.reset();
    expect(await processor().processOnce()).toBe(true);
    record = await latest();
    expect(record.status).toBe('ready');
    expect(record.catalogHash).toBe(imported.view.contentHash);
  });

  it('keeps a failed reviewer route from blocking assistant readiness but blocks consequential live', async () => {
    await importReviewedCatalog();
    const active = await readyAndActive('live-f82-reviewer');
    const checks = active.routeChecks as Array<Record<string, unknown>>;
    const edited = checks.map((check) =>
      check['role'] === 'verify'
        ? { ...check, status: 'error', code: 'CAPABILITY_MISSING', message: 'reviewer route failed' }
        : check,
    );
    await superuser.query(
      `UPDATE nexus.model_config_validations SET route_checks = $1::jsonb WHERE id = $2`,
      [JSON.stringify(edited), active.id],
    );
    const runtime = await capabilities();
    expect(runtime.liveReady).toBe(true);
    expect(runtime.operations.find((entry) => entry.operation === 'assistant')?.ready).toBe(true);
    expect(
      runtime.operations.find((entry) => entry.operation === 'consequential_workflow')?.ready,
    ).toBe(false);
    expect(
      runtime.operations
        .find((entry) => entry.operation === 'consequential_workflow')
        ?.blockers.some((blocker) => blocker.code === 'ROUTE_CHECK_FAILED'),
    ).toBe(true);
    expect(
      runtime.operations
        .find((entry) => entry.operation === 'vision')
        ?.blockers.some((blocker) => blocker.code === 'FEATURE_DISABLED'),
    ).toBe(true);
    const indexing = runtime.operations.find((entry) => entry.operation === 'indexing');
    expect(indexing?.ready).toBe(true);
    expect(indexing?.blockers).toEqual([]);
    const hybridQuery = runtime.operations.find((entry) => entry.operation === 'hybrid_query');
    expect(hybridQuery?.ready).toBe(true);
  });

  it('pins the same checked-in catalog hash in the admin view and validation row', async () => {
    const view = await effectiveCatalog({
      store: createModelCatalogStore(apiDb),
      sandboxId: SANDBOX_ID,
      checkedIn: pricingSnapshot,
    });
    await candidate('live-f82-default-hash');
    expect(await processor().processOnce()).toBe(true);
    const record = await latest();
    expect(record.catalogRevision).toBe(view.view.revision);
    expect(record.catalogHash).toBe(view.view.contentHash);
  });

  it('resolves an imported embed model through the worker effective catalog', async () => {
    const value = reviewedSnapshot();
    (value['roleModels'] as Record<string, string>)['embed'] =
      'openai/text-embedding-3-large';
    (value['models'] as Record<string, unknown>)['openai/text-embedding-3-large'] = {
      inputUsdPerMillion: '0.02',
      outputUsdPerMillion: '0',
      contextTokens: 8192,
      capabilities: ['embedding'],
      embeddingDimensions: 1536,
    };
    await importCatalogSnapshot({
      store: createModelCatalogStore(apiDb),
      sandboxId: SANDBOX_ID,
      actorId: 'f82-admin',
      value,
    });
    const pricing = await loadEffectivePricingSnapshot(workerDb, SANDBOX_ID);
    expect(pricing.roleModels.embed).toBe('openai/text-embedding-3-large');
    expect(pricing.models['openai/text-embedding-3-large']).toBeDefined();
  });

  it('renders an expired effective catalog as stale and accepts a renewal import', async () => {
    const imported = await importReviewedCatalog();
    await superuser.query(
      `UPDATE nexus.model_catalog_snapshots
       SET expires_at = current_date - 1,
           checked_at = current_date - 30,
           payload = jsonb_set(
             jsonb_set(payload, '{expiresAt}', to_jsonb((current_date - 1)::text)),
             '{checkedAt}',
             to_jsonb((current_date - 30)::text)
           )`,
    );
    const expired = await effectiveCatalog({
      store: createModelCatalogStore(apiDb),
      sandboxId: SANDBOX_ID,
      checkedIn: pricingSnapshot,
    });
    expect(expired.view.source).toBe('admin-import');
    expect(expired.view.stale).toBe(true);
    expect(expired.view.revision).toBe(imported.view.revision);
    expect(
      expired.snapshot.expiresAt < new Date().toISOString().slice(0, 10),
    ).toBe(true);

    const renewed = await importReviewedCatalog({
      revision: 'pricing-f82-renewed',
      expiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString().slice(0, 10),
    });
    expect(renewed.view.stale).toBe(false);
    const effective = await effectiveCatalog({
      store: createModelCatalogStore(apiDb),
      sandboxId: SANDBOX_ID,
      checkedIn: pricingSnapshot,
    });
    expect(effective.view.revision).toBe('pricing-f82-renewed');
    expect(effective.view.stale).toBe(false);
  });

  it('rejects a changed catalog revision with the same name and keeps API writes scoped', async () => {
    await importReviewedCatalog();
    await importReviewedCatalog({
      revision: 'pricing-f82-other',
      expiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString().slice(0, 10),
    });
    await expect(
      importCatalogSnapshot({
        store: createModelCatalogStore(apiDb),
        sandboxId: SANDBOX_ID,
        actorId: 'f82-admin',
        value: reviewedSnapshot({ expiresAt: new Date(Date.now() + 60 * 86_400_000).toISOString().slice(0, 10) }),
      }),
    ).rejects.toMatchObject({ code: 'CATALOG_CONFLICT' });

    await expect(
      workerPool.query(
        `INSERT INTO nexus.model_catalog_snapshots
           (id, sandbox_id, revision, content_hash, checked_at, expires_at,
            provider_constraints, payload, source, imported_by)
         VALUES ($1, $2, 'worker-forged', $3, current_date, current_date + 1,
                 '["azure"]'::jsonb, '{}'::jsonb, 'admin-import', 'worker')`,
        [randomUUID(), SANDBOX_ID, 'd'.repeat(64)],
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });
});
