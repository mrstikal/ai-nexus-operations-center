import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Client, Pool as PgPoolType } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  RuntimeLimitRevisionRequestSchema,
  ModelRevisionRequestSchema,
} from '@nexus/contracts';
import {
  HARD_RUNTIME_LIMITS,
  RuntimeLimitError,
  RuntimeLimitService,
  validateRuntimeLimitConfig,
} from '@nexus/application/admin/limits';
import {
  availableModels,
  buildModelRevision,
  ModelConfigAdminError,
  usdPerMillionToMicrousdPerToken,
} from '@nexus/application/admin/model-config';
import { WorkflowDefinitionRegistry } from '@nexus/application/workflows/definitions';
import { createNexusDb } from '@nexus/db/connection';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createAdminUsageStore } from '@nexus/db/repositories/admin-usage';
import { createModelCallLedger } from '@nexus/db/repositories/model-calls';
import {
  createAdminModelCandidateStore,
  createModelConfigValidationStore,
} from '@nexus/db/repositories/model-config-validations';
import { createRuntimeLimitStore } from '@nexus/db/repositories/runtime-limits';
import { createWorkflowJournal } from '@nexus/db/repositories/workflows';

const { Client: PgClient, Pool: PgPool } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const CONSUMER_NAME = 'nexus.worker.events.v1';
const SECRET_CANARY = 'f50-secret-canary-value-not-for-output';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run through pnpm test:integration F50`);
  }
  return value;
}

const pricingSnapshot = JSON.parse(
  readFileSync(path.join(root, 'config/pricing.snapshot.json'), 'utf8'),
) as unknown;

let superuser: Client;
let apiClient: Client;
let apiPool: PgPoolType | null = null;
let apiDb: ReturnType<typeof createNexusDb>;
let workerPool: PgPoolType | null = null;
let workerDb: ReturnType<typeof createNexusDb>;
let ledger: ReturnType<typeof createModelCallLedger>;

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
  ledger = createModelCallLedger(workerDb);
}, 120_000);

afterAll(async () => {
  await apiPool?.end();
  await workerPool?.end();
  await apiClient?.end();
  await superuser?.end();
});

beforeEach(async () => {
  await superuser.query(
    `TRUNCATE TABLE nexus.model_calls, nexus.budget_accounts,
       nexus.workflow_step_attempts, nexus.workflow_steps, nexus.workflow_jobs,
       nexus.workflow_runs, nexus.event_inbox, nexus.runtime_limit_revisions
     CASCADE`,
  );
});

function limitService(): RuntimeLimitService {
  return new RuntimeLimitService(createRuntimeLimitStore(apiDb));
}

describe('F50 runtime workflow limits', () => {
  it('rejects a limit above the hard ceiling and any security toggle', () => {
    expect(() => validateRuntimeLimitConfig({ maxActiveMs: 600_000, maxStepAttempts: 2 }))
      .toThrowError(/maxActiveMs/);
    expect(() =>
      validateRuntimeLimitConfig({
        maxActiveMs: 60_000,
        maxStepAttempts: 2,
        approvalRequired: false,
      }),
    ).toThrowError(/approvalRequired/);
    expect(HARD_RUNTIME_LIMITS.maxActiveMs).toBe(300_000);
  });

  it('enforces revision identity, stale activation and single active revision', async () => {
    const service = limitService();
    const first = await service.create({
      sandboxId: SANDBOX_ID,
      revision: 'f50-limits-a',
      config: { maxActiveMs: 60_000, maxStepAttempts: 2 },
      actorId: 'f50-admin',
    });
    expect(first.status).toBe('candidate');
    await expect(
      service.create({
        sandboxId: SANDBOX_ID,
        revision: 'f50-limits-a',
        config: { maxActiveMs: 30_000, maxStepAttempts: 1 },
        actorId: 'f50-admin',
      }),
    ).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });

    const active = await service.activate({
      id: first.id,
      sandboxId: SANDBOX_ID,
      expectedVersion: first.version,
    });
    expect(active.status).toBe('active');
    await expect(
      service.activate({
        id: first.id,
        sandboxId: SANDBOX_ID,
        expectedVersion: first.version,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_TRANSITION' });

    const second = await service.create({
      sandboxId: SANDBOX_ID,
      revision: 'f50-limits-b',
      config: { maxActiveMs: 30_000, maxStepAttempts: 1 },
      actorId: 'f50-admin',
    });
    await service.activate({
      id: second.id,
      sandboxId: SANDBOX_ID,
      expectedVersion: second.version,
    });
    const view = await service.view(SANDBOX_ID);
    expect(view.active?.revision).toBe('f50-limits-b');
    const retired = view.revisions.find((revision) => revision.id === first.id);
    expect(retired?.status).toBe('retired');
  });

  it('applies the active revision to new runs only and keeps an existing run pinned', async () => {
    const journal = createWorkflowJournal(workerDb);
    const definition = {
      name: 'f50-schedule',
      version: 'v1',
      activeMsLimit: 300_000,
      deadlineMs: 3_600_000,
      steps: [
        {
          key: 'alpha',
          kind: 'pure' as const,
          dependsOn: [],
          maxAttempts: 3,
          execute: async () => ({
            status: 'succeeded' as const,
            output: { value: 'ok' },
            evidenceRefs: [],
          }),
        },
      ],
    };
    const registry = new WorkflowDefinitionRegistry([definition]);
    const triggerMap = {
      'nexus.case.created.v1': { name: 'f50-schedule', version: 'v1' },
    };

    const caseId = randomUUID();
    await superuser.query(
      `INSERT INTO nexus.cases
         (id, sandbox_id, title, summary, status, version, created_at, updated_at)
       VALUES ($1, $2, 'F50 pinning', NULL, 'new', 1, clock_timestamp(), clock_timestamp())`,
      [caseId, SANDBOX_ID],
    );
    await insertInboxEvent(caseId);
    const outcomes = await journal.schedulePendingInbox({ triggerMap, registry });
    expect(outcomes[0]?.runId).not.toBeNull();
    const firstRunId = outcomes[0]!.runId!;
    const before = await superuser.query(
      `SELECT config_revision, active_ms_limit FROM nexus.workflow_runs WHERE id = $1`,
      [firstRunId],
    );
    expect(before.rows[0]).toMatchObject({
      config_revision: 'f11-v1',
      active_ms_limit: 300000,
    });

    const service = limitService();
    const revision = await service.create({
      sandboxId: SANDBOX_ID,
      revision: 'f50-pin-v2',
      config: { maxActiveMs: 90_000, maxStepAttempts: 1 },
      actorId: 'f50-admin',
    });
    await service.activate({
      id: revision.id,
      sandboxId: SANDBOX_ID,
      expectedVersion: revision.version,
    });

    const thirdCase = randomUUID();
    await superuser.query(
      `INSERT INTO nexus.cases
         (id, sandbox_id, title, summary, status, version, created_at, updated_at)
       VALUES ($1, $2, 'F50 pinning new', NULL, 'new', 1, clock_timestamp(), clock_timestamp())`,
      [thirdCase, SANDBOX_ID],
    );
    await insertInboxEvent(thirdCase);
    const next = await journal.schedulePendingInbox({ triggerMap, registry });
    const secondRunId = next[0]!.runId!;
    const after = await superuser.query(
      `SELECT config_revision, active_ms_limit FROM nexus.workflow_runs WHERE id = $1`,
      [secondRunId],
    );
    expect(after.rows[0]).toMatchObject({
      config_revision: 'f50-pin-v2',
      active_ms_limit: 90000,
    });
    const steps = await superuser.query(
      `SELECT step_key, max_attempts FROM nexus.workflow_steps
       WHERE run_id = $1 AND step_key = 'alpha'`,
      [secondRunId],
    );
    expect(steps.rows[0]).toMatchObject({ step_key: 'alpha', max_attempts: 1 });

    const pinned = await superuser.query(
      `SELECT config_revision, active_ms_limit FROM nexus.workflow_runs WHERE id = $1`,
      [firstRunId],
    );
    expect(pinned.rows[0]).toMatchObject({
      config_revision: 'f11-v1',
      active_ms_limit: 300000,
    });
  });

  it('maps request schemas strictly and rejects an unknown field at the boundary', () => {
    expect(
      RuntimeLimitRevisionRequestSchema.safeParse({
        revision: 'x',
        config: { maxActiveMs: 1000, maxStepAttempts: 1 },
      }).success,
    ).toBe(true);
    expect(
      RuntimeLimitRevisionRequestSchema.safeParse({
        revision: 'x',
        config: { maxActiveMs: 1000, maxStepAttempts: 1, approvalRequired: false },
      }).success,
    ).toBe(false);
    expect(
      RuntimeLimitRevisionRequestSchema.safeParse({
        revision: 'x',
        config: { maxActiveMs: 300_001, maxStepAttempts: 1 },
      }).success,
    ).toBe(false);
  });
});

async function insertInboxEvent(caseId: string): Promise<string> {
  const eventId = randomUUID();
  const occurredAt = new Date().toISOString();
  const envelope = {
    eventId,
    eventType: 'nexus.case.created.v1',
    schemaVersion: 1,
    occurredAt,
    sandboxId: SANDBOX_ID,
    correlationId: `f50-${randomUUID()}`,
    causationId: null,
    producer: 'api',
    payload: { caseId, title: 'F50 pinning' },
  };
  await superuser.query(
    `INSERT INTO nexus.event_inbox
       (id, sandbox_id, consumer_name, event_id, event_type, producer,
        correlation_id, causation_id, occurred_at, envelope, dispatch_state,
        attempt_count, next_attempt_at, received_at, updated_at)
     VALUES ($1, $2, $3, $4, 'nexus.case.created.v1', 'api', $5, NULL,
             $6, $7::jsonb, 'pending', 0, clock_timestamp(), clock_timestamp(), clock_timestamp())`,
    [
      randomUUID(),
      SANDBOX_ID,
      CONSUMER_NAME,
      eventId,
      envelope.correlationId,
      occurredAt,
      JSON.stringify(envelope),
    ],
  );
  return eventId;
}

describe('F50 model revision selection', () => {
  it('converts checked-in list prices to conservative micro-USD per token', () => {
    expect(usdPerMillionToMicrousdPerToken('0.10')).toBe('1');
    expect(usdPerMillionToMicrousdPerToken('0.02')).toBe('1');
    expect(usdPerMillionToMicrousdPerToken('2.00')).toBe('2');
    expect(usdPerMillionToMicrousdPerToken('10.00')).toBe('10');
  });

  it('rejects unknown and incompatible models and never includes a secret', () => {
    const request = {
      configRevision: 'f50-model-a',
      mode: 'live' as const,
      chatModel: 'anthropic/claude-haiku-5.5',
      verifyModel: 'anthropic/claude-sonnet-5.5',
      embedModel: 'openai/text-embedding-3-small',
      fallbackModel: null,
    };
    expect(() =>
      buildModelRevision({ ...request, chatModel: 'unknown/model' }, pricingSnapshot),
    ).toThrowError(ModelConfigAdminError);
    expect(() =>
      buildModelRevision({ ...request, embedModel: 'anthropic/claude-haiku-5.5' }, pricingSnapshot),
    ).toThrowError(/missing capability/);
    expect(
      ModelRevisionRequestSchema.safeParse({
        ...request,
        apiKey: SECRET_CANARY,
      }).success,
    ).toBe(false);

    const content = buildModelRevision(request, pricingSnapshot);
    const serialized = JSON.stringify(content);
    expect(serialized).not.toContain(SECRET_CANARY);
    expect(serialized).not.toContain('apiKey');
    expect(serialized).not.toContain('http');
    expect((content as { roles: Record<string, unknown> }).roles).toBeDefined();
    const models = availableModels(pricingSnapshot);
    expect(models.map((model) => model.modelId)).toContain(
      'anthropic/claude-haiku-5.5',
    );
    expect(models.map((model) => model.modelId)).toContain(
      'openai/text-embedding-3-small',
    );
  });
});

describe('F50 usage administration', () => {
  async function account(): Promise<string> {
    const created = await ledger.createAccount({
      sandboxId: SANDBOX_ID,
      ownerKind: 'run',
      ownerId: randomUUID(),
      parentAccountId: null,
      capMicrousd: '200000',
      maxDepth: 3,
    });
    return created.id;
  }

  async function insertCall(input: {
    readonly accountId: string;
    readonly mode: 'replay' | 'live';
    readonly state: 'reserved' | 'settled' | 'failed' | 'uncertain';
    readonly reserved: string;
    readonly settled: string | null;
    readonly basis: 'estimated' | 'reported' | 'replay' | null;
    readonly role?: string;
    readonly provider?: string;
    readonly model?: string;
    readonly attempt?: number;
  }): Promise<string> {
    const id = randomUUID();
    await superuser.query(
      `INSERT INTO nexus.model_calls (
         id, sandbox_id, budget_account_id, gateway_invocation_id, physical_attempt,
         role, output_schema_id, schema_version, prompt_version, config_revision,
         provider, model, mode, replay_key, request_hash, state, reserved_microusd,
         settled_microusd, settled_basis, reservations, usage, failure_code,
         diagnostics, started_at, settled_at, created_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, 'document.classification.v1', 1, $7, 'f50-usage',
         $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::jsonb, $18::jsonb, NULL,
         '[]'::jsonb, clock_timestamp(), clock_timestamp(), clock_timestamp()
       )`,
      [
        id,
        SANDBOX_ID,
        input.accountId,
        randomUUID(),
        input.attempt ?? 1,
        input.role ?? 'classify',
        'a'.repeat(64),
        input.provider ?? 'azure',
        input.model ?? 'anthropic/claude-haiku-5.5',
        input.mode,
        input.mode === 'replay' ? 'b'.repeat(64) : null,
        'c'.repeat(64),
        input.state,
        input.reserved,
        input.settled,
        input.basis,
        JSON.stringify([{ accountId: input.accountId, reservedMicrousd: input.reserved }]),
        input.mode === 'live' ? JSON.stringify({ inputTokens: 10, outputTokens: 5 }) : null,
      ],
    );
    return id;
  }

  it('keeps replay, reported, estimated, reserved and uncertain amounts separate', async () => {
    const accountId = await account();
    await insertCall({
      accountId,
      mode: 'live',
      state: 'settled',
      reserved: '100',
      settled: '120',
      basis: 'reported',
    });
    await insertCall({
      accountId,
      mode: 'live',
      state: 'settled',
      reserved: '40',
      settled: '30',
      basis: 'estimated',
      attempt: 2,
      role: 'verify',
      model: 'anthropic/claude-sonnet-5.5',
    });
    await insertCall({
      accountId,
      mode: 'replay',
      state: 'settled',
      reserved: '0',
      settled: '0',
      basis: 'replay',
      role: 'analyse',
      provider: 'replay',
      model: 'replay-v1',
      attempt: 2,
    });
    await insertCall({
      accountId,
      mode: 'live',
      state: 'reserved',
      reserved: '50',
      settled: null,
      basis: null,
      role: 'write',
    });
    await insertCall({
      accountId,
      mode: 'live',
      state: 'uncertain',
      reserved: '70',
      settled: null,
      basis: null,
      role: 'write',
      attempt: 2,
    });

    const view = await createAdminUsageStore(workerDb).summary(SANDBOX_ID);
    expect(view.totals).toMatchObject({
      calls: 5,
      replayCalls: 1,
      liveCalls: 4,
      reservedCalls: 1,
      settledCalls: 3,
      failedCalls: 0,
      uncertainCalls: 1,
      replayActualMicrousd: '0',
      reportedMicrousd: '120',
      estimatedMicrousd: '30',
      reservedMicrousd: '50',
      uncertainMicrousd: '70',
    });
    expect(view.byRole.some((row) => row.role === 'verify' && row.mode === 'live')).toBe(true);
    expect(view.uncertain).toHaveLength(1);
    expect(view.uncertain[0]?.reservedMicrousd).toBe('70');
  });

  it('records the settlement basis on new ledger settlements', async () => {
    const accountId = await account();
    const call = await insertCall({
      accountId,
      mode: 'live',
      state: 'reserved',
      reserved: '100',
      settled: null,
      basis: null,
    });
    await ledger.settleCall({
      sandboxId: SANDBOX_ID,
      callId: call,
      outcome: 'succeeded',
      actualMicrousd: '77',
      usage: { inputTokens: 5, outputTokens: 2 },
      failureCode: null,
      diagnostics: [],
      latencyMs: 1,
      traceEvent: 'model.call.succeeded',
      traceLevel: 'info',
      traceData: {},
      costBasis: 'reported',
    });
    const row = await superuser.query(
      `SELECT state, settled_basis FROM nexus.model_calls WHERE id = $1`,
      [call],
    );
    expect(row.rows[0]).toMatchObject({ state: 'settled', settled_basis: 'reported' });
  });
});

describe('F50 administration write boundaries', () => {
  it('allows the API role only to insert and retire/activate, not to rewrite limit content', async () => {
    const id = randomUUID();
    await apiClient.query(
      `INSERT INTO nexus.runtime_limit_revisions
         (id, sandbox_id, revision, config, config_hash, status, created_by,
          created_at, updated_at, version)
       VALUES ($1, $2, 'api-limit', '{"maxActiveMs":1000,"maxStepAttempts":1}'::jsonb,
               $3, 'candidate', 'api-admin', clock_timestamp(), clock_timestamp(), 1)`,
      [id, SANDBOX_ID, 'd'.repeat(64)],
    );
    await expect(
      apiClient.query(
        `UPDATE nexus.runtime_limit_revisions
         SET config = '{"maxActiveMs":2000,"maxStepAttempts":1}'::jsonb
         WHERE id = $1`,
        [id],
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      apiClient.query(
        `DELETE FROM nexus.runtime_limit_revisions WHERE id = $1`,
        [id],
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      apiClient.query(`SELECT * FROM nexus.runtime_limit_revisions WHERE id = $1`, [id]),
    ).resolves.toBeDefined();
  });

  it('rejects a malformed revision config through the service schema', async () => {
    await expect(
      limitService().create({
        sandboxId: SANDBOX_ID,
        revision: 'f50-bad',
        config: { maxActiveMs: 1000, maxStepAttempts: 1, reviewRequired: false },
        actorId: 'f50-admin',
      }),
    ).rejects.toBeInstanceOf(RuntimeLimitError);
  });

  it('keeps the F25 model-validation boundary and stores candidates only through the function', async () => {
    const adminStore = createAdminModelCandidateStore(apiDb);
    const input = {
      sandboxId: SANDBOX_ID,
      configRevision: 'f50-api-candidate',
      mode: 'live' as const,
      configContent: {
        revision: 'f50-api-candidate',
        mode: 'live',
        roles: {},
        fallback: null,
      },
    };
    const candidate = await adminStore.saveCandidate(input);
    expect(candidate.status).toBe('candidate');
    expect(candidate.keyConfigured).toBe(false);
    expect(candidate.privacyZdrOnly).toBe(false);
    expect(candidate.routeChecks).toEqual([]);
    expect(candidate.expiresAt).toBeNull();
    const repeated = await adminStore.saveCandidate(input);
    expect(repeated.id).toBe(candidate.id);

    await expect(
      apiClient.query(
        `INSERT INTO nexus.model_config_validations
           (id, sandbox_id, config_revision, config_hash, mode, status,
            config_content, route_checks, privacy_zdr_only, version,
            created_at, updated_at)
         VALUES ($1, $2, 'api-direct', $3, 'live', 'candidate', '{}'::jsonb,
                 '[]'::jsonb, false, 1, clock_timestamp(), clock_timestamp())`,
        [randomUUID(), SANDBOX_ID, 'a'.repeat(64)],
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      apiClient.query(
        `UPDATE nexus.model_config_validations SET status = 'ready' WHERE id = $1`,
        [candidate.id],
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      apiClient.query(
        `UPDATE nexus.model_config_validations SET key_configured = true WHERE id = $1`,
        [candidate.id],
      ),
    ).rejects.toMatchObject({ code: '42501' });

    const workerCandidate = await createModelConfigValidationStore(workerDb).saveCandidate({
      sandboxId: SANDBOX_ID,
      configRevision: 'f50-worker-candidate',
      mode: 'live',
      configContent: { revision: 'f50-worker-candidate', mode: 'live', roles: {}, fallback: null },
    });
    expect(workerCandidate.status).toBe('candidate');
  });
});
