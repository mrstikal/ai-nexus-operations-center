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
import { metadataAiPorts, startMetadataFake, type MetadataFake } from '../helpers/f81-metadata-fake.js';

const { Client: PgClient, Pool: PgPool } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const SECRET_CANARY = 'f81-secret-canary-not-for-output';
const pricingSnapshot = JSON.parse(
  readFileSync(path.join(root, 'config/pricing.snapshot.json'), 'utf8'),
) as unknown;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run through pnpm test:integration F81`);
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
       nexus.workflow_runs CASCADE`,
  );
  fake.reset();
});

function contentFor(name: string): Record<string, unknown> {
  return buildModelRevision(
    {
      configRevision: name,
      mode: 'live',
      chatModel: 'anthropic/claude-haiku-5.5',
      verifyModel: 'anthropic/claude-sonnet-5.5',
      embedModel: 'openai/text-embedding-3-small',
      fallbackModel: null,
    },
    pricingSnapshot,
  );
}

async function candidate(name: string, mode: 'live' | 'replay' = 'live') {
  return createAdminModelCandidateStore(apiDb).saveCandidate({
    sandboxId: SANDBOX_ID,
    configRevision: name,
    mode,
    configContent:
      mode === 'replay'
        ? { revision: name, mode: 'replay', roles: {}, fallback: null }
        : contentFor(name),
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

function processor(
  options: {
    readonly keyConfigured?: boolean;
    readonly signalIntervalMs?: number;
  } = {},
): ModelPreflightProcessor {
  return new ModelPreflightProcessor(
    modelPreflightStore({
      capabilities: createRuntimeCapabilitiesStore(workerDb),
      validations: createModelConfigValidationStore(workerDb),
    }),
    metadataAiPorts(),
    {
      baseUrl: fake.baseUrl,
      pricingPath: path.join(root, 'config/pricing.snapshot.json'),
      limitsPath: path.join(root, 'config/limits.json'),
      keyConfigured: () => options.keyConfigured ?? true,
      signalIntervalMs: options.signalIntervalMs ?? 0,
      workerId: 'f81-worker',
    },
  );
}

async function latest(sandboxId = SANDBOX_ID) {
  const record = await createModelConfigValidationStore(workerDb).latestForSandbox(sandboxId);
  if (record === null) {
    throw new Error('expected a model configuration validation');
  }
  return record;
}

async function readyCandidate(name: string) {
  const record = await candidate(name);
  const processed = await processor().processOnce();
  expect(processed).toBe(true);
  const validated = await latest();
  expect(validated.id).toBe(record.id);
  expect(validated.status).toBe('ready');
  return validated;
}

async function attest(
  service: ModelConfigAdminService,
  record: { id: string; version: number; configHash: string },
  idempotencyKey = randomUUID(),
) {
  return service.attestPrivacy({
    idempotencyKey,
    id: record.id,
    sandboxId: SANDBOX_ID,
    expectedVersion: record.version,
    expectedConfigHash: record.configHash,
    actorId: 'f81-admin',
    source: 'Administrator confirmed ZDR-only account guardrails',
    zdrOnly: true,
    requestId: `f81-${randomUUID()}`,
  });
}

async function activate(
  service: ModelConfigAdminService,
  record: { id: string; version: number; configHash: string },
  idempotencyKey = randomUUID(),
) {
  return service.activate({
    idempotencyKey,
    id: record.id,
    sandboxId: SANDBOX_ID,
    expectedVersion: record.version,
    expectedConfigHash: record.configHash,
    actorId: 'f81-admin',
    requestId: `f81-${randomUUID()}`,
  });
}

async function capabilities() {
  return new RuntimeCapabilitiesService(
    createRuntimeCapabilitiesStore(apiDb),
    loadFeatures(path.join(root, 'config/features.json')),
    { adapterInstalled: true },
  ).get();
}

describe('F81 model lifecycle, worker key packaging and readiness', () => {
  it('creates, validates, attests and activates a live revision with zero inference requests', async () => {
    const stored = await candidate('live-f81-a');
    expect(stored.status).toBe('candidate');

    const processed = await processor().processOnce();
    expect(processed).toBe(true);
    const validated = await latest();
    expect(validated.id).toBe(stored.id);
    expect(validated.status).toBe('ready');
    expect(validated.keyConfigured).toBe(true);
    expect(validated.validatedAt).not.toBeNull();
    expect(validated.expiresAt).toBe('2027-05-26T00:00:00.000Z');

    const attempts = await createModelConfigValidationStore(workerDb).recentAttempts(
      SANDBOX_ID,
      10,
    );
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.outcome).toBe('ready');
    expect(attempts[0]?.workerId).toBe('f81-worker');

    const service = adminService();
    const attested = await attest(service, validated);
    expect(attested.validation.privacyZdrOnly).toBe(true);
    expect(attested.validation.privacyAttestedConfigHash).toBe(validated.configHash);

    const activated = await activate(service, attested.validation);
    expect(activated.validation.status).toBe('active');
    expect(activated.validation.activatedAt).not.toBeNull();

    // Activation and readiness made no inference request; the fake only served
    // metadata GETs for the unique configured models.
    expect(fake.requests.length).toBeGreaterThan(0);
    expect(fake.requests.every((request) => request.method === 'GET')).toBe(true);
    expect(
      fake.requests.every((request) => request.path.includes('/endpoints')),
    ).toBe(true);

    await processor({ signalIntervalMs: 0 }).processOnce();
    const runtime = await capabilities();
    expect(runtime.liveReady).toBe(true);
    expect(runtime.mode).toBe('live');
    expect(runtime.blockers).toEqual([]);
    expect(runtime.workerSignal?.keyConfigured).toBe(true);
    expect(runtime.workerSignal?.liveReady).toBe(true);
    expect(runtime.validation?.configHash).toBe(validated.configHash);
  });

  it('blocks readiness when a fresh worker signal reports not ready', async () => {
    const ready = await readyCandidate('live-f81-not-ready');
    const service = adminService();
    const attested = await attest(service, ready);
    const activated = await activate(service, attested.validation);
    await createModelConfigValidationStore(workerDb).writeSignal({
      sandboxId: SANDBOX_ID,
      keyConfigured: true,
      liveReady: false,
      configRevision: activated.validation.configRevision,
      configHash: activated.validation.configHash,
    });
    const runtime = await capabilities();
    expect(runtime.liveReady).toBe(false);
    expect(
      runtime.blockers.some((blocker) => blocker.code === 'WORKER_NOT_READY'),
    ).toBe(true);
  });

  it('requires immutable identity, rejects stale/conflicting commands and replays idempotent ones', async () => {
    const ready = await readyCandidate('live-f81-b');
    const service = adminService();

    await expect(
      service.attestPrivacy({
        idempotencyKey: randomUUID(),
        id: ready.id,
        sandboxId: SANDBOX_ID,
        expectedVersion: ready.version,
        expectedConfigHash: 'f'.repeat(64),
        actorId: 'f81-admin',
        source: 'hash mismatch',
        zdrOnly: true,
        requestId: 'f81-mismatch',
      }),
    ).rejects.toMatchObject({ code: 'CONFIG_MISMATCH' });

    await expect(
      service.command({
        idempotencyKey: randomUUID(),
        sandboxId: SANDBOX_ID,
        validationId: ready.id,
        action: 'attest',
        expectedVersion: ready.version - 1,
        expectedConfigHash: ready.configHash,
        actorId: 'f81-admin',
        source: 'stale version',
        zdrOnly: true,
        requestId: 'f81-stale',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_TRANSITION' });

    const key = randomUUID();
    const attested = await attest(service, ready, key);
    expect(attested.operation.idempotent).toBe(false);
    const replayed = await attest(service, { ...ready, version: ready.version }, key);
    expect(replayed.idempotent).toBe(true);
    expect(replayed.operation.idempotent).toBe(true);
    expect(replayed.validation.version).toBe(attested.validation.version);

    await expect(
      service.attestPrivacy({
        idempotencyKey: key,
        id: ready.id,
        sandboxId: SANDBOX_ID,
        expectedVersion: ready.version,
        expectedConfigHash: ready.configHash,
        actorId: 'f81-admin',
        source: 'A corrected attestation source after a timeout',
        zdrOnly: true,
        requestId: 'f81-source-conflict',
      }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });

    await expect(
      service.command({
        idempotencyKey: key,
        sandboxId: SANDBOX_ID,
        validationId: ready.id,
        action: 'activate',
        expectedVersion: ready.version,
        expectedConfigHash: ready.configHash,
        actorId: 'f81-admin',
        source: null,
        zdrOnly: false,
        requestId: 'f81-conflict',
      }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });

    const [left, right] = await Promise.allSettled([
      activate(service, attested.validation),
      activate(service, attested.validation),
    ]);
    const fulfilled = [left, right].filter((result) => result.status === 'fulfilled');
    const rejected = [left, right].filter((result) => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      code: 'INVALID_TRANSITION',
    });
  });

  it('refuses attestation during worker validation so the preflight result is never discarded', async () => {
    const stored = await candidate('live-f81-attest-race');
    const store = createModelConfigValidationStore(workerDb);
    const claimed = await store.claimCandidate({ sandboxId: SANDBOX_ID, limit: 5 });
    expect(claimed?.id).toBe(stored.id);
    const attempt = await store.beginAttempt({
      validationId: claimed!.id,
      sandboxId: SANDBOX_ID,
      configRevision: claimed!.configRevision,
      configHash: claimed!.configHash,
      workerId: 'f81-race-worker',
    });

    const service = adminService();
    await expect(attest(service, claimed!)).rejects.toMatchObject({
      code: 'INVALID_TRANSITION',
    });

    const completed = await store.completeValidation({
      id: claimed!.id,
      sandboxId: SANDBOX_ID,
      expectedVersion: claimed!.version,
      status: 'ready',
      keyConfigured: true,
      routeChecks: [
        {
          role: 'classify',
          model: 'anthropic/claude-haiku-5.5',
          provider: 'azure',
          status: 'ok',
          code: null,
          message: null,
        },
      ],
      expiresAt: null,
      attemptId: attempt.id,
    });
    expect(completed?.status).toBe('ready');
    const attempts = await store.recentAttempts(SANDBOX_ID, 10);
    expect(attempts[0]?.outcome).toBe('ready');
    expect(attempts.some((entry) => entry.outcome === 'abandoned')).toBe(false);
  });

  it('keeps the current active revision while a candidate is inspected and replaces it atomically', async () => {
    const service = adminService();
    const first = await readyCandidate('live-f81-active-a');
    const firstActive = await activate(service, (await attest(service, first)).validation);
    expect(firstActive.validation.status).toBe('active');

    const runId = randomUUID();
    const caseId = randomUUID();
    const inboxId = randomUUID();
    const eventId = randomUUID();
    await superuser.query(
      `INSERT INTO nexus.cases
         (id, sandbox_id, title, summary, status, version, created_at, updated_at)
       VALUES ($1, $2, 'F81 pinning', NULL, 'new', 1, clock_timestamp(), clock_timestamp())`,
      [caseId, SANDBOX_ID],
    );
    await superuser.query(
      `INSERT INTO nexus.event_inbox
         (id, sandbox_id, consumer_name, event_id, event_type, producer,
          correlation_id, causation_id, occurred_at, envelope, dispatch_state,
          attempt_count, next_attempt_at, received_at, updated_at)
       VALUES ($1, $2, 'nexus.worker.events.v1', $3, 'nexus.case.created.v1', 'api',
               'f81-pin', NULL, clock_timestamp(), '{}'::jsonb, 'scheduled', 0,
               clock_timestamp(), clock_timestamp(), clock_timestamp())`,
      [inboxId, SANDBOX_ID, eventId],
    );
    await superuser.query(
      `INSERT INTO nexus.workflow_runs (
         id, sandbox_id, case_id, inbox_id, trigger_event_id, trigger_event_type,
         definition_name, definition_version, status, ingress, ingress_hash, effective_at,
         wait_reason, policy_revision, model_revision, config_revision, prompt_revision,
         active_ms_limit, active_ms_used, deadline_at, cancel_requested, resume_cause,
         cancel_cause, partial_effects, last_error, version, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, 'nexus.case.created.v1',
         'supply-v1', 'v1', 'queued', '{}'::jsonb, $6, clock_timestamp(),
         NULL, 'northstar-v1', 'live-f81-active-a', 'f11-v1', NULL,
         300000, 0, clock_timestamp() + interval '1 hour', false, NULL, NULL,
         '[]'::jsonb, NULL, 0, clock_timestamp(), clock_timestamp()
       )`,
      [runId, SANDBOX_ID, caseId, inboxId, eventId, 'a'.repeat(64)],
    );

    const second = await readyCandidate('live-f81-active-b');
    const stillActive = await createModelConfigValidationStore(apiDb).activeForSandbox(
      SANDBOX_ID,
    );
    expect(stillActive?.id).toBe(firstActive.validation.id);
    const runtimeWhileCandidateReady = await capabilities();
    expect(runtimeWhileCandidateReady.liveReady).toBe(true);
    expect(runtimeWhileCandidateReady.validation?.configRevision).toBe('live-f81-active-a');

    const replacement = await activate(
      service,
      (await attest(service, second)).validation,
    );
    expect(replacement.validation.status).toBe('active');
    expect(replacement.validation.configRevision).toBe('live-f81-active-b');
    const retired = await createModelConfigValidationStore(apiDb).activeForSandbox(SANDBOX_ID);
    expect(retired?.id).toBe(second.id);
    const oldRow = await superuser.query(
      `SELECT status, retired_at FROM nexus.model_config_validations WHERE id = $1`,
      [firstActive.validation.id],
    );
    expect(oldRow.rows[0]?.status).toBe('retired');
    expect(oldRow.rows[0]?.retired_at).not.toBeNull();
    const pin = await superuser.query(
      `SELECT model_revision FROM nexus.workflow_runs WHERE id = $1`,
      [runId],
    );
    expect(pin.rows[0]?.model_revision).toBe('live-f81-active-a');
  });

  it('refuses expired, unattested or key-missing activation and retries a rejected preflight', async () => {
    const service = adminService();
    const rejected = await candidate('live-f81-retry');
    expect((await processor({ keyConfigured: false }).processOnce())).toBe(true);
    const rejectedRow = await latest();
    expect(rejectedRow.id).toBe(rejected.id);
    expect(rejectedRow.status).toBe('rejected');
    expect(rejectedRow.keyConfigured).toBe(false);
    const attemptsAfterRejection =
      await createModelConfigValidationStore(workerDb).recentAttempts(SANDBOX_ID, 10);
    expect(attemptsAfterRejection[0]?.outcome).toBe('rejected');
    expect(attemptsAfterRejection[0]?.errorCode).toBe('KEY_REQUIRED');

    const attestedRejected = await attest(service, rejectedRow);
    await expect(activate(service, attestedRejected.validation)).rejects.toMatchObject({
      code: 'INVALID_TRANSITION',
    });
    // A row can be ready while the worker-reported key is still absent; the DB
    // command must refuse activation rather than trusting a fabricated readiness.
    await superuser.query(
      `UPDATE nexus.model_config_validations SET status = 'ready' WHERE id = $1`,
      [rejectedRow.id],
    );
    const readyWithoutKey = await latest();
    await expect(activate(service, readyWithoutKey)).rejects.toMatchObject({
      code: 'KEY_REQUIRED',
    });

    const retried = await service.retry({
      idempotencyKey: randomUUID(),
      id: readyWithoutKey.id,
      sandboxId: SANDBOX_ID,
      expectedVersion: readyWithoutKey.version,
      expectedConfigHash: readyWithoutKey.configHash,
      actorId: 'f81-admin',
      requestId: 'f81-retry',
    });
    expect(retried.validation.status).toBe('candidate');
    expect(retried.validation.keyConfigured).toBe(false);
    expect(await processor({ keyConfigured: true }).processOnce()).toBe(true);
    const recovered = await latest();
    expect(recovered.status).toBe('ready');
    expect(recovered.keyConfigured).toBe(true);
    // The immutable content was already attested; only stale worker facts were cleared.
    expect(recovered.privacyZdrOnly).toBe(true);

    await superuser.query(
      `UPDATE nexus.model_config_validations
       SET expires_at = clock_timestamp() - interval '1 minute'
       WHERE id = $1`,
      [recovered.id],
    );
    const expiredRow = await latest();
    await expect(activate(service, expiredRow)).rejects.toMatchObject({
      code: 'VALIDATION_EXPIRED',
    });
    await superuser.query(
      `UPDATE nexus.model_config_validations SET expires_at = NULL WHERE id = $1`,
      [recovered.id],
    );
    const restored = await latest();
    const active = await activate(service, restored);
    expect(active.validation.status).toBe('active');
  });

  it('makes worker claiming and recovery deterministic across overlapping workers', async () => {
    await candidate('live-f81-race');
    const store = createModelConfigValidationStore(workerDb);
    const [first, second] = await Promise.all([
      store.claimCandidate({ sandboxId: SANDBOX_ID, limit: 5 }),
      store.claimCandidate({ sandboxId: SANDBOX_ID, limit: 5 }),
    ]);
    const claimed = first ?? second;
    expect(claimed).not.toBeNull();
    expect([first, second].filter((value) => value !== null)).toHaveLength(1);
    await store.beginAttempt({
      validationId: claimed!.id,
      sandboxId: SANDBOX_ID,
      configRevision: claimed!.configRevision,
      configHash: claimed!.configHash,
      workerId: 'f81-lost-worker',
    });

    await superuser.query(
      `UPDATE nexus.model_config_validations
       SET updated_at = clock_timestamp() - interval '5 minutes'
       WHERE id = $1`,
      [claimed!.id],
    );
    const reclaimed = await store.claimCandidate({ sandboxId: SANDBOX_ID, limit: 5 });
    expect(reclaimed?.previousStatus).toBe('validating');
    await store.abandonOpenAttempts(reclaimed!.id);
    const attempt = await store.beginAttempt({
      validationId: reclaimed!.id,
      sandboxId: SANDBOX_ID,
      configRevision: reclaimed!.configRevision,
      configHash: reclaimed!.configHash,
      workerId: 'f81-recovery-worker',
    });
    const lost = await store.completeValidation({
      id: reclaimed!.id,
      sandboxId: SANDBOX_ID,
      expectedVersion: claimed!.version,
      status: 'ready',
      keyConfigured: true,
      routeChecks: [],
      expiresAt: null,
      attemptId: attempt.id,
    });
    expect(lost).toBeNull();
    const current = await latest();
    const completed = await store.completeValidation({
      id: current.id,
      sandboxId: SANDBOX_ID,
      expectedVersion: current.version,
      status: 'ready',
      keyConfigured: true,
      routeChecks: [],
      expiresAt: null,
      attemptId: attempt.id,
    });
    expect(completed?.status).toBe('ready');
    const attempts = await store.recentAttempts(SANDBOX_ID, 10);
    expect(attempts.map((entry) => entry.outcome).sort()).toEqual(['abandoned', 'ready']);
  });

  it('replays without a key and keeps the key value out of admin-visible records', async () => {
    const replayCandidate = await candidate('replay-f81', 'replay');
    const requestsBefore = fake.requests.length;
    expect(await processor({ keyConfigured: false }).processOnce()).toBe(true);
    const replayReady = await latest();
    expect(replayReady.id).toBe(replayCandidate.id);
    expect(replayReady.status).toBe('ready');
    expect(replayReady.keyConfigured).toBe(false);
    expect(fake.requests.length).toBe(requestsBefore);

    const previous = process.env['OPENROUTER_API_KEY'];
    process.env['OPENROUTER_API_KEY'] = SECRET_CANARY;
    try {
      await candidate('live-f81-canary');
      const keyProcessor = new ModelPreflightProcessor(
        modelPreflightStore({
          capabilities: createRuntimeCapabilitiesStore(workerDb),
          validations: createModelConfigValidationStore(workerDb),
        }),
        metadataAiPorts(),
        {
          baseUrl: fake.baseUrl,
          pricingPath: path.join(root, 'config/pricing.snapshot.json'),
          limitsPath: path.join(root, 'config/limits.json'),
          signalIntervalMs: 0,
        },
      );
      expect(await keyProcessor.processOnce()).toBe(true);
    } finally {
      if (previous === undefined) {
        delete process.env['OPENROUTER_API_KEY'];
      } else {
        process.env['OPENROUTER_API_KEY'] = previous;
      }
    }
    const service = adminService();
    const serialized = JSON.stringify({
      revisions: await service.revisions(SANDBOX_ID),
      attempts: await service.attempts(SANDBOX_ID),
      signal: await service.workerSignal(SANDBOX_ID),
    });
    expect(serialized).not.toContain(SECRET_CANARY);
    expect(serialized).not.toContain('OPENROUTER_API_KEY');
  });

  it('keeps API writes scoped and exposes typed readiness blockers', async () => {
    const noValidation = await capabilities();
    expect(noValidation.liveReady).toBe(false);
    expect(noValidation.blockers[0]?.code).toBe('NO_VALIDATION');

    await expect(
      apiClient.query(
        `INSERT INTO nexus.model_config_validations
           (id, sandbox_id, config_revision, config_hash, mode, status,
            config_content, route_checks, privacy_zdr_only, version,
            created_at, updated_at)
         VALUES ($1, $2, 'api-forged', $3, 'live', 'ready', '{}'::jsonb,
                 '[]'::jsonb, true, 1, clock_timestamp(), clock_timestamp())`,
        [randomUUID(), SANDBOX_ID, 'a'.repeat(64)],
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      apiClient.query(
        `UPDATE nexus.model_config_validations SET status = 'ready'`,
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      apiClient.query(
        `INSERT INTO nexus.model_validation_attempts
           (id, validation_id, sandbox_id, attempt, config_revision, config_hash,
            worker_id, outcome)
         VALUES ($1, $2, $3, 1, 'forged', $4, 'api', 'ready')`,
        [randomUUID(), randomUUID(), SANDBOX_ID, 'b'.repeat(64)],
      ),
    ).rejects.toMatchObject({ code: '42501' });

    const failed = await candidate('live-f81-blocked');
    const store = createModelConfigValidationStore(workerDb);
    const claimed = await store.claimCandidate({ sandboxId: SANDBOX_ID, limit: 5 });
    await store.completeValidation({
      id: failed.id,
      sandboxId: SANDBOX_ID,
      expectedVersion: claimed!.version,
      status: 'rejected',
      keyConfigured: false,
      routeChecks: [],
      expiresAt: null,
    });
    const blocked = await capabilities();
    expect(blocked.liveReady).toBe(false);
    expect(blocked.blockers.some((blocker) => blocker.code === 'KEY_MISSING')).toBe(true);
    expect(blocked.validation?.configHash).toBe(failed.configHash);

    // A legacy active replay row (pre-F81 rows could carry key/privacy flags)
    // must never make live readiness true.
    const legacy = await candidate('replay-f81-legacy', 'replay');
    await superuser.query(
      `UPDATE nexus.model_config_validations
       SET status = 'active', key_configured = true, privacy_zdr_only = true,
           privacy_attested_at = clock_timestamp(),
           privacy_attested_by = 'legacy-admin',
           privacy_attestation_source = 'legacy replay activation',
           privacy_attested_config_hash = config_hash
       WHERE id = $1`,
      [legacy.id],
    );
    const legacyCapabilities = await capabilities();
    expect(legacyCapabilities.liveReady).toBe(false);
    expect(
      legacyCapabilities.blockers.some((blocker) => blocker.code === 'REPLAY_CONFIGURATION'),
    ).toBe(true);
  });
});
