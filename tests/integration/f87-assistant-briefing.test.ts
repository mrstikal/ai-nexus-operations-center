import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Client, Pool as PgPoolType } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Actor, DashboardSnapshot } from '@nexus/contracts';
import type { RuntimeCapabilities } from '@nexus/application/admin/runtime-capabilities';
import { loadPricingSnapshot } from '@nexus/ai/openrouter';
import { RunModelCaps } from '@nexus/ai/budgets';
import { loadGatewayLimits } from '@nexus/ai/router';
import { loadReplayManifest } from '@nexus/ai/replay';
import { OperationAdmissionService } from '@nexus/application/admission/service';
import { executionInputHashFromParts } from '@nexus/application/admission/operations';
import { AssistantService } from '@nexus/application/assistant/service';
import {
  DashboardBriefingProcessor,
  DashboardBriefingService,
} from '@nexus/application/dashboard/briefing';
import {
  DashboardQueryService,
  InMemoryDashboardSnapshotCache,
} from '@nexus/application/dashboard/queries';
import { buildModelRevision } from '@nexus/application/admin/model-config';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import { createNexusDb } from '@nexus/db/connection';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createAssistantStore } from '@nexus/db/repositories/assistant';
import { createDashboardStore } from '@nexus/db/repositories/dashboard';
import { createModelCallLedger } from '@nexus/db/repositories/model-calls';
import { createOperationAdmissionStore } from '@nexus/db/repositories/operation-admissions';
import { PinnedWorkerGateway } from '../../apps/worker/src/model-runtime.js';
import {
  AdmittedBriefingGenerator,
  LiveBriefingGenerator,
} from '../../apps/worker/src/dashboard.module.js';

const { Client: PgClient, Pool: PgPool } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const CASE_ID = 'f8700000-0000-4000-8000-000000000001';
const EVIDENCE_ID = 'f87e0000-0000-4000-8000-000000000001';
const MEMORY_ENTRY_ID = 'f87b0000-0000-4000-8000-000000000001';
const MEMORY_REVISION_ID = 'f87b0000-0000-4000-8000-000000000002';
const MEMORY_EVIDENCE_ID = 'f87e0000-0000-4000-8000-000000000002';
const ACTOR: Actor = { kind: 'human', id: 'f87-integrator', roles: ['admin'] };
const pricingSnapshot = JSON.parse(
  JSON.stringify(loadPricingSnapshot(path.join(root, 'config/pricing.snapshot.json'))),
) as ReturnType<typeof loadPricingSnapshot>;

const LIVE_REVISION = 'models-live-f87-integration';
const MEMORY_SUMMARY =
  'Approved operational memory: delayed monitor deliveries were covered by Rhine Technical Supply after Baltic slipped.';
const FEATURE_QUESTION = 'What approved operational memory do we have about delayed monitor deliveries?';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run through pnpm test:integration F87`);
  }
  return value;
}

let superuser: Client;
let apiPool: PgPoolType;
let workerPool: PgPoolType;
let apiDb: ReturnType<typeof createNexusDb>;
let workerDb: ReturnType<typeof createNexusDb>;
let gateway: PinnedWorkerGateway;
let server: ReturnType<typeof createServer>;
let baseUrl = '';
let providerRequests = 0;
let providerBodies: Array<Record<string, unknown>> = [];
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

function assistantReply(text: string) {
  const memory = text.includes(MEMORY_EVIDENCE_ID);
  const evidence = text.includes(EVIDENCE_ID);
  const citation = memory
    ? { evidenceId: MEMORY_EVIDENCE_ID, label: 'Approved historical experience' }
    : evidence
      ? { evidenceId: EVIDENCE_ID, label: 'Case evidence' }
      : null;
  return {
    answer: citation === null
      ? 'I cannot answer that from the available operational sources.'
      : 'The available evidence supports this answer.',
    abstained: citation === null,
    citations: citation === null ? [] : [citation],
    suggestedAction: null,
  };
}

function fakeProvider(request: IncomingMessage, response: ServerResponse): void {
  let raw = '';
  request.on('data', (chunk: Buffer) => {
    raw += chunk.toString('utf8');
  });
  request.on('end', () => {
    providerRequests += 1;
    const body = JSON.parse(raw) as Record<string, unknown>;
    providerBodies.push(body);
    const schemaName = (
      (body['response_format'] as { json_schema?: { name?: string } } | undefined)
        ?.json_schema?.name
    );
    const text = JSON.stringify(body['messages'] ?? '');
    const output =
      schemaName === 'dashboard.briefing.v1'
        ? {
            sections: [
              {
                title: 'Operational state',
                text: 'The snapshot reports the current operational state without an estimate.',
                metricKeys: ['cases.open'],
                caseIds: [],
              },
            ],
          }
        : assistantReply(text);
    json(response, {
      id: `fake-f87-${providerRequests}`,
      choices: [{ message: { content: JSON.stringify(output) } }],
      usage: {
        prompt_tokens: 40,
        completion_tokens: 12,
        cost: 0.000002,
      },
    });
  });
}

async function seedLiveValidation(): Promise<void> {
  const content = buildModelRevision(
    {
      configRevision: LIVE_REVISION,
      mode: 'live',
      chatModel: 'anthropic/claude-haiku-5.5',
      verifyModel: 'anthropic/claude-sonnet-5.5',
      embedModel: 'openai/text-embedding-3-small',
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
               true, clock_timestamp(), 'f87-test', 'f87-test', NULL,
               clock_timestamp(), 1)`,
    [
      randomUUID(),
      SANDBOX_ID,
      LIVE_REVISION,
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
    ],
  );
}

function admissions(): OperationAdmissionService {
  const capabilities = {
    operations: [
      { operation: 'consequential_workflow', ready: true, blockers: [] },
      { operation: 'assistant', ready: true, blockers: [] },
      { operation: 'briefing', ready: true, blockers: [] },
      { operation: 'indexing', ready: true, blockers: [] },
    ],
  } as unknown as RuntimeCapabilities;
  return new OperationAdmissionService(
    createOperationAdmissionStore(apiDb),
    async () => capabilities,
  );
}

async function admit(input: {
  readonly operationKind: 'assistant' | 'briefing';
  readonly mode: 'replay' | 'live';
  readonly maxMicrousd: string;
  readonly parts: readonly string[];
}): Promise<string> {
  const service = admissions();
  const preview = await service.preview(
    {
      operationKind: input.operationKind,
      mode: input.mode,
      maxMicrousd: input.mode === 'replay' ? '0' : input.maxMicrousd,
      inputHash: executionInputHashFromParts(input.parts),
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

function apiAssistant(): AssistantService {
  return new AssistantService(createAssistantStore(apiDb));
}

function workerAssistant(): AssistantService {
  return new AssistantService(createAssistantStore(workerDb));
}

function briefings(): {
  createService: DashboardBriefingService;
  processor: DashboardBriefingProcessor;
  generator: AdmittedBriefingGenerator;
} {
  return {
    createService: new DashboardBriefingService(createDashboardStore(apiDb)),
    processor: new DashboardBriefingProcessor(createDashboardStore(workerDb)),
    generator: new AdmittedBriefingGenerator(
      new LiveBriefingGenerator(() => gateway),
    ),
  };
}

async function snapshot(): Promise<DashboardSnapshot> {
  return new DashboardQueryService(
    createDashboardStore(apiDb),
    new InMemoryDashboardSnapshotCache(),
  ).getSnapshot();
}

async function createAssistantRun(input: {
  readonly admissionId?: string;
  readonly question: string;
  readonly caseId?: string | null;
}): Promise<string> {
  const run = await apiAssistant().createRun(
    {
      ...(input.caseId === undefined ? {} : { caseId: input.caseId }),
      question: input.question,
      ...(input.admissionId === undefined ? {} : { admissionId: input.admissionId }),
    },
    {
      actor: { id: 'f87-operator', roles: ['operator'] },
      requestId: randomUUID(),
      correlationId: randomUUID(),
      idempotencyKey: randomUUID(),
    },
  );
  return run.id;
}

async function processAssistant(): Promise<void> {
  const processed = await workerAssistant().processNext(() => gateway);
  if (!processed) {
    throw new Error('No assistant run was claimed');
  }
}

async function assistantRun(runId: string) {
  const service = apiAssistant();
  return service.getRun(runId);
}

async function createBriefing(admissionId: string): Promise<string> {
  const created = await briefings().createService.create(
    await snapshot(),
    'f87-operator',
    randomUUID(),
    admissionId,
  );
  return created.id;
}

async function processBriefing(): Promise<void> {
  const processed = await briefings().processor.processNext(
    briefings().generator,
  );
  if (!processed) {
    throw new Error('No briefing was claimed');
  }
}

async function getBriefing(id: string) {
  return briefings().createService.get(id);
}

async function seedCaseData(): Promise<void> {
  await superuser.query(
    `INSERT INTO nexus.cases (
       id, sandbox_id, title, summary, status, version, terminal_reason, origin,
       created_at, updated_at
     ) VALUES ($1, $2, 'F87 review case', 'A87 review case summary.', 'resolved', 1,
               'f87', 'runtime', clock_timestamp(), clock_timestamp())`,
    [CASE_ID, SANDBOX_ID],
  );
  await superuser.query(
    `INSERT INTO nexus.evidence (
       id, sandbox_id, case_id, kind, source_status, source_system, source_type,
       source_id, source_version, source_sandbox_id, content_hash, locator,
       captured_facts, missing_reason, captured_at
     ) VALUES ($1, $2, $3, 'enterprise_snapshot', 'available', 'enterprise',
               'supplier', '30000000-0000-4000-8000-0000000000f7', 1, $2, $4,
               NULL, '{"reference":"SUP-F87"}'::jsonb, NULL, clock_timestamp())`,
    [EVIDENCE_ID, SANDBOX_ID, CASE_ID, createHash('sha256').update('f87-evidence').digest('hex')],
  );
  await superuser.query(
    `INSERT INTO nexus.evidence (
       id, sandbox_id, case_id, kind, source_status, source_system, source_type,
       source_id, source_version, source_sandbox_id, content_hash, locator,
       captured_facts, missing_reason, captured_at
     ) VALUES ($1, $2, NULL, 'calculation', 'available', NULL, NULL, NULL, NULL,
               NULL, $3, NULL, '{"marker":"f87-memory"}'::jsonb, NULL,
               clock_timestamp())`,
    [MEMORY_EVIDENCE_ID, SANDBOX_ID, 'e'.repeat(64)],
  );
  await superuser.query(
    `INSERT INTO nexus.memory_entries (
       id, sandbox_id, case_id, state, current_revision_id, review_due_at,
       approved_at, approved_by_id, requested_by_id, revoked_at,
       revoked_reason, version, created_at, updated_at
     ) VALUES ($1, $2, $3, 'approved', NULL, '2027-06-01T09:00:00Z',
               '2026-10-01T09:00:00Z', 'finance.admin', 'operator', NULL, NULL, 2,
               clock_timestamp(), clock_timestamp())`,
    [MEMORY_ENTRY_ID, SANDBOX_ID, CASE_ID],
  );
  await superuser.query(
    `INSERT INTO nexus.memory_revisions (
       id, sandbox_id, entry_id, revision_number, summary, applicability,
       outcome, source_case_version, source_hash, authored_by_kind,
       authored_by_id, created_at
     ) VALUES ($1, $2, $3, 1, $4, '{"productIds":[],"supplierIds":[]}'::jsonb,
               'resolved', 1, $5, 'human', 'finance.admin',
               '2026-10-01T09:00:00Z')`,
    [MEMORY_REVISION_ID, SANDBOX_ID, MEMORY_ENTRY_ID, MEMORY_SUMMARY, 'd'.repeat(64)],
  );
  await superuser.query(
    `UPDATE nexus.memory_entries SET current_revision_id = $1 WHERE id = $2`,
    [MEMORY_REVISION_ID, MEMORY_ENTRY_ID],
  );
  await superuser.query(
    `INSERT INTO nexus.memory_evidence (
       id, sandbox_id, entry_id, revision_id, evidence_id, relation, created_at
     ) VALUES ($1, $2, $3, $4, $5, 'case_evidence', clock_timestamp())`,
    [randomUUID(), SANDBOX_ID, MEMORY_ENTRY_ID, MEMORY_REVISION_ID, MEMORY_EVIDENCE_ID],
  );
}

describe('F87 admitted assistant and briefing execution', () => {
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
    process.env['OPENROUTER_API_KEY'] = 'f87-integration-key';
    process.env['OPENROUTER_BASE_URL'] = baseUrl;

    gateway = new PinnedWorkerGateway(workerDb, {
      limits: loadGatewayLimits(path.resolve('config/limits.json')),
      ledger: createModelCallLedger(workerDb),
      replay: loadReplayManifest(
        path.resolve('fixtures/replay/v1/manifest.json'),
      ).adapter,
      caps: new RunModelCaps({
        maxPhysicalAttempts: 2,
        maxToolRounds: 1,
        maxToolCalls: 3,
      }),
    });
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
    providerBodies = [];
    await superuser.query(
      `TRUNCATE TABLE
         nexus.assistant_run_events,
         nexus.assistant_messages,
         nexus.assistant_runs,
         nexus.assistant_conversations,
         nexus.dashboard_briefings,
         nexus.operation_admissions,
         nexus.budget_accounts,
         nexus.model_calls,
         nexus.model_config_validations,
         nexus.model_runtime_signals,
         nexus.memory_feedback,
         nexus.memory_evidence,
         nexus.memory_revisions,
         nexus.memory_entries,
         nexus.evidence,
         nexus.cases
       CASCADE`,
    );
    await superuser.query(
      `INSERT INTO nexus.sandboxes
         (id, name, status, business_effective_at, version, created_at, updated_at)
       VALUES ($1, 'F87 sandbox', 'active', clock_timestamp(), 1,
               clock_timestamp(), clock_timestamp())
       ON CONFLICT (id) DO NOTHING`,
      [SANDBOX_ID],
    );
    await superuser.query(
      `UPDATE nexus.active_sandbox
       SET sandbox_id = $1, updated_at = clock_timestamp()
       WHERE singleton = true`,
      [SANDBOX_ID],
    );
    await seedLiveValidation();
    await seedCaseData();
  }, 120_000);

  it('dispatches a live assistant run through the admitted pin and the fake HTTP provider', async () => {
    const question = `Summarize the evidence ${EVIDENCE_ID}.`;
    const parts = ['assistant', CASE_ID, '', question];
    const admissionId = await admit({
      operationKind: 'assistant',
      mode: 'live',
      maxMicrousd: '50000',
      parts,
    });
    const runId = await createAssistantRun({
      admissionId,
      question,
      caseId: CASE_ID,
    });
    await processAssistant();
    const run = await assistantRun(runId);
    expect(run.status).toBe('completed');
    expect(run.mode).toBe('live');
    expect(run.admissionId).toBe(admissionId);
    expect(run.configRevision).toBe(LIVE_REVISION);
    expect(run.cost?.basis).not.toBe('replay');
    expect(providerRequests).toBe(1);

    const calls = await superuser.query<{
      admission_id: string;
      operation_owner_kind: string;
      config_revision: string;
      settled_basis: string;
    }>(
      `SELECT admission_id, operation_owner_kind, config_revision, settled_basis
       FROM nexus.model_calls
       WHERE operation_owner_kind = 'assistant'`,
    );
    expect(calls.rows[0]).toMatchObject({
      admission_id: admissionId,
      operation_owner_kind: 'assistant',
      config_revision: LIVE_REVISION,
      settled_basis: 'reported',
    });
    const accounts = await superuser.query<{ cap_microusd: string }>(
      `SELECT cap_microusd FROM nexus.budget_accounts WHERE owner_kind = 'assistant'`,
    );
    expect(accounts.rows[0]?.cap_microusd).toBe('50000');
  }, 120_000);

  it('keeps explicit replay network-free while a live configuration is active', async () => {
    const question = 'What is the weather in Paris?';
    const parts = ['assistant', '', '', question];
    const admissionId = await admit({
      operationKind: 'assistant',
      mode: 'replay',
      maxMicrousd: '0',
      parts,
    });
    const runId = await createAssistantRun({ admissionId, question });
    await processAssistant();
    const run = await assistantRun(runId);
    expect(run.status).toBe('completed');
    expect(run.mode).toBe('replay');
    expect(run.admissionId).toBe(admissionId);
    expect(run.cost?.basis).toBe('replay');
    expect(providerRequests).toBe(0);
  }, 120_000);

  it('serves three sequential requests in one long-lived worker with independent caps', async () => {
    const question = `Summarize the evidence ${EVIDENCE_ID}.`;
    for (let index = 0; index < 3; index += 1) {
      const admissionId = await admit({
        operationKind: 'assistant',
        mode: 'live',
        maxMicrousd: '50000',
        parts: ['assistant', CASE_ID, '', question],
      });
      const runId = await createAssistantRun({
        admissionId,
        question,
        caseId: CASE_ID,
      });
      await processAssistant();
      const run = await assistantRun(runId);
      expect(run.status).toBe('completed');
    }
    expect(providerRequests).toBe(3);

    const tinyAdmission = await admit({
      operationKind: 'assistant',
      mode: 'live',
      maxMicrousd: '1',
      parts: ['assistant', CASE_ID, '', question],
    });
    const deniedRunId = await createAssistantRun({
      admissionId: tinyAdmission,
      question,
      caseId: CASE_ID,
    });
    await processAssistant();
    const denied = await assistantRun(deniedRunId);
    expect(denied.status).toBe('failed');
    expect(denied.errorCode).toContain('ASSISTANT_BUDGET');
    expect(providerRequests).toBe(3);

    const nextAdmission = await admit({
      operationKind: 'assistant',
      mode: 'live',
      maxMicrousd: '50000',
      parts: ['assistant', CASE_ID, '', question],
    });
    const nextRunId = await createAssistantRun({
      admissionId: nextAdmission,
      question,
      caseId: CASE_ID,
    });
    await processAssistant();
    expect((await assistantRun(nextRunId)).status).toBe('completed');
    expect(providerRequests).toBe(4);
  }, 180_000);

  it('rejects a changed input and a foreign operation admission with zero provider calls', async () => {
    const question = `Summarize the evidence ${EVIDENCE_ID}.`;
    const admissionId = await admit({
      operationKind: 'assistant',
      mode: 'live',
      maxMicrousd: '50000',
      parts: ['assistant', CASE_ID, '', question],
    });
    await expect(
      createAssistantRun({
        admissionId,
        question: 'A different question.',
        caseId: CASE_ID,
      }),
    ).rejects.toThrow(/input changed/i);
    expect(providerRequests).toBe(0);

    const briefingAdmission = await admit({
      operationKind: 'briefing',
      mode: 'live',
      maxMicrousd: '30000',
      parts: ['briefing'],
    });
    await expect(
      createAssistantRun({
        admissionId: briefingAdmission,
        question,
        caseId: CASE_ID,
      }),
    ).rejects.toThrow(/not a assistant operation/i);
    expect(providerRequests).toBe(0);
  }, 120_000);

  it('dispatches live and replay briefings by their admitted context', async () => {
    const liveAdmission = await admit({
      operationKind: 'briefing',
      mode: 'live',
      maxMicrousd: '30000',
      parts: ['briefing'],
    });
    const liveId = await createBriefing(liveAdmission);
    await processBriefing();
    const live = await getBriefing(liveId);
    expect(live.status).toBe('completed');
    expect(live.mode).toBe('live');
    expect(live.admissionId).toBe(liveAdmission);
    expect(live.configRevision).toBe(LIVE_REVISION);
    expect(live.maxMicrousd).toBe('30000');
    expect(live.usage).toEqual({ inputTokens: 40, outputTokens: 12 });
    expect(live.cost?.basis).not.toBe('replay');
    expect(providerRequests).toBe(1);
    const liveAccount = await superuser.query<{ cap_microusd: string }>(
      `SELECT cap_microusd FROM nexus.budget_accounts WHERE owner_kind = 'briefing'`,
    );
    expect(liveAccount.rows[0]?.cap_microusd).toBe('30000');

    const replayAdmission = await admit({
      operationKind: 'briefing',
      mode: 'replay',
      maxMicrousd: '0',
      parts: ['briefing'],
    });
    const replayId = await createBriefing(replayAdmission);
    await processBriefing();
    const replay = await getBriefing(replayId);
    expect(replay.status).toBe('completed');
    expect(replay.mode).toBe('replay');
    expect(replay.usage).toBeNull();
    expect(replay.cost).toEqual({ amountMicrousd: '0', basis: 'replay' });
    expect(replay.sections.length).toBeGreaterThan(0);
    expect(providerRequests).toBe(1);

    const secondLive = await admit({
      operationKind: 'briefing',
      mode: 'live',
      maxMicrousd: '30000',
      parts: ['briefing'],
    });
    const secondId = await createBriefing(secondLive);
    await processBriefing();
    expect((await getBriefing(secondId)).status).toBe('completed');
    expect(providerRequests).toBe(2);
  }, 180_000);

  it('fails a live briefing below its reservation without a provider call and still serves the next one', async () => {
    const tiny = await admit({
      operationKind: 'briefing',
      mode: 'live',
      maxMicrousd: '1',
      parts: ['briefing'],
    });
    const tinyId = await createBriefing(tiny);
    await processBriefing();
    const failed = await getBriefing(tinyId);
    expect(failed.status).toBe('failed');
    expect(failed.errorCode).toContain('BRIEFING_BUDGET');
    expect(providerRequests).toBe(0);

    const full = await admit({
      operationKind: 'briefing',
      mode: 'live',
      maxMicrousd: '30000',
      parts: ['briefing'],
    });
    const fullId = await createBriefing(full);
    await processBriefing();
    expect((await getBriefing(fullId)).status).toBe('completed');
    expect(providerRequests).toBe(1);
  }, 120_000);

  it('blocks an admitted live run when its pinned configuration is retired, never replaying it', async () => {
    const question = `Summarize the evidence ${EVIDENCE_ID}.`;
    const admissionId = await admit({
      operationKind: 'assistant',
      mode: 'live',
      maxMicrousd: '50000',
      parts: ['assistant', CASE_ID, '', question],
    });
    await superuser.query(
      `UPDATE nexus.model_config_validations SET status = 'retired' WHERE sandbox_id = $1`,
      [SANDBOX_ID],
    );
    const runId = await createAssistantRun({
      admissionId,
      question,
      caseId: CASE_ID,
    });
    await processAssistant();
    const run = await assistantRun(runId);
    expect(run.status).toBe('failed');
    expect(run.errorCode).toContain('ASSISTANT_UNAVAILABLE');
    expect(run.mode).toBe('live');
    expect(providerRequests).toBe(0);
    const calls = await superuser.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM nexus.model_calls`,
    );
    expect(calls.rows[0]?.count).toBe('0');
  }, 120_000);

  it('keeps legacy unadmitted assistant and briefing rows as explicit replay', async () => {
    const question = 'What is the weather in Paris?';
    const conversationId = randomUUID();
    const runId = randomUUID();
    await superuser.query(
      `INSERT INTO nexus.assistant_conversations (
         id, sandbox_id, case_id, title, version, created_at, updated_at
       ) VALUES ($1, $2, NULL, 'F87 legacy', 1, clock_timestamp(), clock_timestamp())`,
      [conversationId, SANDBOX_ID],
    );
    await superuser.query(
      `INSERT INTO nexus.assistant_runs (
         id, sandbox_id, conversation_id, case_id, status, mode, question,
         idempotency_key, answer, citations, cost_amount_microusd, cost_basis,
         error_code, version, created_at, updated_at
       ) VALUES ($1, $2, $3, NULL, 'queued', 'replay', $4, $5, NULL,
                 '[]'::jsonb, NULL, NULL, NULL, 1, clock_timestamp(),
                 clock_timestamp())`,
      [runId, SANDBOX_ID, conversationId, question, randomUUID()],
    );
    await processAssistant();
    const run = await assistantRun(runId);
    expect(run.status).toBe('completed');
    expect(run.mode).toBe('replay');
    expect(run.admissionId).toBeNull();
    expect(run.cost?.basis).toBe('replay');
    expect(providerRequests).toBe(0);

    const snapshotValue = await snapshot();
    const briefingId = randomUUID();
    await superuser.query(
      `INSERT INTO nexus.dashboard_briefings (
         id, sandbox_id, snapshot_id, snapshot, snapshot_hash, status,
         idempotency_key, requested_by_id, version, created_at, updated_at
       ) VALUES ($1, $2, $3, $4::jsonb, $5, 'queued', $6, 'f87-legacy', 1,
                 clock_timestamp(), clock_timestamp())`,
      [
        briefingId,
        SANDBOX_ID,
        snapshotValue.snapshotId,
        JSON.stringify(snapshotValue),
        canonicalJsonSha256(snapshotValue as unknown as Record<string, unknown>),
        randomUUID(),
      ],
    );
    await processBriefing();
    const briefing = await getBriefing(briefingId);
    expect(briefing.status).toBe('completed');
    expect(briefing.mode).toBe('replay');
    expect(briefing.admissionId).toBeNull();
    expect(briefing.cost).toEqual({ amountMicrousd: '0', basis: 'replay' });
    expect(providerRequests).toBe(0);
  }, 120_000);

  it('keeps reviewed memory deterministic and labelled as historical experience', async () => {
    const parts = ['assistant', '', '', FEATURE_QUESTION];
    const admissionId = await admit({
      operationKind: 'assistant',
      mode: 'live',
      maxMicrousd: '50000',
      parts,
    });
    const runId = await createAssistantRun({
      admissionId,
      question: FEATURE_QUESTION,
    });
    await processAssistant();
    const run = await assistantRun(runId);
    expect(run.status).toBe('completed');
    expect(run.citations[0]?.evidenceId).toBe(MEMORY_EVIDENCE_ID);
    expect(providerRequests).toBe(1);
    const wire = JSON.stringify(providerBodies[0]);
    expect(wire).toContain('historical_experience');
    expect(wire).toContain('reviewDueAt');
    expect(wire).toContain('2027-06-01');
    const candidates = await superuser.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM nexus.memory_entries WHERE state = 'candidate'`,
    );
    expect(candidates.rows[0]?.count).toBe('0');
  }, 120_000);
});
