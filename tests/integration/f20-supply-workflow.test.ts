import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Client, PoolConfig } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type {
  GatewayRequest,
  GatewayResult,
} from '@nexus/contracts';
import { createFilePolicySource } from '@nexus/application/actions/policy-source';
import { ProposalService } from '@nexus/application/actions/proposals';
import { invalidateAffectedProposals } from '@nexus/application/actions/invalidation';
import { DecisionService } from '@nexus/application/actions/decisions';
import { ActionExecutor } from '@nexus/application/actions/executor';
import { createSupplyWorkflowDefinition } from '@nexus/application/scenarios/supply/steps';
import {
  WorkflowDefinitionRegistry,
  type WorkflowDefinition,
} from '@nexus/application/workflows/definitions';
import { ResumeService } from '@nexus/application/workflows/resume';
import { WorkflowRunner } from '@nexus/application/workflows/runner';
import { KnowledgeIngestService } from '@nexus/application/knowledge/ingest';
import {
  KnowledgePublishService,
} from '@nexus/application/knowledge/publish';
import { LexicalKnowledgeRetriever } from '@nexus/application/knowledge/lexical-retriever';
import { hashPassword } from '@nexus/application/identity/passwords';
import type { ModelGatewayPort } from '@nexus/application/ports/model-gateway';
import { SharedModelGateway } from '@nexus/ai/gateway';
import { RunModelCaps } from '@nexus/ai/budgets';
import { loadReplayManifest } from '@nexus/ai/replay';
import { loadGatewayLimits, loadModelConfig } from '@nexus/ai/router';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createActionProposalStore } from '@nexus/db/repositories/actions';
import { createApprovalStore } from '@nexus/db/repositories/approvals';
import { createExecutionStore } from '@nexus/db/repositories/executions';
import { createKnowledgeStore } from '@nexus/db/repositories/knowledge';
import { createIdentityUser } from '@nexus/db/repositories/identity';
import { createModelCallLedger } from '@nexus/db/repositories/model-calls';
import { createSupplyWorkflowStore } from '@nexus/db/repositories/supply-workflow';
import { createWorkflowControlStore } from '@nexus/db/repositories/workflow-control';
import { createWorkflowJournal } from '@nexus/db/repositories/workflows';
import { loadMigrations as loadEnterpriseMigrations, applyMigrations as applyEnterpriseMigrations } from '@nexus/enterprise-db/migrate';
import {
  INITIAL_ENTERPRISE_SANDBOX,
  seedEnterpriseSupply,
} from '@nexus/enterprise-db/seed';
import { EnterpriseReadHttpClient } from '@nexus/integrations/enterprise/client';
import { createEnterpriseCommandPort } from '@nexus/integrations/enterprise/commands';
import { createSupplyTriggerMap, SUPPLY_TRIGGER_EVENT } from '@nexus/application/scenarios/supply/steps';

const { Client: PgClient } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const simulatorEntry = path.join(root, 'apps/enterprise-sim/dist/main.js');
const apiEntry = path.join(root, 'apps/api/dist/main.js');
const allowedOrigin = 'http://127.0.0.1:3000';
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const SOURCE_PO_REFERENCE = 'PO-2026-1001';
const SOURCE_PO_ID = '50000000-0000-4000-8000-000000000001';
const SUPPLIER_NAME = 'Baltic Components OU';
const testPassword = 'f20-test-password-only';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:integration F20`);
  }
  return value;
}

function pgConfig(user: string, password: string): PoolConfig {
  return {
    host: requiredEnv('NEXUS_TEST_PG_HOST'),
    port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
    database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    user,
    password,
    application_name: 'f20-supply-workflow-test',
    connectionTimeoutMillis: 5000,
  };
}

let superuser: Client;
let migrator: Client;
let enterpriseMigrator: Client;
let apiPool: ReturnType<typeof createNexusPool>;
let workerPool: ReturnType<typeof createNexusPool>;
let apiDb: ReturnType<typeof createNexusDb>;
let workerDb: ReturnType<typeof createNexusDb>;
let policySource: ReturnType<typeof createFilePolicySource>;
let simulator: ChildProcess | null = null;
let simulatorBaseUrl = '';
let opsUserId = '';
let financeUserId = '';
let operatorUserId = '';

class ScriptedGateway implements ModelGatewayPort {
  mode: 'procure' | 'wait' = 'procure';

  async invoke(request: GatewayRequest): Promise<GatewayResult> {
    const prompt = JSON.stringify(request.messages);
    if (this.mode === 'wait') {
      return this.success({
        findings: [
          {
            kind: 'interpretation',
            text: 'The revised delivery is within the contractual tolerance.',
            evidenceIds: [],
          },
        ],
        options: [],
        recommendedOptionId: null,
        draftCommunications: [
          {
            recipientKind: 'customer',
            subject: 'Revised delivery date',
            body: 'We are notifying you of the revised delivery date.',
            evidenceIds: [],
          },
        ],
        missingFields: [],
        uncertainties: [],
        evidenceIds: [],
      });
    }
    const complete = /Complete plan alias: (option-\d+)/.exec(prompt)?.[1];
    const alias = complete ?? 'option-1';
    const aliasMatch = new RegExp(`${alias}\\|([^|;]+)\\|`).exec(prompt);
    const costMinor = aliasMatch ? aliasMatch[1]! : null;
    return this.success({
      findings: [
        {
          kind: 'interpretation',
          text: 'The alternative procurement plan covers the shortage.',
          evidenceIds: [],
        },
      ],
      options: [
        {
          optionId: alias,
          summary: 'Buy from the selected supplier.',
          costMinor,
          evidenceIds: [],
        },
      ],
      recommendedOptionId: alias,
      draftCommunications: [
        {
          recipientKind: 'customer',
          subject: 'Delivery update',
          body: 'We are updating your delivery schedule while we secure replacement stock.',
          evidenceIds: [],
        },
      ],
      missingFields: [],
      uncertainties: [],
      evidenceIds: [],
    });
  }

  private success(output: unknown): GatewayResult {
    return {
      ok: true,
      output: output as never,
      provider: 'replay',
      model: 'replay-v1',
      attemptIds: [randomUUID()],
      usage: null,
      cost: { amountMicrousd: '0', basis: 'replay' },
      promptVersion: 'v1',
      configRevision: 'models-default-2026-11-26',
      diagnostics: [],
    };
  }
}

async function startSimulator(): Promise<void> {
  if (!existsSync(simulatorEntry)) {
    throw new Error('Compiled enterprise simulator is missing; run pnpm build');
  }
  const child = spawn(process.execPath, [simulatorEntry], {
    cwd: root,
    env: {
      ...process.env,
      PORT: '0',
      ENTERPRISE_DB_HOST: requiredEnv('NEXUS_TEST_PG_HOST'),
      ENTERPRISE_DB_PORT: requiredEnv('NEXUS_TEST_PG_PORT'),
      ENTERPRISE_DB_NAME: requiredEnv('NEXUS_TEST_PG_DATABASE'),
      ENTERPRISE_APP_DB_USER: requiredEnv('NEXUS_TEST_ENTERPRISE_APP_USER'),
      ENTERPRISE_APP_DB_PASSWORD: requiredEnv('NEXUS_TEST_ENTERPRISE_APP_PASSWORD'),
      ENTERPRISE_SIM_READ_TOKEN: requiredEnv('NEXUS_TEST_ENTERPRISE_READ_TOKEN'),
      ENTERPRISE_SIM_COMMAND_TOKEN: requiredEnv('NEXUS_TEST_ENTERPRISE_COMMAND_TOKEN'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  simulator = child;
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on('data', (chunk: string) => {
    stderr += chunk;
  });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const match = /ENTERPRISE_SIM_READY port=(\d+)/.exec(stdout);
    if (match) {
      simulatorBaseUrl = `http://127.0.0.1:${match[1]}`;
      return;
    }
    if (child.exitCode !== null) {
      throw new Error(`Simulator exited. stderr: ${stderr}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  child.kill('SIGKILL');
  throw new Error(`Simulator did not start. stderr: ${stderr}`);
}

interface SpawnedApi {
  readonly child: ChildProcess;
  readonly baseUrl: string;
  stop(): Promise<void>;
}

interface Session {
  readonly cookie: string;
  readonly csrfToken: string;
}

function apiEnv(): Record<string, string> {
  return {
    NEXUS_DB_HOST: requiredEnv('NEXUS_TEST_PG_HOST'),
    NEXUS_DB_PORT: requiredEnv('NEXUS_TEST_PG_PORT'),
    NEXUS_DB_NAME: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    NEXUS_API_DB_USER: requiredEnv('NEXUS_TEST_NEXUS_API_USER'),
    NEXUS_API_DB_PASSWORD: requiredEnv('NEXUS_TEST_NEXUS_API_PASSWORD'),
    VALKEY_HOST: requiredEnv('NEXUS_TEST_VALKEY_HOST'),
    VALKEY_PORT: requiredEnv('NEXUS_TEST_VALKEY_PORT'),
    VALKEY_PASSWORD: requiredEnv('NEXUS_TEST_VALKEY_PASSWORD'),
    NEXUS_ALLOWED_ORIGINS: allowedOrigin,
    NEXUS_COOKIE_SECURE: 'false',
    NEXUS_RABBIT_PASSWORD: '',
    RABBITMQ_DEFAULT_PASS: '',
  };
}

async function startApi(): Promise<SpawnedApi> {
  if (!existsSync(apiEntry)) {
    throw new Error('Compiled API is missing; run pnpm build');
  }
  const child = spawn(process.execPath, [apiEntry], {
    cwd: root,
    env: { ...process.env, PORT: '0', ...apiEnv() },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on('data', (chunk: string) => {
    stderr += chunk;
  });
  const deadline = Date.now() + 20_000;
  let baseUrl = '';
  while (Date.now() < deadline) {
    const match = /NEXUS_API_READY port=(\d+)/.exec(stdout);
    if (match) {
      baseUrl = `http://127.0.0.1:${match[1]}`;
      break;
    }
    if (child.exitCode !== null) {
      throw new Error(`API exited early. stderr: ${stderr}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (baseUrl === '') {
    child.kill('SIGKILL');
    throw new Error(`API did not become ready. stderr: ${stderr}`);
  }
  return {
    child,
    baseUrl,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
      }
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
          }
          resolve();
        }, 5000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}

async function login(baseUrl: string, username: string): Promise<Session> {
  const csrfResponse = await fetch(`${baseUrl}/api/v1/auth/csrf`);
  const challenge = (await csrfResponse.json()) as { csrfToken: string };
  const response = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: {
      Origin: allowedOrigin,
      'X-CSRF-Token': challenge.csrfToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ username, password: testPassword }),
  });
  expect(response.status).toBe(200);
  const cookie = response.headers.getSetCookie?.()[0]?.split(';')[0] ?? '';
  const body = (await response.json()) as { csrfToken: string };
  return { cookie, csrfToken: body.csrfToken };
}

async function submitHumanInput(
  api: SpawnedApi,
  session: Session,
  caseId: string,
  fields: Array<{ field: string; value: string }>,
): Promise<Response> {
  return fetch(`${api.baseUrl}/api/v1/cases/${caseId}/input`, {
    method: 'POST',
    headers: {
      Origin: allowedOrigin,
      'X-CSRF-Token': session.csrfToken,
      'Content-Type': 'application/json',
      Cookie: session.cookie,
    },
    body: JSON.stringify({
      fields,
      reason: 'F20 integration test human input',
    }),
  });
}

interface SeededCase {
  readonly caseId: string;
  readonly documentId: string;
  readonly documentVersionId: string;
  readonly revisionId: string;
}

async function seedCase(input: {
  readonly purchaseOrderReference: string;
  readonly supplierName: string;
  readonly deliveryDate: string;
  readonly quantity: number;
  readonly kind?: string;
  readonly delayToleratedUntil?: string;
}): Promise<SeededCase> {
  const caseId = randomUUID();
  const documentId = randomUUID();
  const versionId = randomUUID();
  const revisionId = randomUUID();
  const blobId = randomUUID();
  await superuser.query(
    `INSERT INTO nexus.blobs (
       id, sandbox_id, sha256, size_bytes, media_type, storage_key, state, created_at
     ) VALUES ($1, $2, $3, 1, 'text/plain', $4, 'available', clock_timestamp())`,
    [blobId, SANDBOX_ID, randomUUID().replaceAll('-', '').padEnd(64, '0'), randomUUID()],
  );
  await superuser.query(
    `INSERT INTO nexus.cases (
       id, sandbox_id, title, summary, status, version, terminal_reason,
       created_at, updated_at
     ) VALUES ($1, $2, 'F20 supply case', NULL, 'new', 1, NULL,
               clock_timestamp(), clock_timestamp())`,
    [caseId, SANDBOX_ID],
  );
  await superuser.query(
    `INSERT INTO nexus.documents (id, sandbox_id, case_id, status, version, created_at, updated_at)
     VALUES ($1, $2, $3, 'ready', 1, clock_timestamp(), clock_timestamp())`,
    [documentId, SANDBOX_ID, caseId],
  );
  await superuser.query(
    `INSERT INTO nexus.document_versions (
       id, sandbox_id, document_id, version_no, blob_id, filename, media_type,
       size_bytes, sha256, status, page_count, parser_version, created_at
     ) VALUES ($1, $2, $3, 1, $4, 'supply-notice.txt', 'text/plain', 1, $5,
               'ready', 1, 'f16-v1', clock_timestamp())`,
    [versionId, SANDBOX_ID, documentId, blobId, 'a'.repeat(64)],
  );
  await superuser.query(
    `INSERT INTO nexus.document_extraction_revisions (
       id, sandbox_id, document_id, document_version_id, revision_number, kind,
       revision_status, authored_by_kind, authored_by_id, supersedes_revision_id,
       review_required, review_reason, request_reason, created_at
     ) VALUES ($1, $2, $3, $4, 1, $5, 'extracted', 'model', 'replay-v1', NULL,
               false, NULL, NULL, clock_timestamp())`,
    [revisionId, SANDBOX_ID, documentId, versionId, input.kind ?? 'supply_exception'],
  );
  const fields: Array<[string, string]> = [
    ['supplier_name', input.supplierName],
    ['purchase_order_number', input.purchaseOrderReference],
    ['delivery_date', input.deliveryDate],
    ['total_quantity', String(input.quantity)],
  ];
  for (const [field, value] of fields) {
    await superuser.query(
      `INSERT INTO nexus.document_extraction_fields (
         id, sandbox_id, revision_id, field, value, status, source_page,
         source_start, source_end, alternatives, evidence_id, created_at
       ) VALUES ($1, $2, $3, $4, $5, 'extracted', 1, 0, $6, NULL, NULL,
                 clock_timestamp())`,
      [randomUUID(), SANDBOX_ID, revisionId, field, value, value.length],
    );
  }
  if (input.delayToleratedUntil) {
    await superuser.query(
      `INSERT INTO nexus.evidence (
         id, sandbox_id, case_id, kind, source_status, source_system, source_type,
         source_id, source_version, source_sandbox_id, content_hash, locator,
         captured_facts, missing_reason, captured_at
       ) VALUES ($1, $2, $3, 'human_input', 'available', NULL, NULL, NULL, NULL,
                 NULL, $4, NULL, $5::jsonb, NULL, clock_timestamp())`,
      [
        randomUUID(),
        SANDBOX_ID,
        caseId,
        'b'.repeat(64),
        JSON.stringify({
          fields: { delay_tolerated_until: input.delayToleratedUntil },
          reason: 'Scenario contract tolerance',
        }),
      ],
    );
  }
  return { caseId, documentId, documentVersionId: versionId, revisionId };
}

async function enqueueCaseCreated(seeded: SeededCase): Promise<string> {
  const eventId = randomUUID();
  await superuser.query(
    `INSERT INTO nexus.event_inbox (
       id, sandbox_id, consumer_name, event_id, event_type, producer,
       correlation_id, causation_id, occurred_at, envelope, dispatch_state,
       attempt_count, next_attempt_at, received_at, updated_at
     ) VALUES ($1, $2, 'nexus.worker.events.v1', $3, $4, 'api', 'f20-test', NULL,
               clock_timestamp(), $5::jsonb, 'pending', 0, clock_timestamp(),
               clock_timestamp(), clock_timestamp())`,
    [
      randomUUID(),
      SANDBOX_ID,
      eventId,
      SUPPLY_TRIGGER_EVENT,
      JSON.stringify({
        eventId,
        eventType: SUPPLY_TRIGGER_EVENT,
        schemaVersion: 1,
        occurredAt: new Date().toISOString(),
        sandboxId: SANDBOX_ID,
        correlationId: 'f20-test',
        causationId: null,
        producer: 'api',
        payload: { caseId: seeded.caseId, title: 'F20 supply case' },
      }),
    ],
  );
  return eventId;
}

function createReplayGateway(): ModelGatewayPort {
  return new SharedModelGateway({
    config: loadModelConfig(path.join(root, 'config/models.default.json')),
    limits: loadGatewayLimits(path.join(root, 'config/limits.json')),
    ledger: createModelCallLedger(workerDb),
    replay: loadReplayManifest(
      path.join(root, 'fixtures/replay/v1/manifest.json'),
    ).adapter,
    provider: null,
    caps: new RunModelCaps({
      maxPhysicalAttempts: 2,
      maxToolRounds: 2,
      maxToolCalls: 12,
    }),
  });
}

function dependencies(gateway: ModelGatewayPort) {
  const executionStore = createExecutionStore(workerDb);
  return {
    definition: createSupplyWorkflowDefinition({
      store: createSupplyWorkflowStore(workerDb),
      enterprise: new EnterpriseReadHttpClient({
        baseUrl: simulatorBaseUrl,
        token: requiredEnv('NEXUS_TEST_ENTERPRISE_READ_TOKEN'),
        timeoutMs: 5_000,
      }),
      retriever: new LexicalKnowledgeRetriever(createKnowledgeStore(workerDb)),
      gateway,
      reviewer: {
        async review() {
          return {
            status: 'supported' as const,
            verdict: 'supported' as const,
            findings: [],
            evidenceIds: [],
            blockedReason: null,
            reviewer: null,
          };
        },
      },
      policySource,
      proposals: new ProposalService(
        createActionProposalStore(workerDb),
        policySource,
        {
          successfulAdditionalProcurementMinor: (input) =>
            executionStore.priorSuccessfulAdditionalProcurementMinor(input),
        },
      ),
      executor: new ActionExecutor(
        executionStore,
        createEnterpriseCommandPort({
          ...process.env,
          ENTERPRISE_SIM_BASE_URL: simulatorBaseUrl,
          ENTERPRISE_SIM_COMMAND_TOKEN: requiredEnv(
            'NEXUS_TEST_ENTERPRISE_COMMAND_TOKEN',
          ),
        }),
        policySource,
      ),
      extraction: null,
    }),
  };
}

async function runUntil(
  runner: WorkflowRunner,
  predicate: () => Promise<boolean>,
  label: string,
): Promise<void> {
  await runner.schedulePendingInbox();
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    await runner.runOnce();
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const debug = await superuser.query(
    `SELECT r.status, r.wait_reason, r.last_error,
            (SELECT json_agg(json_build_object('step', s.step_key, 'status', s.status))
             FROM nexus.workflow_steps s WHERE s.run_id = r.id) AS steps,
            (SELECT json_agg(x)
             FROM (
               SELECT json_build_object('event', t.event, 'data', t.data) AS x
               FROM nexus.trace_events t
               WHERE t.run_id = r.id
               ORDER BY t.sequence DESC
               LIMIT 5
             ) t) AS traces
     FROM nexus.workflow_runs r ORDER BY r.created_at DESC LIMIT 1`,
  );
  throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(debug.rows)}`);
}

async function runStatus(caseId: string): Promise<string> {
  const rows = await superuser.query<{ status: string }>(
    `SELECT status FROM nexus.workflow_runs
     WHERE sandbox_id = $1 AND case_id = $2
     ORDER BY created_at DESC LIMIT 1`,
    [SANDBOX_ID, caseId],
  );
  return rows.rows[0]?.status ?? 'missing';
}

async function runIdForCase(caseId: string): Promise<string> {
  const rows = await superuser.query<{ id: string }>(
    `SELECT id FROM nexus.workflow_runs
     WHERE sandbox_id = $1 AND case_id = $2
     ORDER BY created_at DESC LIMIT 1`,
    [SANDBOX_ID, caseId],
  );
  const id = rows.rows[0]?.id;
  if (!id) {
    throw new Error('Expected a workflow run for the F20 case');
  }
  return id;
}

function makeRunner(definition: WorkflowDefinition): WorkflowRunner {
  return new WorkflowRunner({
    journal: createWorkflowJournal(workerDb),
    registry: new WorkflowDefinitionRegistry([definition]),
    triggerMap: createSupplyTriggerMap(),
    ownerId: `f20-runner-${randomUUID()}`,
    leaseMs: 30_000,
    heartbeatMs: 5_000,
    maxParallel: 1,
  });
}

async function resumeHumanInput(caseId: string): Promise<void> {
  const runId = await runIdForCase(caseId);
  const resume = new ResumeService(createWorkflowControlStore(apiDb));
  await resume.resume({
    sandboxId: SANDBOX_ID,
    runId,
    request: { cause: 'human_input' },
    actor: {
      kind: 'human',
      id: operatorUserId,
      roles: ['operator', 'viewer'],
    },
    requestId: randomUUID(),
    correlationId: randomUUID(),
  });
}

async function beginSupplyRun(
  options: {
    readonly purchaseOrderReference?: string;
    readonly supplierName?: string;
    readonly deliveryDate?: string;
    readonly quantity?: number;
    readonly delayToleratedUntil?: string;
    readonly gatewayMode?: 'procure' | 'wait';
  } = {},
): Promise<{
  readonly seeded: SeededCase;
  readonly gateway: ScriptedGateway;
  readonly runner: WorkflowRunner;
}> {
  const seeded = await seedCase({
    purchaseOrderReference:
      options.purchaseOrderReference ?? SOURCE_PO_REFERENCE,
    supplierName: options.supplierName ?? SUPPLIER_NAME,
    deliveryDate: options.deliveryDate ?? '2026-11-06T17:00:00.000Z',
    quantity: options.quantity ?? 20,
    ...(options.delayToleratedUntil === undefined
      ? {}
      : { delayToleratedUntil: options.delayToleratedUntil }),
  });
  await publishPolicy();
  const gateway = new ScriptedGateway();
  gateway.mode = options.gatewayMode ?? 'procure';
  const { definition } = dependencies(gateway);
  return { seeded, gateway, runner: makeRunner(definition) };
}

async function proposalCountForCase(caseId: string): Promise<number> {
  const rows = await superuser.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM nexus.action_proposals
     WHERE sandbox_id = $1 AND case_id = $2`,
    [SANDBOX_ID, caseId],
  );
  return rows.rows[0]?.count ?? 0;
}

interface ProposalRow {
  readonly id: string;
  readonly current_revision_id: string;
  readonly plan_hash: string;
  readonly revision_number: number;
  readonly items: Array<{
    itemId: string;
    target: { system: 'nexus' | 'enterprise'; type: string; id: string; version: number };
    evidenceIds: string[];
    payload: { kind: string; [key: string]: unknown };
  }>;
}

async function latestProposal(caseId: string): Promise<ProposalRow> {
  const rows = await superuser.query<ProposalRow>(
    `SELECT proposal.id, proposal.current_revision_id, revision.plan_hash,
            revision.revision_number, revision.items
     FROM nexus.action_proposals AS proposal
     JOIN nexus.action_revisions AS revision
       ON revision.sandbox_id = proposal.sandbox_id
      AND revision.id = proposal.current_revision_id
     WHERE proposal.sandbox_id = $1 AND proposal.case_id = $2
     ORDER BY proposal.created_at DESC, proposal.id DESC
     LIMIT 1`,
    [SANDBOX_ID, caseId],
  );
  const row = rows.rows[0];
  if (!row) {
    throw new Error('Expected a proposal for the F20 case');
  }
  return row;
}

async function approveAs(
  proposal: ProposalRow,
  userId: string,
  role: 'approver_ops' | 'approver_finance',
): Promise<void> {
  const decisions = new DecisionService(
    createApprovalStore(apiDb),
    undefined,
    policySource,
  );
  await decisions.decide(
    proposal.id,
    'approve',
    {
      actionRevisionId: proposal.current_revision_id,
      planHash: proposal.plan_hash,
      reason: 'F20 workflow test approval',
    },
    randomUUID(),
    {
      actor: { kind: 'human', id: userId, roles: [role] },
      requestId: randomUUID(),
      correlationId: randomUUID(),
    },
  );
}

async function approveWholePlan(proposal: ProposalRow): Promise<void> {
  await approveAs(proposal, opsUserId, 'approver_ops');
  const state = await superuser.query<{ status: string }>(
    `SELECT status FROM nexus.action_proposals WHERE id = $1`,
    [proposal.id],
  );
  if (state.rows[0]?.status !== 'approved') {
    await approveAs(proposal, financeUserId, 'approver_finance');
  }
}

async function publishPolicy(): Promise<void> {
  const ingest = new KnowledgeIngestService(
    createKnowledgeStore(apiDb),
    policySource,
  );
  const ingested = await ingest.ingest({
    sandboxId: SANDBOX_ID,
    kind: 'policy',
    policyId: 'northstar',
    sourcePath: 'fixtures/knowledge/northstar-v1.md',
    effectiveFrom: null,
    actorId: 'f20-test',
    requestId: randomUUID(),
    correlationId: randomUUID(),
  });
  const publish = new KnowledgePublishService(
    createKnowledgeStore(apiDb),
    policySource,
  );
  await publish.publish({
    sandboxId: SANDBOX_ID,
    documentId: ingested.document.id,
    actorId: 'f20-test',
    requestId: randomUUID(),
    correlationId: randomUUID(),
  });
  const probe = await new LexicalKnowledgeRetriever(
    createKnowledgeStore(workerDb),
  ).search({ sandboxId: SANDBOX_ID, query: 'approval', limit: 6, kind: 'policy' });
  if (probe.noEvidence) {
    throw new Error('Policy probe returned no evidence after publication');
  }
}

async function createdPurchaseOrderCount(): Promise<number> {
  const rows = await superuser.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM enterprise.purchase_orders
     WHERE sandbox_id = $1 AND source_purchase_order_id = $2`,
    [INITIAL_ENTERPRISE_SANDBOX.id, SOURCE_PO_ID],
  );
  return rows.rows[0]?.count ?? 0;
}

async function outboundCommunicationCount(): Promise<number> {
  const rows = await superuser.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM enterprise.communications
     WHERE sandbox_id = $1 AND recipient_customer_id IS NOT NULL`,
    [INITIAL_ENTERPRISE_SANDBOX.id],
  );
  return rows.rows[0]?.count ?? 0;
}

async function resetEnterpriseEffects(): Promise<void> {
  const agreements = (
    JSON.parse(
      readFileSync(path.join(root, 'fixtures/company/agreements.json'), 'utf8'),
    ) as { items: Array<{ id: string; version: number }> }
  ).items;
  const purchaseOrders = (
    JSON.parse(
      readFileSync(
        path.join(root, 'fixtures/company/purchase-orders.json'),
        'utf8',
      ),
    ) as { items: Array<{ id: string; version: number }> }
  ).items;
  await superuser.query(`DELETE FROM enterprise.communication_parts`);
  await superuser.query(`DELETE FROM enterprise.communications`);
  await superuser.query(
    `DELETE FROM enterprise.purchase_order_lines
     WHERE purchase_order_id IN (
       SELECT id FROM enterprise.purchase_orders
       WHERE source_purchase_order_id IS NOT NULL
     )`,
  );
  await superuser.query(
    `DELETE FROM enterprise.purchase_orders
     WHERE source_purchase_order_id IS NOT NULL`,
  );
  await superuser.query(
    `UPDATE enterprise.purchase_orders AS target
     SET version = source.version
     FROM (
       SELECT unnest($1::uuid[]) AS id, unnest($2::int[]) AS version
     ) AS source
     WHERE target.sandbox_id = $3 AND target.id = source.id`,
    [
      purchaseOrders.map((entry) => entry.id),
      purchaseOrders.map((entry) => entry.version),
      INITIAL_ENTERPRISE_SANDBOX.id,
    ],
  );
  await superuser.query(
    `UPDATE enterprise.agreements AS target
     SET version = source.version
     FROM (
       SELECT unnest($1::uuid[]) AS id, unnest($2::int[]) AS version
     ) AS source
     WHERE target.sandbox_id = $3 AND target.id = source.id`,
    [
      agreements.map((entry) => entry.id),
      agreements.map((entry) => entry.version),
      INITIAL_ENTERPRISE_SANDBOX.id,
    ],
  );
}

beforeAll(async () => {
  superuser = new PgClient(
    pgConfig(
      requiredEnv('NEXUS_TEST_SUPERUSER_USER'),
      requiredEnv('NEXUS_TEST_SUPERUSER_PASSWORD'),
    ),
  );
  migrator = new PgClient(
    pgConfig(
      requiredEnv('NEXUS_TEST_NEXUS_MIGRATOR_USER'),
      requiredEnv('NEXUS_TEST_NEXUS_MIGRATOR_PASSWORD'),
    ),
  );
  enterpriseMigrator = new PgClient(
    pgConfig(
      requiredEnv('NEXUS_TEST_ENTERPRISE_MIGRATOR_USER'),
      requiredEnv('NEXUS_TEST_ENTERPRISE_MIGRATOR_PASSWORD'),
    ),
  );
  await superuser.connect();
  await migrator.connect();
  await enterpriseMigrator.connect();
  await applyMigrations(migrator, {
    schema: 'nexus',
    migrations: loadMigrations(path.join(root, 'packages/db/migrations')),
  });
  await applyEnterpriseMigrations(enterpriseMigrator, {
    schema: 'enterprise',
    migrations: loadEnterpriseMigrations(
      path.join(root, 'packages/enterprise-db/migrations'),
    ),
  });
  await seedEnterpriseSupply(enterpriseMigrator, {
    fixturesDirectory: path.join(root, 'fixtures/company'),
  });
  await startSimulator();
  await superuser.query(
    `INSERT INTO nexus.sandboxes
       (id, name, status, business_effective_at, version, created_at, updated_at)
     VALUES ($1, 'F20 sandbox', 'active', '2026-11-02T09:00:00Z', 1,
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
  apiPool = createNexusPool('api', {
    NEXUS_DB_HOST: requiredEnv('NEXUS_TEST_PG_HOST'),
    NEXUS_DB_PORT: requiredEnv('NEXUS_TEST_PG_PORT'),
    NEXUS_DB_NAME: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    NEXUS_API_DB_USER: requiredEnv('NEXUS_TEST_NEXUS_API_USER'),
    NEXUS_API_DB_PASSWORD: requiredEnv('NEXUS_TEST_NEXUS_API_PASSWORD'),
  });
  workerPool = createNexusPool('worker', {
    NEXUS_DB_HOST: requiredEnv('NEXUS_TEST_PG_HOST'),
    NEXUS_DB_PORT: requiredEnv('NEXUS_TEST_PG_PORT'),
    NEXUS_DB_NAME: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    NEXUS_WORKER_DB_USER: requiredEnv('NEXUS_TEST_NEXUS_WORKER_USER'),
    NEXUS_WORKER_DB_PASSWORD: requiredEnv('NEXUS_TEST_NEXUS_WORKER_PASSWORD'),
  });
  apiDb = createNexusDb(apiPool);
  workerDb = createNexusDb(workerPool);
  policySource = createFilePolicySource({ cache: false });
  const identityDb = createNexusDb(apiPool);
  await createIdentityUser(identityDb, {
    username: 'f20.ops',
    displayName: 'F20 Ops Approver',
    roles: ['approver_ops', 'viewer'],
    password: await hashPassword(testPassword),
  });
  await createIdentityUser(identityDb, {
    username: 'f20.finance',
    displayName: 'F20 Finance Approver',
    roles: ['approver_finance', 'viewer'],
    password: await hashPassword(testPassword),
  });
  await createIdentityUser(identityDb, {
    username: 'f20.operator',
    displayName: 'F20 Operator',
    roles: ['operator', 'viewer'],
    password: await hashPassword(testPassword),
  });
  const opsRow = await superuser.query<{ id: string }>(
    `SELECT id FROM nexus.users WHERE username = $1`,
    ['f20.ops'],
  );
  opsUserId = opsRow.rows[0]?.id ?? '';
  const financeRow = await superuser.query<{ id: string }>(
    `SELECT id FROM nexus.users WHERE username = $1`,
    ['f20.finance'],
  );
  financeUserId = financeRow.rows[0]?.id ?? '';
  if (opsUserId === '' || financeUserId === '') {
    throw new Error('F20 approvers were not seeded');
  }
  const operatorRow = await superuser.query<{ id: string }>(
    `SELECT id FROM nexus.users WHERE username = $1`,
    ['f20.operator'],
  );
  operatorUserId = operatorRow.rows[0]?.id ?? '';
  if (operatorUserId === '') {
    throw new Error('F20 operator was not seeded');
  }
}, 180_000);

afterAll(async () => {
  if (simulator && simulator.exitCode === null && simulator.signalCode === null) {
    simulator.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 500));
    if (simulator.exitCode === null && simulator.signalCode === null) {
      simulator.kill('SIGKILL');
    }
  }
  await apiPool?.end();
  await workerPool?.end();
  await enterpriseMigrator?.end();
  await migrator?.end();
  await superuser?.end();
});

beforeEach(async () => {
  await superuser.query(
    `TRUNCATE TABLE
       nexus.workflow_runs, nexus.action_proposals, nexus.event_inbox,
       nexus.evidence, nexus.audit_events, nexus.cases,
       nexus.knowledge_chunks, nexus.knowledge_versions,
       nexus.knowledge_documents, nexus.knowledge_retrieval_state,
       nexus.budget_accounts
     CASCADE`,
  );
  await resetEnterpriseEffects();
});

describe('F20 supply workflow end to end', () => {
  it('runs a supply exception to an approved alternative purchase order and customer message', async () => {
    const seeded = await seedCase({
      purchaseOrderReference: SOURCE_PO_REFERENCE,
      supplierName: SUPPLIER_NAME,
      deliveryDate: '2026-11-06T17:00:00.000Z',
      quantity: 20,
    });
    await publishPolicy();
    const baselinePurchaseOrders = await createdPurchaseOrderCount();
    const baselineMessages = await outboundCommunicationCount();
    const gateway = createReplayGateway();
    const { definition } = dependencies(gateway);
    const runner = new WorkflowRunner({
      journal: createWorkflowJournal(workerDb),
      registry: new WorkflowDefinitionRegistry([definition]),
      triggerMap: createSupplyTriggerMap(),
      ownerId: `f20-runner-${randomUUID()}`,
      leaseMs: 30_000,
      heartbeatMs: 5_000,
      maxParallel: 1,
    });
    await enqueueCaseCreated(seeded);
    await runUntil(
      runner,
      async () => (await runStatus(seeded.caseId)) === 'waiting_approval',
      'workflow approval wait',
    );
    const proposal = await latestProposal(seeded.caseId);
    const purchaseOrdersInPlan = proposal.items.filter(
      (item) => item.payload.kind === 'enterprise.create_purchase_order',
    ).length;
    const messagesInPlan = proposal.items.filter(
      (item) => item.payload.kind === 'enterprise.send_message',
    ).length;
    expect(purchaseOrdersInPlan).toBeGreaterThan(0);
    expect(messagesInPlan).toBe(1);
    await approveWholePlan(proposal);
    await runUntil(
      runner,
      async () => (await runStatus(seeded.caseId)) === 'completed',
      'workflow completion',
    );
    expect(await createdPurchaseOrderCount()).toBe(
      baselinePurchaseOrders + purchaseOrdersInPlan,
    );
    expect(await outboundCommunicationCount()).toBe(
      baselineMessages + messagesInPlan,
    );
    const caseRow = await superuser.query<{ status: string }>(
      `SELECT status FROM nexus.cases WHERE id = $1`,
      [seeded.caseId],
    );
    expect(caseRow.rows[0]?.status).toBe('resolved');
    const executionRows = await superuser.query<{ state: string }>(
      `SELECT state FROM nexus.action_executions
       WHERE sandbox_id = $1 AND action_revision_id = $2`,
      [SANDBOX_ID, proposal.current_revision_id],
    );
    expect(executionRows.rows).toHaveLength(proposal.items.length);
    expect(executionRows.rows.every((row) => row.state === 'succeeded')).toBe(
      true,
    );
    const evidenceKinds = await superuser.query<{ kind: string }>(
      `SELECT DISTINCT kind FROM nexus.evidence
       WHERE sandbox_id = $1 AND case_id = $2`,
      [SANDBOX_ID, seeded.caseId],
    );
    const kinds = new Set(evidenceKinds.rows.map((row) => row.kind));
    expect(kinds).toContain('enterprise_snapshot');
    expect(kinds).toContain('calculation');
    expect(kinds).toContain('ai_recommendation');
    const runId = await runIdForCase(seeded.caseId);
    const stepEvidence = await superuser.query<{ count: number }>(
      `SELECT count(*)::int AS count
       FROM nexus.workflow_attempt_evidence AS link
       JOIN nexus.workflow_step_attempts AS attempt
         ON attempt.sandbox_id = link.sandbox_id
        AND attempt.id = link.attempt_id
       WHERE attempt.sandbox_id = $1 AND attempt.run_id = $2`,
      [SANDBOX_ID, runId],
    );
    expect(stepEvidence.rows[0]?.count ?? 0).toBeGreaterThan(0);
    const auditActions = await superuser.query<{ action: string }>(
      `SELECT DISTINCT action FROM nexus.audit_events
       WHERE sandbox_id = $1 AND run_id = $2`,
      [SANDBOX_ID, runId],
    );
    const audit = new Set(auditActions.rows.map((row) => row.action));
    expect(audit).toContain('supply.workflow_summarized');
    expect(audit).toContain('workflow.resumed');
    await runner.stop();
  }, 120_000);

  it('records a feasible wait outcome as an approved notification without a purchase order', async () => {
    const seeded = await seedCase({
      purchaseOrderReference: 'PO-2026-1003',
      supplierName: 'Iberia Devices SL',
      deliveryDate: '2026-11-08T17:00:00.000Z',
      quantity: 1_000_000,
      delayToleratedUntil: '2026-11-12T17:00:00.000Z',
    });
    await publishPolicy();
    const baselinePurchaseOrders = await createdPurchaseOrderCount();
    const baselineMessages = await outboundCommunicationCount();
    const gateway = new ScriptedGateway();
    gateway.mode = 'wait';
    const { definition } = dependencies(gateway);
    const runner = new WorkflowRunner({
      journal: createWorkflowJournal(workerDb),
      registry: new WorkflowDefinitionRegistry([definition]),
      triggerMap: createSupplyTriggerMap(),
      ownerId: `f20-runner-${randomUUID()}`,
      leaseMs: 30_000,
      heartbeatMs: 5_000,
      maxParallel: 1,
    });
    await enqueueCaseCreated(seeded);
    await runUntil(
      runner,
      async () => (await runStatus(seeded.caseId)) === 'waiting_approval',
      'wait workflow approval wait',
    );
    const proposal = await latestProposal(seeded.caseId);
    expect(
      proposal.items.filter(
        (item) => item.payload.kind === 'enterprise.create_purchase_order',
      ),
    ).toHaveLength(0);
    expect(
      proposal.items.filter(
        (item) => item.payload.kind === 'enterprise.send_message',
      ),
    ).toHaveLength(1);
    await approveWholePlan(proposal);
    await runUntil(
      runner,
      async () => (await runStatus(seeded.caseId)) === 'completed',
      'wait workflow completion',
    );
    expect(await createdPurchaseOrderCount()).toBe(baselinePurchaseOrders);
    expect(await outboundCommunicationCount()).toBe(baselineMessages + 1);
    await runner.stop();
  }, 120_000);

  it('escalates a no-feasible supply exception without a business write', async () => {
    const seeded = await seedCase({
      purchaseOrderReference: 'PO-2026-1011',
      supplierName: 'Alpine Office Systems AG',
      deliveryDate: '2026-11-13T17:00:00.000Z',
      quantity: 60,
    });
    await publishPolicy();
    const baselinePurchaseOrders = await createdPurchaseOrderCount();
    const baselineMessages = await outboundCommunicationCount();
    const gateway = new ScriptedGateway();
    const { definition } = dependencies(gateway);
    const runner = makeRunner(definition);
    await enqueueCaseCreated(seeded);
    await runUntil(
      runner,
      async () => (await runStatus(seeded.caseId)) === 'failed',
      'no-feasible stop',
    );
    expect(await proposalCountForCase(seeded.caseId)).toBe(0);
    expect(await createdPurchaseOrderCount()).toBe(baselinePurchaseOrders);
    expect(await outboundCommunicationCount()).toBe(baselineMessages);
    const caseRow = await superuser.query<{ status: string }>(
      `SELECT status FROM nexus.cases WHERE id = $1`,
      [seeded.caseId],
    );
    expect(caseRow.rows[0]?.status).toBe('escalated');
    await runner.stop();
  }, 120_000);

  it('waits for human input on an ambiguous purchase order and resumes through the HTTP API', async () => {
    const { seeded, runner } = await beginSupplyRun({
      purchaseOrderReference: 'PO-2026-9999',
    });
    await enqueueCaseCreated(seeded);
    await runUntil(
      runner,
      async () => (await runStatus(seeded.caseId)) === 'waiting_input',
      'ambiguous identity input wait',
    );
    const api = await startApi();
    try {
      const session = await login(api.baseUrl, 'f20.operator');
      const response = await submitHumanInput(api, session, seeded.caseId, [
        { field: 'purchase_order_number', value: SOURCE_PO_REFERENCE },
      ]);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { status: string; fields: string[] };
      expect(body.status).toBe('queued');
      expect(body.fields).toEqual(['purchase_order_number']);
    } finally {
      await api.stop();
    }
    await runUntil(
      runner,
      async () => (await runStatus(seeded.caseId)) === 'waiting_approval',
      'resumed approval wait',
    );
    const proposal = await latestProposal(seeded.caseId);
    await approveWholePlan(proposal);
    await runUntil(
      runner,
      async () => (await runStatus(seeded.caseId)) === 'completed',
      'resumed supply completion',
    );
    expect(
      await superuser.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM nexus.evidence
         WHERE sandbox_id = $1 AND case_id = $2 AND kind = 'human_input'`,
        [SANDBOX_ID, seeded.caseId],
      ).then((rows) => rows.rows[0]?.count ?? 0),
    ).toBe(1);
    await runner.stop();
  }, 120_000);

  it('schedules a duplicate source identity into a single workflow run', async () => {
    const { seeded, runner } = await beginSupplyRun();
    await enqueueCaseCreated(seeded);
    await runner.schedulePendingInbox();
    await runner.schedulePendingInbox();
    await runUntil(
      runner,
      async () => (await runStatus(seeded.caseId)) === 'waiting_approval',
      'duplicate source approval wait',
    );
    const runs = await superuser.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM nexus.workflow_runs
       WHERE sandbox_id = $1 AND case_id = $2`,
      [SANDBOX_ID, seeded.caseId],
    );
    expect(runs.rows[0]?.count).toBe(1);
    expect(await proposalCountForCase(seeded.caseId)).toBe(1);
    await runner.stop();
  }, 120_000);

  it('stops on approval rejection without executing any business effect', async () => {
    const { seeded, runner } = await beginSupplyRun();
    const baselinePurchaseOrders = await createdPurchaseOrderCount();
    const baselineMessages = await outboundCommunicationCount();
    await enqueueCaseCreated(seeded);
    await runUntil(
      runner,
      async () => (await runStatus(seeded.caseId)) === 'waiting_approval',
      'rejection approval wait',
    );
    const proposal = await latestProposal(seeded.caseId);
    const decisions = new DecisionService(
      createApprovalStore(apiDb),
      undefined,
      policySource,
    );
    await decisions.decide(
      proposal.id,
      'reject',
      {
        actionRevisionId: proposal.current_revision_id,
        planHash: proposal.plan_hash,
        reason: 'F20 rejection test',
      },
      randomUUID(),
      {
        actor: { kind: 'human', id: opsUserId, roles: ['approver_ops'] },
        requestId: randomUUID(),
        correlationId: randomUUID(),
      },
    );
    const rejected = await superuser.query<{ status: string }>(
      `SELECT status FROM nexus.action_proposals WHERE id = $1`,
      [proposal.id],
    );
    expect(rejected.rows[0]?.status).toBe('rejected');
    expect(await runStatus(seeded.caseId)).toBe('waiting_input');
    expect(await createdPurchaseOrderCount()).toBe(baselinePurchaseOrders);
    expect(await outboundCommunicationCount()).toBe(baselineMessages);
    await resumeHumanInput(seeded.caseId);
    await runUntil(
      runner,
      async () => (await runStatus(seeded.caseId)) === 'failed',
      'rejected proposal stop',
    );
    expect(await createdPurchaseOrderCount()).toBe(baselinePurchaseOrders);
    expect(await outboundCommunicationCount()).toBe(baselineMessages);
    await runner.stop();
  }, 120_000);

  it('supersedes an edited whole plan and executes only the new revision', async () => {
    const { seeded, runner } = await beginSupplyRun();
    await enqueueCaseCreated(seeded);
    await runUntil(
      runner,
      async () => (await runStatus(seeded.caseId)) === 'waiting_approval',
      'edit approval wait',
    );
    const original = await latestProposal(seeded.caseId);
    const proposals = new ProposalService(
      createActionProposalStore(apiDb),
      policySource,
      { successfulAdditionalProcurementMinor: async () => 0n },
    );
    const editedItems = original.items.map((item) => ({
      itemId: item.itemId,
      target: item.target,
      evidenceIds: item.evidenceIds,
      payload:
        item.payload.kind === 'enterprise.send_message'
          ? {
              ...item.payload,
              parts: [
                {
                  kind: 'text' as const,
                  text: 'Edited F20 delivery notification text.',
                },
              ],
            }
          : item.payload,
    }));
    const revised = await proposals.revise(
      original.id,
      original.revision_number,
      { rationale: 'Edited F20 message body', items: editedItems },
      {
        actor: {
          kind: 'human',
          id: operatorUserId,
          roles: ['operator', 'viewer'],
        },
        requestId: randomUUID(),
        correlationId: randomUUID(),
      },
    );
    expect(revised.revision.id).not.toBe(original.current_revision_id);
    expect(revised.revision.planHash).not.toBe(original.plan_hash);
    const oldRevision = await superuser.query<{ state: string }>(
      `SELECT state FROM nexus.action_revisions WHERE id = $1`,
      [original.current_revision_id],
    );
    expect(oldRevision.rows[0]?.state).toBe('superseded');
    const edited = await latestProposal(seeded.caseId);
    expect(edited.current_revision_id).toBe(revised.revision.id);
    const baselineMessages = await outboundCommunicationCount();
    await approveWholePlan(edited);
    await runUntil(
      runner,
      async () => (await runStatus(seeded.caseId)) === 'completed',
      'edited plan completion',
    );
    expect(await outboundCommunicationCount()).toBe(
      baselineMessages + edited.items.filter(
        (item) => item.payload.kind === 'enterprise.send_message',
      ).length,
    );
    await runner.stop();
  }, 120_000);

  it('renews a stale proposal after an external target change and requires new approval', async () => {
    const { seeded, runner } = await beginSupplyRun();
    const baselinePurchaseOrders = await createdPurchaseOrderCount();
    const baselineMessages = await outboundCommunicationCount();
    await enqueueCaseCreated(seeded);
    await runUntil(
      runner,
      async () => (await runStatus(seeded.caseId)) === 'waiting_approval',
      'stale approval wait',
    );
    const original = await latestProposal(seeded.caseId);
    const updated = await superuser.query<{ version: number }>(
      `UPDATE enterprise.purchase_orders
       SET version = version + 1, updated_at = clock_timestamp()
       WHERE sandbox_id = $1 AND id = $2
       RETURNING version`,
      [INITIAL_ENTERPRISE_SANDBOX.id, SOURCE_PO_ID],
    );
    const invalidation = await invalidateAffectedProposals(
      createActionProposalStore(workerDb),
      {
        sandboxId: SANDBOX_ID,
        entityRef: {
          system: 'enterprise',
          type: 'purchase_order',
          id: SOURCE_PO_ID,
          version: updated.rows[0]!.version,
        },
        changedFields: ['inbound'],
        originatingRevisionId: null,
        requestId: randomUUID(),
        correlationId: randomUUID(),
      },
    );
    expect(invalidation.expiredProposalIds).toContain(original.id);
    expect(await runStatus(seeded.caseId)).toBe('waiting_input');
    await resumeHumanInput(seeded.caseId);
    await runUntil(
      runner,
      async () => (await runStatus(seeded.caseId)) === 'waiting_approval',
      'renewed approval wait',
    );
    const renewed = await latestProposal(seeded.caseId);
    expect(renewed.id).not.toBe(original.id);
    expect(renewed.plan_hash).not.toBe(original.plan_hash);
    const oldProposal = await superuser.query<{ status: string }>(
      `SELECT status FROM nexus.action_proposals WHERE id = $1`,
      [original.id],
    );
    expect(oldProposal.rows[0]?.status).toBe('expired');
    const renewedPurchaseOrders = renewed.items.filter(
      (item) => item.payload.kind === 'enterprise.create_purchase_order',
    ).length;
    const renewedMessages = renewed.items.filter(
      (item) => item.payload.kind === 'enterprise.send_message',
    ).length;
    await approveWholePlan(renewed);
    await runUntil(
      runner,
      async () => (await runStatus(seeded.caseId)) === 'completed',
      'renewed plan completion',
    );
    expect(await createdPurchaseOrderCount()).toBe(
      baselinePurchaseOrders + renewedPurchaseOrders,
    );
    expect(await outboundCommunicationCount()).toBe(
      baselineMessages + renewedMessages,
    );
    await runner.stop();
  }, 120_000);

  it('continues an approval wait after a worker restart', async () => {
    const { seeded, runner } = await beginSupplyRun();
    const baselinePurchaseOrders = await createdPurchaseOrderCount();
    const baselineMessages = await outboundCommunicationCount();
    await enqueueCaseCreated(seeded);
    await runUntil(
      runner,
      async () => (await runStatus(seeded.caseId)) === 'waiting_approval',
      'restart approval wait',
    );
    const proposal = await latestProposal(seeded.caseId);
    await runner.stop();
    const restarted = makeRunner(
      dependencies(new ScriptedGateway()).definition,
    );
    await approveWholePlan(proposal);
    await runUntil(
      restarted,
      async () => (await runStatus(seeded.caseId)) === 'completed',
      'restarted worker completion',
    );
    expect(await createdPurchaseOrderCount()).toBeGreaterThan(
      baselinePurchaseOrders,
    );
    expect(await outboundCommunicationCount()).toBe(baselineMessages + 1);
    await restarted.stop();
  }, 120_000);

  it('suppresses the dependent message when a second procurement item fails', async () => {
    const { seeded, runner } = await beginSupplyRun();
    await enqueueCaseCreated(seeded);
    await runUntil(
      runner,
      async () => (await runStatus(seeded.caseId)) === 'waiting_approval',
      'dependency failure approval wait',
    );
    const proposal = await latestProposal(seeded.caseId);
    const poItems = proposal.items.filter(
      (item) => item.payload.kind === 'enterprise.create_purchase_order',
    );
    expect(poItems.length).toBeGreaterThanOrEqual(2);
    const failingItem = poItems[poItems.length - 1]!;
    const agreementIds = (failingItem.payload['lines'] as Array<{
      agreementId: string;
    }>).map((line) => line.agreementId);
    await superuser.query(
      `UPDATE enterprise.agreements
       SET version = version + 1, updated_at = clock_timestamp()
       WHERE sandbox_id = $1 AND id = ANY($2::uuid[])`,
      [INITIAL_ENTERPRISE_SANDBOX.id, agreementIds],
    );
    const baselinePurchaseOrders = await createdPurchaseOrderCount();
    const baselineMessages = await outboundCommunicationCount();
    await approveWholePlan(proposal);
    await runUntil(
      runner,
      async () => (await runStatus(seeded.caseId)) === 'failed',
      'dependency failure stop',
    );
    expect(await createdPurchaseOrderCount()).toBe(
      baselinePurchaseOrders + 1,
    );
    expect(await outboundCommunicationCount()).toBe(baselineMessages);
    const caseRow = await superuser.query<{ status: string }>(
      `SELECT status FROM nexus.cases WHERE id = $1`,
      [seeded.caseId],
    );
    expect(caseRow.rows[0]?.status).toBe('escalated');
    await runner.stop();
  }, 120_000);
});
