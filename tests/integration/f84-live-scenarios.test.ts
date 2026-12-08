import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Client, Pool as PgPoolType } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { GatewayProvider, GatewayProviderResponse } from '@nexus/ai/gateway';
import { RunModelCaps, type BudgetAccount } from '@nexus/ai/budgets';
import { loadGatewayLimits } from '@nexus/ai/router';
import { loadReplayManifest } from '@nexus/ai/replay';
import {
  caseIntakeAdmissionParts,
  type Actor,
  type GatewayRequest,
} from '@nexus/contracts';
import { buildModelRevision } from '@nexus/application/admin/model-config';
import {
  RuntimeCapabilitiesService,
  loadFeatures,
} from '@nexus/application/admin/runtime-capabilities';
import { OperationAdmissionService } from '@nexus/application/admission/service';
import { executionInputHashFromParts } from '@nexus/application/admission/operations';
import { IngressService } from '@nexus/application/ingress/service';
import {
  RunQueryService,
} from '@nexus/application/workflows/queries';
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
import { createRunQueryStore } from '@nexus/db/repositories/run-queries';
import { createRuntimeCapabilitiesStore } from '@nexus/db/repositories/model-config-validations';
import { createSupplyWorkflowStore } from '@nexus/db/repositories/supply-workflow';
import { createWorkflowJournal } from '@nexus/db/repositories/workflows';
import { PinnedWorkerGateway } from '../../apps/worker/src/model-runtime.js';

const { Client: PgClient, Pool: PgPool } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const ACTOR_ID = '00000000-0000-4000-8000-000000000184';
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
    throw new Error(`Missing ${name}; run through pnpm test:integration F84`);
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
               true, clock_timestamp(), 'f84-test', 'f84-test',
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
  operationKind: 'supply' | 'reconciliation' | 'customer';
  inputHash?: string;
}): Promise<string> {
  const service = admissions();
  const actor = testActor();
  const preview = await service.preview(
    {
      operationKind: input.operationKind,
      mode: input.mode,
      maxMicrousd: input.maxMicrousd,
      inputHash:
        input.inputHash ??
        canonicalJsonSha256({ kind: 'f84-input', key: input.key }),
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

function intakeBody(input: {
  scenario: 'supply' | 'reconciliation' | 'customer';
  key: string;
  content?: string;
}) {
  return {
    title: `F84 ${input.scenario} case`,
    summary: 'F84 non-fixture source content test.',
    source: {
      type: 'text' as const,
      identity: `f84-${input.key}`,
      content: input.content ?? 'Novel synthetic source content with no replay record.',
    },
    scenario: input.scenario,
  };
}

async function intakeCase(input: {
  scenario: 'supply' | 'reconciliation' | 'customer';
  admissionId: string | null;
  key: string;
  content?: string;
}): Promise<{ caseId: string; sourceContent: string | null }> {
  const service = new IngressService(createIngressStore(apiDb));
  const response = await service.intake({
    body: {
      ...intakeBody(input),
      ...(input.admissionId === null ? {} : { admissionId: input.admissionId }),
    },
    idempotencyKey: input.key,
    actor: testActor(),
    requestId: randomUUID(),
    correlationId: randomUUID(),
  });
  return {
    caseId: response.case.id,
    sourceContent: response.case.sourceContent ?? null,
  };
}

const stubDefinition: WorkflowDefinition = {
  name: 'supply-v1',
  version: '1',
  steps: [],
  policyRevision: 'f84-policy',
  modelRevision: 'stub',
  configRevision: 'stub',
};

async function scheduleRun(caseId: string, admissionId: string | null): Promise<string> {
  const eventId = randomUUID();
  await superuser.query(
    `INSERT INTO nexus.event_inbox (
       id, sandbox_id, consumer_name, event_id, event_type, producer,
       correlation_id, causation_id, occurred_at, envelope, dispatch_state,
       attempt_count, next_attempt_at, received_at, updated_at
     ) VALUES ($1, $2, 'nexus.worker.events.v1', $3, 'nexus.case.created.v1',
               'api', 'f84-test', NULL, clock_timestamp(), $4::jsonb, 'pending',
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
        correlationId: 'f84-test',
        causationId: null,
        producer: 'api',
        payload: {
          caseId,
          title: 'F84 case',
          scenario: 'supply',
          ...(admissionId === null ? {} : { admissionId }),
        },
      }),
    ],
  );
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

  async invoke(): Promise<GatewayProviderResponse> {
    this.calls += 1;
    return {
      output: classifyRecord.outcome.kind === 'success' ? classifyRecord.outcome.output : null,
      usage: { inputTokens: 13, outputTokens: 9 },
      actualCostMicrousd: '140',
      providerRequestId: 'f84-provider-request',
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
  process.env['OPENROUTER_API_KEY'] = 'f84-synthetic-key';
  await superuser.query(
    `TRUNCATE TABLE nexus.model_calls, nexus.budget_accounts,
       nexus.operation_admissions, nexus.workflow_runs, nexus.event_inbox,
       nexus.event_outbox, nexus.ingress_keys, nexus.model_config_validations,
       nexus.model_validation_attempts, nexus.model_runtime_signals,
       nexus.cases CASCADE`,
  );
});

describe('F84 live scenario intake and persisted execution identity', () => {
  it('records accessible text source content and rejects identity-only intake', async () => {
    const created = await intakeCase({
      scenario: 'customer',
      admissionId: null,
      key: 'f84-source-content',
      content: 'Unique synthetic customer message for F84 with no replay record.',
    });
    expect(created.sourceContent).toBe(
      'Unique synthetic customer message for F84 with no replay record.',
    );
    const row = (
      await superuser.query(
        'SELECT source_content FROM nexus.cases WHERE id = $1',
        [created.caseId],
      )
    ).rows[0] as { source_content: string };
    expect(row.source_content).toBe(created.sourceContent);

    const service = new IngressService(createIngressStore(apiDb));
    await expect(
      service.intake({
        body: {
          title: 'Identity only',
          summary: null,
          source: { type: 'text', identity: 'f84-identity-only' },
          scenario: 'customer',
        },
        idempotencyKey: 'f84-identity-only',
        actor: testActor(),
        requestId: randomUUID(),
        correlationId: randomUUID(),
      }),
    ).rejects.toThrow(/invalid/i);
  });

  it('carries a live admission through intake and scheduling into the run read model', async () => {
    await seedLiveValidation('models-live-f84-r1');
    const admissionId = await previewAndAdmit({
      mode: 'live',
      maxMicrousd: '100000',
      key: 'f84-live-supply',
      operationKind: 'supply',
      inputHash: executionInputHashFromParts(
        caseIntakeAdmissionParts(intakeBody({ scenario: 'supply', key: 'f84-live-supply' })),
      ),
    });
    const created = await intakeCase({
      scenario: 'supply',
      admissionId,
      key: 'f84-live-supply',
    });
    const runId = await scheduleRun(created.caseId, admissionId);

    const stored = (
      await superuser.query(
        `SELECT admission_id, execution_context FROM nexus.workflow_runs WHERE id = $1`,
        [runId],
      )
    ).rows[0] as { admission_id: string; execution_context: Record<string, unknown> };
    expect(stored.admission_id).toBe(admissionId);
    expect(stored.execution_context['mode']).toBe('live');
    expect(stored.execution_context['configRevision']).toBe('models-live-f84-r1');
    expect(stored.execution_context['maxMicrousd']).toBe('100000');

    const detail = await new RunQueryService(createRunQueryStore(apiDb)).getDetail(
      SANDBOX_ID,
      runId,
    );
    expect(detail?.execution?.mode).toBe('live');
    expect(detail?.execution?.configRevision).toBe('models-live-f84-r1');
    expect(detail?.execution?.maxMicrousd).toBe('100000');
    expect(detail?.usage).toBeNull();

    const provider = new FakeProvider();
    const account = await runAccount(runId);
    const gateway = pinnedGateway(provider);
    const result = await gateway.invoke(classifyRequest(account.id, runId));
    expect(result.provider).not.toBe('replay');
    expect(provider.calls).toBe(1);

    const calls = (
      await superuser.query(
        `SELECT admission_id, mode, config_revision FROM nexus.model_calls WHERE workflow_run_id = $1`,
        [runId],
      )
    ).rows as Array<{ admission_id: string; mode: string; config_revision: string }>;
    expect(calls).toHaveLength(1);
    expect(calls[0]?.admission_id).toBe(admissionId);
    expect(calls[0]?.mode).toBe('live');
    expect(calls[0]?.config_revision).toBe('models-live-f84-r1');

    const after = await new RunQueryService(createRunQueryStore(apiDb)).getDetail(
      SANDBOX_ID,
      runId,
    );
    expect(after?.usage?.calls).toBe(1);
    expect(after?.usage?.liveCalls).toBe(1);
    expect(Number(after?.usage?.settledMicrousd)).toBeGreaterThan(0);
  });

  it('keeps replay network-free while a live configuration is active', async () => {
    await seedLiveValidation('models-live-f84-r2');
    const admissionId = await previewAndAdmit({
      mode: 'replay',
      maxMicrousd: '100000',
      key: 'f84-replay-supply',
      operationKind: 'supply',
      inputHash: executionInputHashFromParts(
        caseIntakeAdmissionParts(
          intakeBody({ scenario: 'supply', key: 'f84-replay-supply' }),
        ),
      ),
    });
    const created = await intakeCase({
      scenario: 'supply',
      admissionId,
      key: 'f84-replay-supply',
    });
    const runId = await scheduleRun(created.caseId, admissionId);
    const detail = await new RunQueryService(createRunQueryStore(apiDb)).getDetail(
      SANDBOX_ID,
      runId,
    );
    expect(detail?.execution?.mode).toBe('replay');
    expect(detail?.execution?.maxMicrousd).toBe('0');

    const provider = new FakeProvider();
    const account = await runAccount(runId);
    await pinnedGateway(provider).invoke(classifyRequest(account.id, runId));
    expect(provider.calls).toBe(0);
    const calls = (
      await superuser.query(
        `SELECT mode FROM nexus.model_calls WHERE workflow_run_id = $1`,
        [runId],
      )
    ).rows as Array<{ mode: string }>;
    expect(calls).toHaveLength(1);
    expect(calls[0]?.mode).toBe('replay');
  });

  it('admits B and C live contexts without any provider request', async () => {
    await seedLiveValidation('models-live-f84-r3');
    const reconciliation = await previewAndAdmit({
      mode: 'live',
      maxMicrousd: '120000',
      key: 'f84-live-b',
      operationKind: 'reconciliation',
    });
    const customer = await previewAndAdmit({
      mode: 'live',
      maxMicrousd: '90000',
      key: 'f84-live-c',
      operationKind: 'customer',
    });
    const rows = (
      await superuser.query(
        `SELECT id, operation_kind, max_microusd::text, mode
         FROM nexus.operation_admissions
         WHERE id = ANY($1::uuid[]) ORDER BY operation_kind`,
        [[reconciliation, customer]],
      )
    ).rows as Array<{
      id: string;
      operation_kind: string;
      max_microusd: string;
      mode: string;
    }>;
    expect(rows.map((row) => row.operation_kind)).toEqual(['customer', 'reconciliation']);
    expect(rows.map((row) => row.max_microusd)).toEqual(['90000', '120000']);
    expect(rows.every((row) => row.mode === 'live')).toBe(true);
    const calls = await superuser.query('SELECT count(*)::int AS count FROM nexus.model_calls');
    expect((calls.rows[0] as { count: number }).count).toBe(0);
  });
});
