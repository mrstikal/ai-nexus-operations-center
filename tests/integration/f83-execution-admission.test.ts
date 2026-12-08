import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Client, Pool as PgPoolType } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type GatewayProvider,
  type GatewayProviderResponse,
} from '@nexus/ai/gateway';
import {
  caseIntakeAdmissionParts,
  type Actor,
  type GatewayRequest,
} from '@nexus/contracts';
import { loadGatewayLimits } from '@nexus/ai/router';
import { RunModelCaps, type BudgetAccount } from '@nexus/ai/budgets';
import { loadReplayManifest } from '@nexus/ai/replay';
import { buildModelRevision } from '@nexus/application/admin/model-config';
import { RuntimeCapabilitiesService, loadFeatures } from '@nexus/application/admin/runtime-capabilities';
import { OperationAdmissionService } from '@nexus/application/admission/service';
import { executionInputHashFromParts } from '@nexus/application/admission/operations';
import { IngressService } from '@nexus/application/ingress/service';
import {
  WorkflowDefinitionRegistry,
  type WorkflowDefinition,
} from '@nexus/application/workflows/definitions';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import { createNexusDb } from '@nexus/db/connection';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createIngressStore } from '@nexus/db/repositories/ingress';
import { createModelCallLedger } from '@nexus/db/repositories/model-calls';
import { createOperationAdmissionStore } from '@nexus/db/repositories/operation-admissions';
import { createRuntimeCapabilitiesStore } from '@nexus/db/repositories/model-config-validations';
import { createSupplyWorkflowStore } from '@nexus/db/repositories/supply-workflow';
import { createWorkflowJournal } from '@nexus/db/repositories/workflows';
import { PinnedWorkerGateway } from '../../apps/worker/src/model-runtime.js';

const { Client: PgClient, Pool: PgPool } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const CASE_ID = '00000000-0000-4000-8000-000000000010';
const ACTOR_ID = '00000000-0000-4000-8000-000000000101';
const pricingSnapshot = JSON.parse(
  readFileSync(path.join(root, 'config/pricing.snapshot.json'), 'utf8'),
) as unknown;
const replayManifest = loadReplayManifest(
  path.join(root, 'fixtures/replay/v1/manifest.json'),
);
const classifyRecord = replayManifest.records.find(
  (record) => record.recordId === 'classify-success',
)!;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run through pnpm test:integration F83`);
  }
  return value;
}

let superuser: Client;
let apiPool: PgPoolType;
let workerPool: PgPoolType;
let apiDb: ReturnType<typeof createNexusDb>;
let workerDb: ReturnType<typeof createNexusDb>;
let previousKey: string | undefined;

function routeChecks(): unknown[] {
  return ['classify', 'extract', 'analyse', 'verify', 'write'].map((role) => ({
    role,
    kind: 'primary',
    status: 'ok',
    code: null,
    message: null,
    embeddingDimensions: null,
  }));
}

function liveContent(revision: string): Record<string, unknown> {
  return buildModelRevision(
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
}

async function seedLiveValidation(revision: string): Promise<{
  id: string;
  configHash: string;
  content: Record<string, unknown>;
}> {
  const content = liveContent(revision);
  const configHash = canonicalJsonSha256(content);
  const id = randomUUID();
  await superuser.query(
    `INSERT INTO nexus.model_config_validations (
       id, sandbox_id, config_revision, config_hash, mode, status,
       key_configured, config_content, route_checks, privacy_zdr_only,
       privacy_attested_at, privacy_attested_by, privacy_attestation_source,
       expires_at, validated_at, version
     ) VALUES ($1, $2, $3, $4, 'live', 'active', true, $5::jsonb, $6::jsonb,
               true, clock_timestamp(), 'f83-test', 'f83-test',
               clock_timestamp() + interval '1 hour', clock_timestamp(), 1)`,
    [id, SANDBOX_ID, revision, configHash, JSON.stringify(content), JSON.stringify(routeChecks())],
  );
  await superuser.query(
    `INSERT INTO nexus.model_runtime_signals (
       sandbox_id, worker_available, key_configured, live_ready,
       config_revision, config_hash, detail, observed_at
     ) VALUES ($1, true, true, true, $2, $3, '{}'::jsonb, clock_timestamp())
     ON CONFLICT (sandbox_id) DO UPDATE SET
       worker_available = true, key_configured = true, live_ready = true,
       config_revision = EXCLUDED.config_revision,
       config_hash = EXCLUDED.config_hash,
       detail = '{}'::jsonb, observed_at = clock_timestamp()`,
    [SANDBOX_ID, revision, configHash],
  );
  return { id, configHash, content };
}

async function retireValidation(id: string): Promise<void> {
  await superuser.query(
    `UPDATE nexus.model_config_validations
     SET status = 'retired', retired_at = clock_timestamp(), version = version + 1
     WHERE id = $1`,
    [id],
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

async function previewAndAdmit(input: {
  mode: 'replay' | 'live';
  maxMicrousd: string;
  key: string;
  operationKind?: 'supply';
  consent?: boolean;
  inputHash?: string;
}): Promise<{ admissionId: string; maxMicrousd: string }> {
  const service = admissions();
  const actor = testActor();
  const preview = await service.preview(
    {
      operationKind: input.operationKind ?? 'supply',
      mode: input.mode,
      maxMicrousd: input.maxMicrousd,
      inputHash: input.inputHash ?? 'a'.repeat(64),
    },
    actor,
  );
  const admitted = await service.admit(
    {
      previewId: preview.previewId,
      maxMicrousd: input.mode === 'replay' ? '0' : input.maxMicrousd,
      consent: input.consent ?? input.mode === 'live',
    },
    { actor, idempotencyKey: input.key },
  );
  return { admissionId: admitted.admissionId, maxMicrousd: admitted.maxMicrousd };
}

async function seedCase(): Promise<void> {
  await superuser.query(
    `INSERT INTO nexus.cases (
       id, sandbox_id, title, summary, status, version, created_at, updated_at
     ) VALUES ($1, $2, 'F83 case', 'F83 admission case', 'new', 1,
               clock_timestamp(), clock_timestamp())
     ON CONFLICT (id) DO NOTHING`,
    [CASE_ID, SANDBOX_ID],
  );
}

async function enqueueCaseCreated(admissionId: string | null): Promise<string> {
  const eventId = randomUUID();
  await superuser.query(
    `INSERT INTO nexus.event_inbox (
       id, sandbox_id, consumer_name, event_id, event_type, producer,
       correlation_id, causation_id, occurred_at, envelope, dispatch_state,
       attempt_count, next_attempt_at, received_at, updated_at
     ) VALUES ($1, $2, 'nexus.worker.events.v1', $3, 'nexus.case.created.v1',
               'api', 'f83-test', NULL, clock_timestamp(), $4::jsonb, 'pending',
               0, clock_timestamp(), clock_timestamp(), clock_timestamp())`,
    [
      randomUUID(),
      SANDBOX_ID,
      eventId,
      JSON.stringify({
        eventId,
        eventType: 'nexus.case.created.v1',
        schemaVersion: 1,
        occurredAt: new Date().toISOString(),
        sandboxId: SANDBOX_ID,
        correlationId: 'f83-test',
        causationId: null,
        producer: 'api',
        payload: {
          caseId: CASE_ID,
          title: 'F83 case',
          scenario: 'supply',
          ...(admissionId === null ? {} : { admissionId }),
        },
      }),
    ],
  );
  return eventId;
}

const stubDefinition: WorkflowDefinition = {
  name: 'supply-v1',
  version: '1',
  steps: [],
  policyRevision: 'f83-policy',
  modelRevision: 'stub',
  configRevision: 'stub',
};

async function scheduleRun(admissionId: string | null): Promise<string> {
  await enqueueCaseCreated(admissionId);
  const journal = createWorkflowJournal(workerDb);
  const outcomes = await journal.schedulePendingInbox({
    triggerMap: {
      'nexus.case.created.v1': [{ name: 'supply-v1', version: '1' }],
    },
    registry: new WorkflowDefinitionRegistry([stubDefinition]),
  });
  const scheduled = outcomes.find((outcome) => outcome.outcome === 'scheduled');
  if (!scheduled?.runId) {
    throw new Error(`Expected one scheduled run, got ${JSON.stringify(outcomes)}`);
  }
  return scheduled.runId;
}

async function runAccount(runId: string): Promise<BudgetAccount> {
  const accountId = await createSupplyWorkflowStore(workerDb).ensureBudgetAccount(
    SANDBOX_ID,
    runId,
  );
  const account = await createModelCallLedger(workerDb).getAccount(accountId);
  if (!account) {
    throw new Error('Run budget account is missing');
  }
  return account;
}

class FakeProvider implements GatewayProvider {
  calls = 0;
  models: string[] = [];

  async invoke(input: {
    route: { model: string };
  }): Promise<GatewayProviderResponse> {
    this.calls += 1;
    this.models.push(input.route.model);
    return {
      output: classifyRecord.outcome.kind === 'success' ? classifyRecord.outcome.output : null,
      usage: { inputTokens: 11, outputTokens: 7 },
      actualCostMicrousd: '120',
      providerRequestId: 'f83-provider-request',
    };
  }
}

function pinnedGateway(provider: FakeProvider): PinnedWorkerGateway {
  return new PinnedWorkerGateway(workerDb, {
    limits: loadGatewayLimits(path.join(root, 'config/limits.json')),
    ledger: createModelCallLedger(workerDb),
    replay: replayManifest.adapter,
    caps: new RunModelCaps({
      maxPhysicalAttempts: 2,
      maxToolRounds: 2,
      maxToolCalls: 12,
    }),
    fallbackConfigPath: path.join(root, 'config/models.default.json'),
    pricingPath: path.join(root, 'config/pricing.snapshot.json'),
    providerFactory: () => provider,
  });
}

function classifyRequest(accountId: string, runId: string): GatewayRequest {
  return {
    ...classifyRecord.request,
    budgetAccountId: accountId,
    workflowRunId: runId,
  };
}

async function calls(): Promise<
  Array<{
    mode: string;
    admission_id: string | null;
    operation_owner_kind: string | null;
    operation_owner_id: string | null;
    config_revision: string;
    model: string;
  }>
> {
  return (
    await superuser.query(
      `SELECT mode, admission_id, operation_owner_kind, operation_owner_id,
              config_revision, model
       FROM nexus.model_calls ORDER BY created_at`,
    )
  ).rows as Array<{
    mode: string;
    admission_id: string | null;
    operation_owner_kind: string | null;
    operation_owner_id: string | null;
    config_revision: string;
    model: string;
  }>;
}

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
  previousKey = process.env['OPENROUTER_API_KEY'];
}, 120_000);

afterAll(async () => {
  if (previousKey === undefined) {
    delete process.env['OPENROUTER_API_KEY'];
  } else {
    process.env['OPENROUTER_API_KEY'] = previousKey;
  }
  await workerPool?.end();
  await apiPool?.end();
  await superuser?.end();
});

beforeEach(async () => {
  process.env['OPENROUTER_API_KEY'] = 'f83-synthetic-key';
  await superuser.query(
    `TRUNCATE TABLE nexus.model_calls, nexus.budget_accounts,
       nexus.operation_admissions, nexus.workflow_runs, nexus.event_inbox,
       nexus.event_outbox, nexus.ingress_keys, nexus.model_config_validations,
       nexus.model_validation_attempts, nexus.model_runtime_signals,
       nexus.cases CASCADE`,
  );
  await seedCase();
});

describe('F83 execution admission and pinned dispatch', () => {
  it('persists an admitted live identity and uses its pinned model', async () => {
    const seeded = await seedLiveValidation('models-live-r1');
    const admitted = await previewAndAdmit({
      mode: 'live',
      maxMicrousd: '100000',
      key: 'f83-live-1',
    });
    const runId = await scheduleRun(admitted.admissionId);
    const context = (
      await superuser.query(
        `SELECT admission_id, execution_context FROM nexus.workflow_runs WHERE id = $1`,
        [runId],
      )
    ).rows[0] as { admission_id: string; execution_context: Record<string, unknown> };
    expect(context.admission_id).toBe(admitted.admissionId);
    expect(context.execution_context['mode']).toBe('live');
    expect(context.execution_context['configRevision']).toBe('models-live-r1');
    expect(context.execution_context['configHash']).toBe(seeded.configHash);

    const account = await runAccount(runId);
    expect(account.capMicrousd).toBe('100000');

    const provider = new FakeProvider();
    const result = await pinnedGateway(provider).invoke(
      classifyRequest(account.id, runId),
    );
    expect(result.ok).toBe(true);
    expect(provider.calls).toBe(1);
    expect(provider.models[0]).toBe('anthropic/claude-haiku-5.5');

    const rows = await calls();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      mode: 'live',
      admission_id: admitted.admissionId,
      operation_owner_kind: 'run',
      operation_owner_id: runId,
      config_revision: 'models-live-r1',
    });
  });

  it('never switches a pinned run to a newly activated revision', async () => {
    const r1 = await seedLiveValidation('models-live-r1');
    const admitted = await previewAndAdmit({
      mode: 'live',
      maxMicrousd: '80000',
      key: 'f83-live-r2',
    });
    const runId = await scheduleRun(admitted.admissionId);
    const account = await runAccount(runId);
    const provider = new FakeProvider();
    const gateway = pinnedGateway(provider);

    const first = await gateway.invoke(classifyRequest(account.id, runId));
    expect(first.ok).toBe(true);
    expect(provider.models[0]).toBe('anthropic/claude-haiku-5.5');

    await retireValidation(r1.id);
    await seedLiveValidation('models-live-r2');

    const second = await gateway.invoke(classifyRequest(account.id, runId));
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.code).toBe('UNAVAILABLE');
      expect(second.diagnostics).toContain('admission_config_not_active');
    }
    expect(provider.calls).toBe(1);
    const rows = await calls();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.config_revision).toBe('models-live-r1');
  });

  it('runs an explicit replay admission with zero provider calls while live is active', async () => {
    await seedLiveValidation('models-live-r1');
    const admitted = await previewAndAdmit({
      mode: 'replay',
      maxMicrousd: '100000',
      key: 'f83-replay-1',
      consent: false,
    });
    const runId = await scheduleRun(admitted.admissionId);
    const account = await runAccount(runId);
    expect(account.capMicrousd).toBe('200000');

    const provider = new FakeProvider();
    const result = await pinnedGateway(provider).invoke(
      classifyRequest(account.id, runId),
    );
    expect(result.ok).toBe(true);
    expect(provider.calls).toBe(0);
    const rows = await calls();
    expect(rows[0]).toMatchObject({
      mode: 'replay',
      admission_id: admitted.admissionId,
      config_revision: 'models-default-2026-11-26',
    });
  });

  it('blocks live execution without a provider key instead of selecting replay', async () => {
    await seedLiveValidation('models-live-r1');
    const admitted = await previewAndAdmit({
      mode: 'live',
      maxMicrousd: '50000',
      key: 'f83-live-nokey',
    });
    const runId = await scheduleRun(admitted.admissionId);
    const account = await runAccount(runId);
    delete process.env['OPENROUTER_API_KEY'];
    const provider = new FakeProvider();
    const result = await pinnedGateway(provider).invoke(
      classifyRequest(account.id, runId),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('UNAVAILABLE');
      expect(result.diagnostics).toContain('admission_key_missing');
    }
    expect(provider.calls).toBe(0);
    expect(await calls()).toHaveLength(0);
  });

  it('treats absent admission as explicit legacy replay with provenance', async () => {
    await seedLiveValidation('models-live-r1');
    const runId = await scheduleRun(null);
    const context = (
      await superuser.query(
        `SELECT admission_id, execution_context FROM nexus.workflow_runs WHERE id = $1`,
        [runId],
      )
    ).rows[0] as { admission_id: string | null; execution_context: Record<string, unknown> };
    expect(context.admission_id).toBeNull();
    expect(context.execution_context['mode']).toBe('replay');
    expect(context.execution_context['provenance']).toBe('legacy-unadmitted-replay');

    const account = await runAccount(runId);
    const provider = new FakeProvider();
    const result = await pinnedGateway(provider).invoke(
      classifyRequest(account.id, runId),
    );
    expect(result.ok).toBe(true);
    expect(provider.calls).toBe(0);
    expect((await calls())[0]?.admission_id).toBeNull();
  });

  it('honors a lower caller maximum on the durable run account', async () => {
    await seedLiveValidation('models-live-r1');
    const admitted = await previewAndAdmit({
      mode: 'live',
      maxMicrousd: '60000',
      key: 'f83-live-lower',
    });
    const runId = await scheduleRun(admitted.admissionId);
    const account = await runAccount(runId);
    expect(account.capMicrousd).toBe('60000');
  });

  it('rejects a live preview above the hard cap and requires consent', async () => {
    await seedLiveValidation('models-live-r1');
    const service = admissions();
    const actor = testActor();
    await expect(
      service.preview(
        {
          operationKind: 'supply',
          mode: 'live',
          maxMicrousd: '200001',
          inputHash: 'b'.repeat(64),
        },
        actor,
      ),
    ).rejects.toMatchObject({ code: 'ABOVE_HARD_CAP' });
    const preview = await service.preview(
      {
        operationKind: 'supply',
        mode: 'live',
        maxMicrousd: '100000',
        inputHash: 'b'.repeat(64),
      },
      actor,
    );
    await expect(
      service.admit(
        { previewId: preview.previewId, maxMicrousd: '100000', consent: false },
        { actor, idempotencyKey: 'f83-no-consent' },
      ),
    ).rejects.toMatchObject({ code: 'CONSENT_REQUIRED' });
  });

  it('replays identical admission keys and rejects a conflicting one', async () => {
    await seedLiveValidation('models-live-r1');
    const service = admissions();
    const actor = testActor();
    const preview = await service.preview(
      {
        operationKind: 'supply',
        mode: 'live',
        maxMicrousd: '70000',
        inputHash: 'c'.repeat(64),
      },
      actor,
    );
    const first = await service.admit(
      { previewId: preview.previewId, maxMicrousd: '70000', consent: true },
      { actor, idempotencyKey: 'f83-duplicate' },
    );
    const second = await service.admit(
      { previewId: preview.previewId, maxMicrousd: '70000', consent: true },
      { actor, idempotencyKey: 'f83-duplicate' },
    );
    expect(second.idempotent).toBe(true);
    expect(second.admissionId).toBe(first.admissionId);
    await expect(
      service.admit(
        { previewId: preview.previewId, maxMicrousd: '70000', consent: true },
        { actor, idempotencyKey: 'f83-conflicting' },
      ),
    ).rejects.toMatchObject({ code: 'ALREADY_ADMITTED' });
  });

  it('carries the admission id through real intake and outbox', async () => {
    await seedLiveValidation('models-live-r1');
    const intakeBody = {
      title: 'F83 intake',
      summary: 'Admitted intake',
      source: {
        type: 'text' as const,
        identity: 'f83-intake-source',
        content: 'F83 synthetic intake content.',
      },
      scenario: 'supply' as const,
    };
    const admitted = await previewAndAdmit({
      mode: 'live',
      maxMicrousd: '100000',
      key: 'f83-intake',
      inputHash: executionInputHashFromParts(
        caseIntakeAdmissionParts(intakeBody),
      ),
    });
    const ingress = new IngressService(createIngressStore(apiDb));
    const response = await ingress.intake({
      body: {
        ...intakeBody,
        admissionId: admitted.admissionId,
      },
      idempotencyKey: 'f83-intake-key',
      actor: testActor(),
      requestId: 'f83-request',
      correlationId: 'f83-correlation',
    });
    const outbox = (
      await superuser.query(
        `SELECT payload FROM nexus.event_outbox WHERE id = $1`,
        [response.eventId],
      )
    ).rows[0] as { payload: Record<string, unknown> };
    expect(outbox.payload['admissionId']).toBe(admitted.admissionId);

    const invalid = await ingress
      .intake({
        body: {
          title: 'F83 invalid intake',
          summary: 'Wrong admission',
          source: { type: 'text', identity: 'f83-invalid-source', content: 'F83 synthetic invalid intake content.' },
          scenario: 'customer',
          admissionId: admitted.admissionId,
        },
        idempotencyKey: 'f83-intake-invalid',
        actor: testActor(),
        requestId: 'f83-request',
        correlationId: 'f83-correlation',
      })
      .catch((error: unknown) => error);
    expect(invalid).toBeInstanceOf(Error);
  });

  it('enforces hard budget ceilings at the database boundary', async () => {
    await expect(
      superuser.query(
        `INSERT INTO nexus.budget_accounts (
           id, sandbox_id, owner_kind, owner_id, parent_account_id, depth,
           cap_microusd, used_microusd, reserved_microusd, state, created_at,
           updated_at
         ) VALUES ($1, $2, 'run', 'oversized', NULL, 0, 300000, 0, 0, 'active',
                   clock_timestamp(), clock_timestamp())`,
        [randomUUID(), SANDBOX_ID],
      ),
    ).rejects.toThrow(/BUDGET_CAP_EXCEEDED/);
    const ok = await superuser.query(
      `INSERT INTO nexus.budget_accounts (
         id, sandbox_id, owner_kind, owner_id, parent_account_id, depth,
         cap_microusd, used_microusd, reserved_microusd, state, created_at,
         updated_at
       ) VALUES ($1, $2, 'run', 'bounded', NULL, 0, 200000, 0, 0, 'active',
                 clock_timestamp(), clock_timestamp()) RETURNING id`,
      [randomUUID(), SANDBOX_ID],
    );
    await expect(
      superuser.query(
        `UPDATE nexus.budget_accounts SET cap_microusd = 250000 WHERE id = $1`,
        [ok.rows[0].id],
      ),
    ).rejects.toThrow(/BUDGET_CAP_EXCEEDED/);
  });
});
