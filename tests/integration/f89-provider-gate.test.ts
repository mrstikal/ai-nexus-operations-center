import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Client, Pool as PgPoolType } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { RunModelCaps } from '@nexus/ai/budgets';
import { loadGatewayLimits } from '@nexus/ai/router';
import { loadReplayManifest } from '@nexus/ai/replay';
import { OpenRouterEmbeddingsClient, OpenRouterClient } from '@nexus/ai/openrouter';
import type { ResolvedRoute } from '@nexus/ai/router';
import type { Actor, GatewayRequest } from '@nexus/contracts';
import { buildModelRevision } from '@nexus/application/admin/model-config';
import {
  RuntimeCapabilitiesService,
  loadFeatures,
} from '@nexus/application/admin/runtime-capabilities';
import { OperationAdmissionService } from '@nexus/application/admission/service';
import { IngressService } from '@nexus/application/ingress/service';
import { RunQueryService } from '@nexus/application/workflows/queries';
import {
  WorkflowDefinitionRegistry,
  type WorkflowDefinition,
} from '@nexus/application/workflows/definitions';
import { caseIntakeAdmissionParts } from '@nexus/contracts';
import { executionInputHashFromParts } from '@nexus/application/admission/operations';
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
import {
  createToolRegistry,
  type ToolDefinition,
} from '@nexus/integrations/tools/registry';
import { createRegistryNativeToolDispatcher } from '@nexus/integrations/tools/native-dispatcher';
import { PinnedWorkerGateway } from '../../apps/worker/src/model-runtime.js';
import { fakeEmbedding, startMetadataFake, type MetadataFake } from '../helpers/f81-metadata-fake.js';

const { Client: PgClient, Pool: PgPool } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const ACTOR_ID = '00000000-0000-4000-8000-000000000189';
const SENTINEL = 'SENTINEL-F89LIVE';
const pricingPath = path.join(root, 'config/pricing.snapshot.json');
const pricingSnapshot = JSON.parse(readFileSync(pricingPath, 'utf8')) as unknown;
const replayManifest = loadReplayManifest(path.join(root, 'fixtures/replay/v1/manifest.json'));
const classifyRecord = replayManifest.records.find(
  (record) => record.recordId === 'classify-success',
)!;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run through pnpm test:integration F89`);
  }
  return value;
}

let superuser: Client;
let apiPool: PgPoolType;
let workerPool: PgPoolType;
let apiDb: ReturnType<typeof createNexusDb>;
let workerDb: ReturnType<typeof createNexusDb>;
let fake: MetadataFake;
let previousKey: string | undefined;
let previousBaseUrl: string | undefined;
let revisionCounter = 0;

function actor(): Actor {
  return { kind: 'human', id: ACTOR_ID, roles: ['operator'] };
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

async function seedLiveValidation(
  chatModel = 'anthropic/claude-haiku-5.5',
  withToolCapability = false,
): Promise<string> {
  revisionCounter += 1;
  const revision = `models-live-f89-${revisionCounter}`;
  const content = buildModelRevision(
    {
      configRevision: revision,
      mode: 'live',
      chatModel,
      verifyModel: 'anthropic/claude-sonnet-5.5',
      embedModel: 'openai/text-embedding-3-small',
      fallbackModel: null,
    },
    pricingSnapshot,
  ) as unknown as Record<string, unknown>;
  if (withToolCapability) {
    const roles = content['roles'] as Record<string, Record<string, unknown>>;
    roles['write'] = {
      ...roles['write'],
      capabilities: ['structured_json', 'tool'],
    };
  }
  const configHash = canonicalJsonSha256(content);
  await superuser.query(
    `INSERT INTO nexus.model_config_validations (
       id, sandbox_id, config_revision, config_hash, mode, status,
       key_configured, config_content, route_checks, privacy_zdr_only,
       privacy_attested_at, privacy_attested_by, privacy_attestation_source,
       expires_at, validated_at, version
     ) VALUES ($1, $2, $3, $4, 'live', 'active', true, $5::jsonb, $6::jsonb,
               true, clock_timestamp(), 'f89-test', 'f89-test',
               clock_timestamp() + interval '1 hour', clock_timestamp(), 1)`,
    [
      randomUUID(),
      SANDBOX_ID,
      revision,
      configHash,
      JSON.stringify(content),
      JSON.stringify(routeChecks()),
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
       config_hash = EXCLUDED.config_hash,
       detail = '{}'::jsonb, observed_at = clock_timestamp()`,
    [SANDBOX_ID, revision, configHash],
  );
  return revision;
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
      pricingPath,
    }),
    () => capabilities.get(),
  );
}

async function preview(input: {
  mode: 'replay' | 'live';
  maxMicrousd: string;
  key: string;
  inputHash?: string;
}): Promise<string> {
  return (
    await admissions().preview(
      {
        operationKind: 'supply',
        mode: input.mode,
        maxMicrousd: input.maxMicrousd,
        inputHash:
          input.inputHash ??
          canonicalJsonSha256({ kind: 'f89-input', key: input.key }),
      },
      actor(),
    )
  ).previewId;
}

async function admit(input: {
  previewId: string;
  mode: 'replay' | 'live';
  maxMicrousd: string;
  consent: boolean;
  key: string;
}): Promise<string> {
  const admitted = await admissions().admit(
    {
      previewId: input.previewId,
      maxMicrousd: input.mode === 'replay' ? '0' : input.maxMicrousd,
      consent: input.consent,
    },
    { actor: actor(), idempotencyKey: input.key },
  );
  return admitted.admissionId;
}

function f89IntakeBody(key: string) {
  return {
    title: 'F89 live case',
    summary: 'F89 controlled provider gate.',
    source: {
      type: 'text' as const,
      identity: `f89-${key}`,
      content: `Novel synthetic source ${SENTINEL} with no replay record.`,
    },
    scenario: 'supply' as const,
  };
}

async function previewAndAdmit(input: {
  mode: 'replay' | 'live';
  maxMicrousd: string;
  key: string;
}): Promise<string> {
  const previewId = await preview({
    ...input,
    inputHash: executionInputHashFromParts(
      caseIntakeAdmissionParts(f89IntakeBody(input.key)),
    ),
  });
  return admit({ ...input, previewId, consent: true });
}

const stubDefinition: WorkflowDefinition = {
  name: 'supply-v1',
  version: '1',
  steps: [],
  policyRevision: 'f89-policy',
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
               'api', 'f89-test', NULL, clock_timestamp(), $4::jsonb, 'pending',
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
        correlationId: 'f89-test',
        causationId: null,
        producer: 'api',
        payload: {
          caseId,
          title: 'F89 case',
          scenario: 'supply',
          ...(admissionId === null ? {} : { admissionId }),
        },
      }),
    ],
  );
  const outcomes = await createWorkflowJournal(workerDb).schedulePendingInbox({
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

async function liveRun(
  admissionId: string,
  intakeKey: string,
): Promise<{ caseId: string; runId: string; accountId: string }> {
  const created = await new IngressService(createIngressStore(apiDb)).intake({
    body: {
      ...f89IntakeBody(intakeKey),
      admissionId,
    },
    idempotencyKey: randomUUID(),
    actor: actor(),
    requestId: randomUUID(),
    correlationId: randomUUID(),
  });
  const caseId = created.case.id;
  const runId = await scheduleRun(caseId, admissionId);
  const accountId = await createSupplyWorkflowStore(workerDb).ensureBudgetAccount(
    SANDBOX_ID,
    runId,
  );
  return { caseId, runId, accountId };
}

function gateway(options: {
  readonly toolDispatcher?: ReturnType<typeof createRegistryNativeToolDispatcher>;
} = {}): PinnedWorkerGateway {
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
    pricingPath,
    ...(options.toolDispatcher === undefined
      ? {}
      : { toolDispatcher: options.toolDispatcher }),
  });
}

function request(input: {
  role: GatewayRequest['role'];
  schema: string;
  text: string;
  runId: string;
  accountId: string;
  capabilities?: GatewayRequest['capabilities'];
  extra?: Partial<GatewayRequest>;
}): GatewayRequest {
  return {
    role: input.role,
    capabilities: input.capabilities ?? ['structured_json'],
    messages: [{ role: 'user', content: [{ kind: 'text', text: input.text }] }],
    outputSchemaId: input.schema,
    allowedToolNames: [],
    workflowRunId: input.runId,
    budgetAccountId: input.accountId,
    maxOutputTokens:
      input.role === 'extract' ? 2000 : input.role === 'vision' ? 1000 : 800,
    stream: false,
    ...input.extra,
  };
}

async function callsForRun(runId: string): Promise<
  Array<{
    id: string;
    mode: string;
    config_revision: string;
    requested_model: string | null;
    requested_transport: string | null;
    reported_provider: string | null;
    reported_model: string | null;
    provider_request_id: string | null;
    settled_microusd: string;
    state: string;
  }>
> {
  const rows = await superuser.query(
    `SELECT id, mode, config_revision, requested_model, requested_transport,
            reported_provider, reported_model, provider_request_id,
            settled_microusd::text, state
     FROM nexus.model_calls
     WHERE workflow_run_id = $1
     ORDER BY created_at, id`,
    [runId],
  );
  return rows.rows as never;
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
  fake = await startMetadataFake({ pricingSnapshotPath: pricingPath });
  previousKey = process.env['OPENROUTER_API_KEY'];
  previousBaseUrl = process.env['OPENROUTER_BASE_URL'];
  process.env['OPENROUTER_API_KEY'] = 'f89-synthetic-worker-key';
  process.env['OPENROUTER_BASE_URL'] = fake.baseUrl;
}, 120_000);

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
  await fake?.close();
  await workerPool?.end();
  await apiPool?.end();
  await superuser?.end();
});

beforeEach(async () => {
  fake.reset();
  await superuser.query(
    `TRUNCATE TABLE nexus.model_calls, nexus.budget_accounts,
       nexus.operation_admissions, nexus.workflow_runs, nexus.event_inbox,
       nexus.event_outbox, nexus.ingress_keys, nexus.model_config_validations,
       nexus.model_validation_attempts, nexus.model_runtime_signals,
       nexus.cases CASCADE`,
  );
});

describe('F89 controlled browser-to-provider boundary', () => {
  it('keeps an explicit replay operation network-free while live configuration is active', async () => {
    await seedLiveValidation();
    const admissionId = await previewAndAdmit({
      mode: 'replay',
      maxMicrousd: '100000',
      key: 'f89-replay',
    });
    const run = await liveRun(admissionId, 'f89-replay');
    const result = await gateway().invoke({
      ...classifyRecord.request,
      workflowRunId: run.runId,
      budgetAccountId: run.accountId,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.provider).toBe('replay');
    expect(fake.chatRequests).toHaveLength(0);
    expect(fake.embeddingRequests).toHaveLength(0);
    const calls = await callsForRun(run.runId);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.mode).toBe('replay');
  });

  it('refuses missing consent, an over-previewed maximum and a changed configuration without provider calls', async () => {
    await seedLiveValidation();
    const previewId = await preview({ mode: 'live', maxMicrousd: '100000', key: 'f89-refuse' });
    await expect(
      admit({ previewId, mode: 'live', maxMicrousd: '100000', consent: false, key: 'f89-refuse' }),
    ).rejects.toMatchObject({ code: 'CONSENT_REQUIRED' });
    await expect(
      admit({ previewId, mode: 'live', maxMicrousd: '150000', consent: true, key: 'f89-refuse' }),
    ).rejects.toMatchObject({ code: 'ABOVE_PREVIEWED_MAX' });

    const secondPreview = await preview({
      mode: 'live',
      maxMicrousd: '100000',
      key: 'f89-changed',
    });
    await superuser.query(
      `UPDATE nexus.model_config_validations SET status = 'retired'
       WHERE sandbox_id = $1 AND status = 'active'`,
      [SANDBOX_ID],
    );
    await seedLiveValidation('anthropic/claude-sonnet-5.5');
    await expect(
      admit({
        previewId: secondPreview,
        mode: 'live',
        maxMicrousd: '100000',
        consent: true,
        key: 'f89-changed',
      }),
    ).rejects.toMatchObject({ code: 'CONFIG_CHANGED' });

    expect(fake.chatRequests).toHaveLength(0);
    expect(fake.embeddingRequests).toHaveLength(0);
    const calls = await superuser.query('SELECT count(*)::int AS count FROM nexus.model_calls');
    expect((calls.rows[0] as { count: number }).count).toBe(0);
  });

  it('serves live structured chat through the HTTP fake, derives answers from the request and persists attribution', async () => {
    const revision = await seedLiveValidation();
    const admissionId = await previewAndAdmit({
      mode: 'live',
      maxMicrousd: '100000',
      key: 'f89-live',
    });
    const run = await liveRun(admissionId, 'f89-live');
    const result = await gateway().invoke(
      request({
        role: 'classify',
        schema: 'document.classification.v1',
        text: `Invoice ${SENTINEL} for purchase order PO-2026-1001`,
        runId: run.runId,
        accountId: run.accountId,
      }),
    );
    if (!result.ok) {
      console.error('f89 live failure', JSON.stringify(result));
    }
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.provider).toBe('openrouter');    expect(result.model).toBe('anthropic/claude-haiku-5.5');
    expect(result.configRevision).toBe(revision);
    expect(result.output).toMatchObject({ kind: 'invoice' });
    expect(result.attribution?.requestedModel).toBe('anthropic/claude-haiku-5.5');
    expect(result.attribution?.reportedProvider).toBe('Azure');
    expect(result.attribution?.providerRequestId).toBe('fake-chat-1');
    expect(fake.chatRequests).toHaveLength(1);
    expect(fake.chatRequests[0]?.sentinels).toContain(SENTINEL);
    expect(fake.chatRequests[0]?.schemaName).toBe('document.classification.v1');
    expect(fake.requests.every((entry) => entry.path.startsWith('/api/v1/'))).toBe(true);

    const calls = await callsForRun(run.runId);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      mode: 'live',
      config_revision: revision,
      requested_model: 'anthropic/claude-haiku-5.5',
      requested_transport: 'openrouter',
      reported_provider: 'Azure',
      reported_model: 'anthropic/claude-haiku-5.5',
      provider_request_id: 'fake-chat-1',
      state: 'settled',
    });
    expect(Number(calls[0]?.settled_microusd)).toBeGreaterThan(0);

    const detail = await new RunQueryService(createRunQueryStore(apiDb)).getDetail(
      SANDBOX_ID,
      run.runId,
    );
    expect(detail?.usage?.calls).toBe(1);
    expect(detail?.usage?.liveCalls).toBe(1);
    expect(detail?.execution?.configRevision).toBe(revision);
  });

  it('validates a novel document extraction and records image parts for vision fallback', async () => {
    await seedLiveValidation();
    const admissionId = await previewAndAdmit({
      mode: 'live',
      maxMicrousd: '100000',
      key: 'f89-document',
    });
    const run = await liveRun(admissionId, 'f89-document');
    const pageText =
      'Invoice\n' +
      `Supplier: Baltic Components OU ${SENTINEL}\n` +
      'Purchase order: PO-2026-1001\n' +
      'Invoice number: INV-2026-3001\n' +
      'Invoice date: 2026-10-29\n' +
      'Due date: 2026-11-28\n' +
      'Currency: EUR\n' +
      'Net amount: 92000\n' +
      'Tax amount: 18400\n' +
      'Total amount: 110400\n' +
      'Quantity: 10\n' +
      'Unit price: 9200\n';
    const extraction = await gateway().invoke(
      request({
        role: 'extract',
        schema: 'document.extraction.v1',
        text: `Document kind: invoice\n--- page 1 ---\n${pageText}`,
        runId: run.runId,
        accountId: run.accountId,
      }),
    );
    expect(extraction.ok).toBe(true);
    if (!extraction.ok) {
      return;
    }
    const output = extraction.output as {
      kind: string;
      fields: Array<{ field: string; value: string | null }>;
    };
    expect(output.kind).toBe('invoice');
    expect(output.fields.find((field) => field.field === 'invoice_number')?.value).toBe(
      'INV-2026-3001',
    );
    expect(output.fields.find((field) => field.field === 'gross_amount_minor')?.value).toBe(
      '110400',
    );

    const image = readFileSync(path.join(root, 'fixtures/documents/intake/tiny.png')).toString(
      'base64',
    );
    const vision = await gateway().invoke({
      role: 'vision',
      capabilities: ['vision', 'structured_json'],
      messages: [
        {
          role: 'user',
          content: [
            {
              kind: 'text',
              text: 'Read only these fields from the selected page crops: invoice_number, gross_amount_minor. Return a value only when it is legible.',
            },
            { kind: 'image_data', mediaType: 'image/png', base64: image },
          ],
        },
      ],
      outputSchemaId: 'document.vision_field.v1',
      allowedToolNames: [],
      workflowRunId: run.runId,
      budgetAccountId: run.accountId,
      maxOutputTokens: 1000,
      stream: false,
    });
    expect(vision.ok).toBe(true);
    const visionRequest = fake.chatRequests.find(
      (entry) => entry.schemaName === 'document.vision_field.v1',
    );
    expect(visionRequest?.imageParts).toBe(1);
    expect(fake.chatRequests.some((entry) => entry.sentinels.includes(SENTINEL))).toBe(true);
  });

  it('serves the embeddings protocol with deterministic vectors and typed failures', async () => {
    const client = new OpenRouterEmbeddingsClient({
      baseUrl: fake.baseUrl,
      apiKey: 'f89-synthetic-worker-key',
      providerConstraint: 'OpenAI',
      model: 'openai/text-embedding-3-small',
      dimensions: 1536,
      maxPromptPriceUsdPerMillion: '10',
    });
    const result = await client.embed({ texts: ['alpha', `${SENTINEL} beta`] });
    expect(result.vectors).toHaveLength(2);
    expect(result.vectors[0]).toEqual(fakeEmbedding('alpha', 1536));
    expect(result.vectors[1]).toEqual(fakeEmbedding(`${SENTINEL} beta`, 1536));
    expect(result.inputTokens).toBeGreaterThan(0);
    expect(result.actualCostMicrousd).not.toBeNull();
    expect(fake.embeddingRequests[0]?.dimensions).toBe(1536);
    expect(fake.embeddingRequests[0]?.texts).toContain(`${SENTINEL} beta`);

    fake.queueEmbeddingError(401);
    await expect(client.embed({ texts: ['alpha'] })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });

  it('maps provider failures to typed gateway results and never silently replays', async () => {    await seedLiveValidation();

    async function freshProbe(): Promise<{
      invoke: () => Promise<Awaited<ReturnType<PinnedWorkerGateway['invoke']>>>;
      runId: string;
    }> {
      const key = `f89-failure-${randomUUID()}`;
      const admissionId = await previewAndAdmit({
        mode: 'live',
        maxMicrousd: '100000',
        key,
      });
      const run = await liveRun(admissionId, key);
      return {
        runId: run.runId,
        invoke: () =>
          gateway().invoke(
            request({
              role: 'classify',
              schema: 'document.classification.v1',
              text: `${SENTINEL} provider failure probe ${randomUUID()}`,
              runId: run.runId,
              accountId: run.accountId,
            }),
          ),
      };
    }

    fake.setChatError(401);
    const unauthorized = await (await freshProbe()).invoke();
    expect(unauthorized.ok).toBe(false);
    if (!unauthorized.ok) {
      expect(unauthorized.code).toBe('UNAUTHORIZED');
    }

    fake.setChatError(429);
    const rateLimited = await (await freshProbe()).invoke();
    expect(rateLimited.ok).toBe(false);
    if (!rateLimited.ok) {
      expect(rateLimited.code).toBe('RATE_LIMIT');
      expect(rateLimited.retryable).toBe(true);
    }

    fake.setChatError(500);
    const serverProbe = await freshProbe();
    const unavailable = await serverProbe.invoke();
    expect(unavailable.ok).toBe(false);
    if (!unavailable.ok) {
      expect(['UNAVAILABLE', 'TOOL_LIMIT']).toContain(unavailable.code);
    }

    fake.setChatError(null);
    fake.setMalformedChat(true);
    const malformed = await (await freshProbe()).invoke();
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) {
      expect(malformed.code).toBe('UNAVAILABLE');
    }
    fake.setMalformedChat(false);

    const calls = await callsForRun(serverProbe.runId);
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls.every((call) => call.mode === 'live')).toBe(true);
  });

  it('keeps a run on its admitted revision after a newer configuration is activated', async () => {
    const first = await seedLiveValidation('anthropic/claude-haiku-5.5');
    const admissionId = await previewAndAdmit({
      mode: 'live',
      maxMicrousd: '100000',
      key: 'f89-pinned',
    });
    const run = await liveRun(admissionId, 'f89-pinned');
    await superuser.query(
      `UPDATE nexus.model_config_validations SET status = 'retired'
       WHERE sandbox_id = $1 AND status = 'active'`,
      [SANDBOX_ID],
    );
    const second = await seedLiveValidation('anthropic/claude-sonnet-5.5');
    expect(second).not.toBe(first);

    const blocked = await gateway().invoke(
      request({
        role: 'classify',
        schema: 'document.classification.v1',
        text: `Unique delayed supplier notice ${SENTINEL} for PO-2026-1001`,
        runId: run.runId,
        accountId: run.accountId,
      }),
    );
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(
        blocked.diagnostics.some((value) => value.includes('admission_config_not_active')),
      ).toBe(true);
    }
    expect(fake.chatRequests).toHaveLength(0);
    const calls = await superuser.query(
      'SELECT count(*)::int AS count FROM nexus.model_calls WHERE workflow_run_id = $1',
      [run.runId],
    );
    expect((calls.rows[0] as { count: number }).count).toBe(0);
    const stored = await superuser.query<{ execution_context: Record<string, unknown> }>(
      'SELECT execution_context FROM nexus.workflow_runs WHERE id = $1',
      [run.runId],
    );
    expect(stored.rows[0]?.execution_context['configRevision']).toBe(first);
  });

  it('dispatches a native tool round through the production registry and the controlled HTTP fake', async () => {
    await seedLiveValidation('anthropic/claude-haiku-5.5', true);
    const admissionId = await previewAndAdmit({
      mode: 'live',
      maxMicrousd: '100000',
      key: 'f89-tools',
    });
    const run = await liveRun(admissionId, 'f89-tools');
    const toolName = 'cases.search';
    const definition: ToolDefinition = {
      descriptor: {
        name: toolName,
        schemaVersion: 1,
        permission: ['operator'],
        toolClass: 'read',
        supportedScenarios: ['A'],
        maxResults: 5,
        timeoutMs: 1000,
        retryable: false,
        redaction: { mode: 'none', allowedFields: [] },
        budgetWeight: 1,
        argumentSchemaId: 'cases.search.arguments.v1',
        resultSchemaId: 'cases.search.result.v1',
        maxArgumentBytes: 1024,
        maxResultBytes: 4096,
      },
      argumentSchema: z.object({ query: z.string().min(1).max(200) }).strict(),
      resultSchema: z
        .object({ sandboxId: z.uuid(), results: z.array(z.object({ id: z.uuid() })) })
        .strict(),
      countResults: (value) => (value as { results: unknown[] }).results.length,
      execute: async () => ({
        sandboxId: SANDBOX_ID,
        results: [{ id: run.caseId }],
      }),
    };
    const dispatcher = createRegistryNativeToolDispatcher({
      definitions: [definition],
      registry: createToolRegistry([definition]),
    });
    fake.armToolCall({ name: toolName, arguments: { query: SENTINEL } });
    const result = await gateway({ toolDispatcher: dispatcher }).invoke({
      role: 'write',
      capabilities: ['structured_json', 'tool'],
      messages: [
        {
          role: 'user',
          content: [{ kind: 'text', text: `Find cases for ${SENTINEL} and answer.` }],
        },
      ],
      outputSchemaId: 'assistant.reply.v1',
      allowedToolNames: [toolName],
      toolContext: {
        sandboxId: SANDBOX_ID,
        requestId: 'f89-tool-request',
        correlationId: 'f89-tool-correlation',
        actor: actor(),
        scenario: 'A',
        workflowStep: 'tool_search',
      },
      workflowRunId: run.runId,
      budgetAccountId: run.accountId,
      maxOutputTokens: 1200,
      stream: false,
    }    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.toolTraces?.[0]?.toolName).toBe(toolName);
    expect(fake.chatRequests).toHaveLength(2);
    expect(fake.chatRequests[1]?.inputText).toContain('NATIVE_TOOL_RESULTS_JSON');
    expect(fake.chatRequests[1]?.inputText).toContain(SENTINEL);
    const calls = await callsForRun(run.runId);
    expect(calls).toHaveLength(2);
  });

  it('keeps the persisted ledger and usage readable from a restarted gateway', async () => {
    await seedLiveValidation();
    const admissionId = await previewAndAdmit({
      mode: 'live',
      maxMicrousd: '100000',
      key: 'f89-restart',
    });
    const run = await liveRun(admissionId, 'f89-restart');
    const first = await gateway().invoke(
      request({
        role: 'classify',
        schema: 'document.classification.v1',
        text: `${SENTINEL} restart inspection`,
        runId: run.runId,
        accountId: run.accountId,
      }),
    );
    expect(first.ok).toBe(true);

    const restarted = gateway();
    const second = await restarted.invoke(
      request({
        role: 'extract',
        schema: 'document.extraction.v1',
        text: `Document kind: supply_exception\n--- page 1 ---\nSupplier: Baltic Components OU ${SENTINEL}\nPurchase order: PO-2026-1001\nRevised promised arrival: 2026-11-20\nRevised quantity: 100\n`,
        runId: run.runId,
        accountId: run.accountId,
      }),
    );
    expect(second.ok).toBe(true);
    expect(fake.chatRequests).toHaveLength(2);
    const calls = await callsForRun(run.runId);
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => call.state === 'settled')).toBe(true);
    const detail = await new RunQueryService(createRunQueryStore(apiDb)).getDetail(
      SANDBOX_ID,
      run.runId,
    );
    expect(detail?.usage?.calls).toBe(2);
    expect(detail?.usage?.liveCalls).toBe(2);
    expect(
      calls.reduce((total, call) => total + Number(call.settled_microusd), 0),
    ).toBe(Number(detail?.usage?.settledMicrousd));
  });

  it('reports timeouts and truncated streams as typed failures instead of silent success', async () => {
    const route: ResolvedRoute = {
      role: 'classify',
      provider: 'openrouter',
      model: 'anthropic/claude-haiku-5.5',
      capabilities: ['structured_json'],
      prompt: {
        role: 'classify',
        version: 'v1',
        instructions: 'Return a classification payload.',
        contentHash: '0'.repeat(64),
      },
      maxOutputTokens: 800,
      pricing: {
        inputMicrousdPerToken: '1',
        outputMicrousdPerToken: '1',
      },
      isFallback: false,
    };
    const request: GatewayRequest = {
      role: 'classify',
      capabilities: ['structured_json'],
      messages: [{ role: 'user', content: [{ kind: 'text', text: `${SENTINEL} timeout` }] }],
      outputSchemaId: 'document.classification.v1',
      allowedToolNames: [],
      workflowRunId: null,
      budgetAccountId: null,
      maxOutputTokens: 800,
      stream: false,
    };
    const timeoutClient = new OpenRouterClient({
      baseUrl: fake.baseUrl,
      apiKey: 'f89-synthetic-worker-key',
      timeoutMs: 50,
      providerConstraint: 'Azure',
      maxPromptPriceUsdPerMillion: '100',
      maxCompletionPriceUsdPerMillion: '100',
    });
    fake.setChatDelay(1000);
    await expect(
      timeoutClient.invoke({ route, request }),
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
    fake.setChatDelay(null);

    const streamClient = new OpenRouterClient({
      baseUrl: fake.baseUrl,
      apiKey: 'f89-synthetic-worker-key',
      providerConstraint: 'Azure',
      maxPromptPriceUsdPerMillion: '100',
      maxCompletionPriceUsdPerMillion: '100',
    });
    fake.setTruncateStream(true);
    const events: Array<{ kind: string; truncated?: boolean }> = [];
    for await (const event of streamClient.stream({
      route,
      request: { ...request, stream: true },
    })) {
      events.push(event);
    }
    fake.setTruncateStream(false);
    const terminal = events.at(-1);
    expect(terminal?.kind).toBe('error');
    expect(terminal?.truncated).toBe(true);
  });
});
