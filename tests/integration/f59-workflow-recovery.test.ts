import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Client, Pool as PgPoolType, PoolConfig } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  RunDetailSchema,
  RunEventSchema,
  RunEventsPageSchema,
  RoleSchema,
  type RunEvent,
} from '@nexus/contracts';
import {
  WorkflowDefinitionRegistry,
  createTestWorkflowDefinitions,
  type WorkflowDefinition,
} from '@nexus/application/workflows/definitions';
import {
  computeOutputHash,
  computeStepInputHash,
  type CommitStepInput,
} from '@nexus/application/workflows/journal';
import { WorkflowRunner } from '@nexus/application/workflows/runner';
import { ResumeService } from '@nexus/application/workflows/resume';
import {
  CancellationService,
  type CancellationReconciler,
} from '@nexus/application/workflows/cancellation';
import {
  RunControlError,
  type PartialEffect,
} from '@nexus/application/workflows/waits';
import { createIdentityUser } from '@nexus/db/repositories/identity';
import { hashPassword } from '@nexus/application/identity/passwords';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createWorkflowJournal } from '@nexus/db/repositories/workflows';
import { createWorkflowControlStore } from '@nexus/db/repositories/workflow-control';
import { appendTraceEventInTransaction } from '@nexus/db/repositories/trace';
import {
  SimulatedWorkerCrash,
  singleFault,
  spawnTestApp,
  waitFor,
  type SpawnedTestApp,
} from '../helpers/faults.js';

const { Client: PgClient, Pool: PgPool } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const apiEntry = path.join(root, 'apps/api/dist/main.js');
const workerEntry = path.join(root, 'apps/worker/dist/main.js');
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const CONSUMER_NAME = 'nexus.worker.events.v1';
const allowedOrigin = 'http://127.0.0.1:3000';
const testPassword = 'f59-least-privilege-password';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:integration F59`);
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
    application_name: 'f59-workflow-recovery-test',
    connectionTimeoutMillis: 5000,
  };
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
    NEXUS_SSE_POLL_MS: '30',
    NEXUS_SSE_HEARTBEAT_MS: '30000',
    NEXUS_RABBIT_PASSWORD: '',
    RABBITMQ_DEFAULT_PASS: '',
  };
}

function workerEnv(): Record<string, string> {
  return {
    NEXUS_DB_HOST: requiredEnv('NEXUS_TEST_PG_HOST'),
    NEXUS_DB_PORT: requiredEnv('NEXUS_TEST_PG_PORT'),
    NEXUS_DB_NAME: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    NEXUS_WORKER_DB_USER: requiredEnv('NEXUS_TEST_NEXUS_WORKER_USER'),
    NEXUS_WORKER_DB_PASSWORD: requiredEnv('NEXUS_TEST_NEXUS_WORKER_PASSWORD'),
    NEXUS_WORKFLOW_TEST_DEFINITION: '1',
    NEXUS_RABBIT_PASSWORD: '',
    RABBITMQ_DEFAULT_PASS: '',
  };
}

interface EvidenceRecord {
  readonly scenario: string;
  readonly repetition: number;
  readonly runId?: string;
  readonly jobId?: string;
  readonly jobStates?: string[];
  readonly attemptCounts?: number[];
  readonly fencingTokens?: number[];
  readonly lastEventId?: number;
  readonly elapsedMs: number;
}

const evidence: EvidenceRecord[] = [];

function recordEvidence(record: EvidenceRecord): void {
  evidence.push(record);
  console.log(`F59_EVIDENCE ${JSON.stringify(record)}`);
}

let superuser: Client;
let migrator: Client;
let workflowPool: PgPoolType;
let apiPool: PgPoolType;
let workflowDb: ReturnType<typeof createNexusDb>;
let journal: ReturnType<typeof createWorkflowJournal>;
let control: ReturnType<typeof createWorkflowControlStore>;
let resumeService: ResumeService;
let cancellationServiceWithEffects: CancellationService;
let reconcilerCalls: string[] = [];
let api: SpawnedTestApp;
let apiBase: string;
let operatorCookie: string;

async function dbAll<T>(sql: string, parameters: unknown[] = []): Promise<T[]> {
  const result = await superuser.query(sql, parameters);
  return result.rows as T[];
}

async function dbOne<T>(sql: string, parameters: unknown[] = []): Promise<T> {
  const rows = await dbAll<T>(sql, parameters);
  const row = rows[0];
  if (!row) {
    throw new Error('Expected one database row');
  }
  return row;
}

async function dbOneOrNull<T>(
  sql: string,
  parameters: unknown[] = [],
): Promise<T | null> {
  const rows = await dbAll<T>(sql, parameters);
  return rows[0] ?? null;
}

async function count(sql: string, parameters: unknown[] = []): Promise<number> {
  return (await dbOne<{ count: number }>(sql, parameters)).count;
}

async function createCase(title: string): Promise<string> {
  const id = randomUUID();
  await superuser.query(
    `INSERT INTO nexus.cases
       (id, sandbox_id, title, summary, status, version, created_at, updated_at)
     VALUES ($1, $2, $3, NULL, 'new', 1, clock_timestamp(), clock_timestamp())`,
    [id, SANDBOX_ID, title],
  );
  return id;
}

async function createInboxEvent(caseId: string, title: string): Promise<string> {
  const eventId = randomUUID();
  const occurredAt = new Date().toISOString();
  const envelope = {
    eventId,
    eventType: 'nexus.case.created.v1',
    schemaVersion: 1,
    occurredAt,
    sandboxId: SANDBOX_ID,
    correlationId: `f59-${randomUUID()}`,
    causationId: null,
    producer: 'api',
    payload: { caseId, title },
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

function runnerFor(
  registry: WorkflowDefinitionRegistry,
  definitionName = 'test-three-step',
  ownerId = `f59-${randomUUID()}`,
): WorkflowRunner {
  return new WorkflowRunner({
    journal,
    registry,
    triggerMap: { 'nexus.case.created.v1': { name: definitionName, version: 'v1' } },
    ownerId,
    leaseMs: 1_000,
    heartbeatMs: 200,
    maxParallel: 4,
  });
}

async function expireLease(runId: string): Promise<void> {
  await superuser.query(
    `UPDATE nexus.workflow_jobs
     SET lease_expires_at = clock_timestamp() - interval '1 second'
     WHERE run_id = $1 AND state = 'leased'`,
    [runId],
  );
}

async function runByTrigger(eventId: string): Promise<{
  id: string;
  status: string;
  resume_cause: string | null;
}> {
  return dbOne<{ id: string; status: string; resume_cause: string | null }>(
    'SELECT id, status, resume_cause FROM nexus.workflow_runs WHERE trigger_event_id = $1',
    [eventId],
  );
}

async function stepsFor(runId: string): Promise<
  Array<{ step_key: string; status: string; attempt_count: number }>
> {
  return dbAll<{ step_key: string; status: string; attempt_count: number }>(
    'SELECT step_key, status, attempt_count FROM nexus.workflow_steps WHERE run_id = $1 ORDER BY step_key',
    [runId],
  );
}

async function createChildRun(
  childCaseId: string,
  childTriggerEventId: string,
): Promise<string> {
  const runId = randomUUID();
  const inboxId = randomUUID();
  const occurredAt = new Date().toISOString();
  const envelope = {
    eventId: childTriggerEventId,
    eventType: 'nexus.case.created.v1',
    schemaVersion: 1,
    occurredAt,
    sandboxId: SANDBOX_ID,
    correlationId: `f59-child-${randomUUID()}`,
    causationId: null,
    producer: 'api',
    payload: { caseId: childCaseId, title: 'Child trigger' },
  };
  await superuser.query(
    `INSERT INTO nexus.event_inbox
       (id, sandbox_id, consumer_name, event_id, event_type, producer,
        correlation_id, causation_id, occurred_at, envelope, dispatch_state,
        attempt_count, next_attempt_at, received_at, updated_at)
     VALUES ($1, $2, $3, $4, 'nexus.case.created.v1', 'api', $5, NULL,
             $6, $7::jsonb, 'processed', 0, clock_timestamp(), clock_timestamp(), clock_timestamp())`,
    [
      inboxId,
      SANDBOX_ID,
      CONSUMER_NAME,
      childTriggerEventId,
      envelope.correlationId,
      occurredAt,
      JSON.stringify(envelope),
    ],
  );
  await superuser.query(
    `INSERT INTO nexus.workflow_runs
       (id, sandbox_id, case_id, inbox_id, trigger_event_id, trigger_event_type,
        definition_name, definition_version, status, ingress, ingress_hash,
        effective_at, wait_reason, policy_revision, model_revision, config_revision,
        prompt_revision, active_ms_limit, active_ms_used, deadline_at,
        cancel_requested, resume_cause, cancel_cause, partial_effects, last_error,
        version, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, 'nexus.case.created.v1', 'child-test', 'v1',
             'running', '{}'::jsonb, $6, clock_timestamp(), NULL, 'test', 'none',
             'test', NULL, 300000, 0, clock_timestamp() + interval '1 hour', false,
             NULL, NULL, '[]'::jsonb, NULL, 0, clock_timestamp(), clock_timestamp())`,
    [
      runId,
      SANDBOX_ID,
      childCaseId,
      inboxId,
      childTriggerEventId,
      'a'.repeat(64),
    ],
  );
  return runId;
}

async function insertPendingSibling(runId: string): Promise<string> {
  const id = randomUUID();
  await superuser.query(
    `INSERT INTO nexus.workflow_steps
       (id, sandbox_id, run_id, step_key, step_kind, status, input_hash,
        output_hash, output, evidence_refs, attempt_count, max_attempts,
        error_class, started_at, finished_at, version, created_at, updated_at)
     VALUES ($1, $2, $3, 'sibling', 'pure', 'pending', NULL, NULL, NULL,
             '[]'::jsonb, 0, 3, NULL, NULL, NULL, 0, clock_timestamp(),
             clock_timestamp())`,
    [id, SANDBOX_ID, runId],
  );
  return id;
}

async function readChildCase(
  childCaseId: string,
): Promise<{ status: string; version: number }> {
  return dbOne<{ status: string; version: number }>(
    'SELECT status, version FROM nexus.cases WHERE id = $1',
    [childCaseId],
  );
}

async function completeChild(
  childCaseId: string,
  status: 'resolved' | 'escalated' | 'cancelled',
): Promise<number> {
  const row = await dbOne<{ version: number }>(
    `UPDATE nexus.cases
     SET status = $2, version = version + 1, terminal_reason = $3,
         updated_at = clock_timestamp()
     WHERE id = $1
     RETURNING version`,
    [childCaseId, status, `test_${status}`],
  );
  return row.version;
}

async function createCompletionEvent(input: {
  caseId: string;
  terminalRunId: string;
  terminalTriggerEventId: string;
  terminalCaseVersion: number;
  terminalStatus: 'resolved' | 'escalated' | 'cancelled';
}): Promise<void> {
  const eventId = randomUUID();
  const occurredAt = new Date().toISOString();
  const envelope = {
    eventId,
    eventType: 'nexus.case.completed.v1',
    schemaVersion: 1,
    occurredAt,
    sandboxId: SANDBOX_ID,
    correlationId: `f59-complete-${randomUUID()}`,
    causationId: null,
    producer: 'worker',
    payload: {
      caseId: input.caseId,
      terminalRunId: input.terminalRunId,
      terminalTriggerEventId: input.terminalTriggerEventId,
      terminalCaseVersion: input.terminalCaseVersion,
      terminalStatus: input.terminalStatus,
      outcomeEvidenceIds: [],
    },
  };
  await superuser.query(
    `INSERT INTO nexus.event_inbox
       (id, sandbox_id, consumer_name, event_id, event_type, producer,
        correlation_id, causation_id, occurred_at, envelope, dispatch_state,
        attempt_count, next_attempt_at, received_at, updated_at)
     VALUES ($1, $2, $3, $4, 'nexus.case.completed.v1', 'worker', $5, NULL,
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
}

function dependencyDefinition(
  name: string,
  childCaseId: string,
  childTriggerEventId: string,
): WorkflowDefinition {
  return {
    name,
    version: 'v1',
    steps: [
      {
        key: 'wait',
        kind: 'pure',
        dependsOn: [],
        execute: async (context) =>
          context.resumeCause === 'dependency_retry'
            ? { status: 'succeeded', output: { resumed: true }, evidenceRefs: [] }
            : {
                status: 'waiting',
                wait: { kind: 'dependency', childCaseId, childTriggerEventId },
                output: { waiting: true },
                evidenceRefs: [],
              },
      },
    ],
  };
}

async function parentWait(): Promise<{
  parentRunId: string;
  parentCaseId: string;
  childCaseId: string;
  childTriggerEventId: string;
  childRunId: string;
  runner: WorkflowRunner;
}> {
  const childCaseId = await createCase('F59 child case');
  const childTriggerEventId = randomUUID();
  const childRunId = await createChildRun(childCaseId, childTriggerEventId);
  const parentCaseId = await createCase('F59 parent case');
  const name = `test-dependency-${randomUUID()}`;
  const registry = new WorkflowDefinitionRegistry([
    ...createTestWorkflowDefinitions(),
    dependencyDefinition(name, childCaseId, childTriggerEventId),
  ]);
  const runner = runnerFor(registry, name);
  await createInboxEvent(parentCaseId, 'F59 parent case');
  await runner.schedulePendingInbox(10);
  await runner.runOnce();
  const parent = await dbOne<{ id: string; status: string }>(
    'SELECT id, status FROM nexus.workflow_runs WHERE case_id = $1',
    [parentCaseId],
  );
  expect(parent.status).toBe('waiting_dependency');
  return {
    parentRunId: parent.id,
    parentCaseId,
    childCaseId,
    childTriggerEventId,
    childRunId,
    runner,
  };
}

async function seedIdentity(): Promise<void> {
  const existing = await count('SELECT count(*)::int AS count FROM nexus.users');
  if (existing > 0) {
    return;
  }
  const fixture = JSON.parse(
    readFileSync(path.join(root, 'fixtures/users/roles.json'), 'utf8'),
  ) as { users: Array<{ username: string; displayName: string; roles: string[] }> };
  const pool = createNexusPool('api', {
    NEXUS_DB_HOST: requiredEnv('NEXUS_TEST_PG_HOST'),
    NEXUS_DB_PORT: requiredEnv('NEXUS_TEST_PG_PORT'),
    NEXUS_DB_NAME: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    NEXUS_API_DB_USER: requiredEnv('NEXUS_TEST_NEXUS_API_USER'),
    NEXUS_API_DB_PASSWORD: requiredEnv('NEXUS_TEST_NEXUS_API_PASSWORD'),
  });
  try {
    const db = createNexusDb(pool);
    for (const user of fixture.users) {
      await createIdentityUser(db, {
        username: user.username,
        displayName: user.displayName,
        roles: RoleSchema.array().parse(user.roles),
        password: await hashPassword(testPassword),
      });
    }
  } finally {
    await pool.end();
  }
}

async function login(baseUrl: string, username: string): Promise<string> {
  const csrf = await fetch(`${baseUrl}/api/v1/auth/csrf`);
  const challenge = (await csrf.json()) as { csrfToken: string };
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
  return response.headers.getSetCookie?.()[0]?.split(';')[0] ?? '';
}

async function requestJson(
  route: string,
  cookie: string,
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${apiBase}${route}`, { headers: { Cookie: cookie } });
  const text = await response.text();
  let body: unknown;
  try {
    body = text === '' ? null : JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: response.status, body };
}

class SseStream {
  readonly events: RunEvent[] = [];
  status = 0;
  ended = false;
  #request: http.ClientRequest | null = null;
  #response: http.IncomingMessage | null = null;
  #buffer = '';

  constructor(
    private readonly url: string,
    private readonly cookie: string,
    private readonly lastEventId?: number,
    private readonly autoCloseAfter?: number,
  ) {}

  async open(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const headers: Record<string, string> = { Cookie: this.cookie };
      if (this.lastEventId !== undefined) {
        headers['Last-Event-ID'] = String(this.lastEventId);
      }
      const request = http.request(this.url, { headers }, (response) => {
        this.#response = response;
        this.status = response.statusCode ?? 0;
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          if (this.status !== 200) {
            return;
          }
          this.#buffer += chunk;
          this.#parse();
        });
        response.on('end', () => {
          this.ended = true;
        });
        response.on('close', () => {
          this.ended = true;
        });
        resolve();
      });
      request.on('error', reject);
      request.end();
      this.#request = request;
    });
  }

  #parse(): void {
    let boundary = this.#buffer.indexOf('\n\n');
    while (boundary >= 0 && !this.ended) {
      const frame = this.#buffer.slice(0, boundary);
      this.#buffer = this.#buffer.slice(boundary + 2);
      this.#handleFrame(frame);
      boundary = this.#buffer.indexOf('\n\n');
    }
  }

  #handleFrame(frame: string): void {
    let id: number | null = null;
    let event: string | null = null;
    const dataLines: string[] = [];
    for (const line of frame.split('\n')) {
      if (line.startsWith('id:')) {
        id = Number(line.slice(3).trim());
      } else if (line.startsWith('event:')) {
        event = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim());
      }
    }
    if (id === null || event === null || dataLines.length === 0) {
      return;
    }
    let data: unknown;
    try {
      data = JSON.parse(dataLines.join('\n'));
    } catch {
      return;
    }
    const parsed = RunEventSchema.safeParse({ id, event, data });
    if (parsed.success) {
      this.events.push(parsed.data);
      if (
        this.autoCloseAfter !== undefined &&
        this.events.length >= this.autoCloseAfter
      ) {
        this.close();
      }
    }
  }

  async waitFor(
    predicate: (stream: SseStream) => boolean,
    timeoutMs = 10_000,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate(this)) {
        return;
      }
      if (this.ended) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('Timed out waiting for the SSE condition');
  }

  close(): void {
    this.#response?.destroy();
    this.#request?.destroy();
    this.ended = true;
  }
}

async function addTraceEvents(runId: string, count: number): Promise<void> {
  await workflowDb.transaction(async (tx) => {
    for (let index = 0; index < count; index += 1) {
      await appendTraceEventInTransaction(tx, {
        sandboxId: SANDBOX_ID,
        runId,
        level: 'info',
        event: 'workflow.run.running',
        data: { status: 'running', attempt: index },
      });
    }
  });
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
  await superuser.connect();
  await migrator.connect();
  await applyMigrations(migrator, {
    schema: 'nexus',
    migrations: loadMigrations(path.join(root, 'packages/db/migrations')),
  });
  workflowPool = new PgPool(
    pgConfig(
      requiredEnv('NEXUS_TEST_NEXUS_WORKER_USER'),
      requiredEnv('NEXUS_TEST_NEXUS_WORKER_PASSWORD'),
    ),
  );
  apiPool = new PgPool(
    pgConfig(
      requiredEnv('NEXUS_TEST_NEXUS_API_USER'),
      requiredEnv('NEXUS_TEST_NEXUS_API_PASSWORD'),
    ),
  );
  workflowDb = createNexusDb(workflowPool);
  journal = createWorkflowJournal(workflowDb);
  control = createWorkflowControlStore(workflowDb);
  const apiControl = createWorkflowControlStore(createNexusDb(apiPool));
  resumeService = new ResumeService(apiControl);
  // Typed partial-effect fixture: the cancellation hook must record exactly
  // these typed effects, never a fabricated reverse operation.
  const reconciler: CancellationReconciler = {
    async collectPartialEffects(runId: string): Promise<PartialEffect[]> {
      reconcilerCalls.push(runId);
      return [
        { kind: 'enterprise_command', reference: `receipt:${runId}` },
        { kind: 'communication_draft', reference: 'draft:f59-partial' },
      ];
    },
  };
  cancellationServiceWithEffects = new CancellationService(apiControl, reconciler);
  await seedIdentity();
  api = spawnTestApp(apiEntry, apiEnv());
  const port = await api.waitForOutput(/NEXUS_API_READY port=(\d+)/);
  apiBase = `http://127.0.0.1:${port[1]}`;
  operatorCookie = await login(apiBase, 'operator');
}, 180_000);

afterAll(async () => {
  const evidenceFile = path.join(process.cwd(), 'agent-memory', '.f59-evidence.json');
  const { mkdirSync, writeFileSync } = await import('node:fs');
  mkdirSync(path.dirname(evidenceFile), { recursive: true });
  writeFileSync(
    evidenceFile,
    JSON.stringify({ capturedAt: new Date().toISOString(), evidence }, null, 2),
  );
  console.log(`F59_EVIDENCE_FILE ${evidenceFile}`);
  await api?.stop();
  await apiPool?.end();
  await workflowPool?.end();
  await migrator?.end();
  await superuser?.end();
});

beforeEach(async () => {
  reconcilerCalls = [];
  await superuser.query(
    `TRUNCATE TABLE
       nexus.workflow_dependencies,
       nexus.workflow_attempt_evidence,
       nexus.workflow_step_attempts,
       nexus.workflow_steps,
       nexus.workflow_jobs,
       nexus.workflow_runs,
       nexus.event_inbox,
       nexus.event_outbox
     CASCADE`,
  );
});

describe('F59 workflow lease, wait and deadline recovery gate', () => {
  it('lets exactly one of three concurrent workers commit each step, three times', async () => {
    const registry = new WorkflowDefinitionRegistry(createTestWorkflowDefinitions());
    for (let repetition = 0; repetition < 3; repetition += 1) {
      const startedAt = Date.now();
      const caseId = await createCase(`F59 concurrent case ${repetition}`);
      const eventId = await createInboxEvent(caseId, 'F59 concurrent');
      const workers = [0, 1, 2].map(() => runnerFor(registry));

      const scheduled = await Promise.all(
        workers.map((worker) => worker.schedulePendingInbox(5)),
      );
      expect(Math.max(...scheduled)).toBeGreaterThanOrEqual(1);
      const results = await Promise.allSettled(
        workers.map((worker) => worker.runOnce()),
      );
      const completed = results.filter(
        (result) =>
          result.status === 'fulfilled' &&
          (result.value.status === 'completed' || result.value.status === 'idle'),
      );
      expect(completed.length).toBeGreaterThanOrEqual(1);

      const run = await runByTrigger(eventId);
      expect(run.status).toBe('completed');
      expect(await count('SELECT count(*)::int AS count FROM nexus.workflow_runs WHERE trigger_event_id = $1', [eventId])).toBe(1);
      expect(await count('SELECT count(*)::int AS count FROM nexus.workflow_jobs WHERE run_id = $1', [run.id])).toBe(1);
      const steps = await stepsFor(run.id);
      expect(steps.map((step) => step.step_key)).toEqual(['alpha', 'beta', 'join']);
      expect(steps.map((step) => step.attempt_count)).toEqual([1, 1, 1]);
      expect(steps.every((step) => step.status === 'succeeded')).toBe(true);
      expect(
        await count(
          "SELECT count(*)::int AS count FROM nexus.event_outbox WHERE event_type = 'nexus.case.completed.v1' AND aggregate_id = $1",
          [caseId],
        ),
      ).toBe(1);

      await Promise.all(workers.map((worker) => worker.schedulePendingInbox(5)));
      expect(await count('SELECT count(*)::int AS count FROM nexus.workflow_runs WHERE trigger_event_id = $1', [eventId])).toBe(1);
      const job = await dbOne<{ id: string; state: string }>(
        'SELECT id, state FROM nexus.workflow_jobs WHERE run_id = $1',
        [run.id],
      );
      recordEvidence({
        scenario: 'three-concurrent-workers',
        repetition,
        runId: run.id,
        jobId: job.id,
        jobStates: [job.state],
        attemptCounts: steps.map((step) => step.attempt_count),
        elapsedMs: Date.now() - startedAt,
      });
    }
  }, 180_000);

  it('recovers each pure-step crash window through a real worker process restart, three times', async () => {
    const registry = new WorkflowDefinitionRegistry(createTestWorkflowDefinitions());
    const windows = [
      { point: 'before_step_commit' as const, stepKey: 'alpha' },
      { point: 'after_step_commit' as const, stepKey: 'beta' },
      { point: 'before_step_commit' as const, stepKey: 'join' },
    ];
    for (let repetition = 0; repetition < windows.length; repetition += 1) {
      const startedAt = Date.now();
      const window = windows[repetition]!;
      const caseId = await createCase(`F59 worker crash ${repetition}`);
      const eventId = await createInboxEvent(caseId, 'F59 worker crash');
      const runner = new WorkflowRunner({
        journal,
        registry,
        triggerMap: {
          'nexus.case.created.v1': { name: 'test-three-step', version: 'v1' },
        },
        ownerId: `f59-crash-${repetition}`,
        leaseMs: 1_000,
        heartbeatMs: 200,
        maxParallel: 4,
        faults: singleFault(window.point, window.stepKey),
      });
      await runner.schedulePendingInbox(10);
      const run = await runByTrigger(eventId);
      await expect(runner.runOnce()).rejects.toBeInstanceOf(SimulatedWorkerCrash);
      await expireLease(run.id);

      const worker = spawnTestApp(workerEntry, workerEnv());
      try {
        await worker.waitForOutput(/NEXUS_WORKER_READY/, 30_000);
        const completedRun = await waitFor(
          async () => {
            const row = await dbOneOrNull<{ id: string; status: string }>(
              'SELECT id, status FROM nexus.workflow_runs WHERE id = $1',
              [run.id],
            );
            return row?.status === 'completed' ? row : null;
          },
          { timeoutMs: 45_000, intervalMs: 100 },
        );
        expect(completedRun?.status).toBe('completed');
        expect((await stepsFor(run.id)).map((step) => step.attempt_count)).toEqual([
          1, 1, 1,
        ]);
      } finally {
        await worker.stop();
      }
      const steps = await stepsFor(run.id);
      expect(steps.every((step) => step.status === 'succeeded')).toBe(true);
      expect(await count('SELECT count(*)::int AS count FROM nexus.workflow_jobs WHERE run_id = $1', [run.id])).toBe(1);
      expect(
        await count(
          "SELECT count(*)::int AS count FROM nexus.event_outbox WHERE event_type = 'nexus.case.completed.v1' AND aggregate_id = $1",
          [caseId],
        ),
      ).toBe(1);
      const job = await dbOne<{ id: string; state: string }>(
        'SELECT id, state FROM nexus.workflow_jobs WHERE run_id = $1',
        [run.id],
      );
      recordEvidence({
        scenario: `worker-crash-${window.point}-${window.stepKey}`,
        repetition,
        runId: run.id,
        jobId: job.id,
        jobStates: [job.state],
        attemptCounts: steps.map((step) => step.attempt_count),
        elapsedMs: Date.now() - startedAt,
      });
    }
  }, 240_000);

  it('persists a wait across restart and resumes exactly once', async () => {
    const startedAt = Date.now();
    const registry = new WorkflowDefinitionRegistry(createTestWorkflowDefinitions());
    const caseId = await createCase('F59 wait case');
    const eventId = await createInboxEvent(caseId, 'F59 wait case');
    const first = runnerFor(registry, 'test-wait');
    await first.schedulePendingInbox(10);
    await first.runOnce();
    const waiting = await runByTrigger(eventId);
    expect(waiting.status).toBe('waiting_input');
    expect((await stepsFor(waiting.id))[0]?.status).toBe('waiting');
    const jobReleased = await dbOne<{ state: string; lease_owner: string | null }>(
      'SELECT state, lease_owner FROM nexus.workflow_jobs WHERE run_id = $1',
      [waiting.id],
    );
    expect(jobReleased.lease_owner).toBeNull();

    const restarted = runnerFor(registry, 'test-wait');
    expect((await restarted.runOnce()).status).toBe('idle');
    expect((await runByTrigger(eventId)).status).toBe('waiting_input');

    // A resume whose cause does not match the persisted wait reason is
    // irrelevant and must not wake the run or create a job.
    await expect(
      resumeService.resume({
        sandboxId: SANDBOX_ID,
        runId: waiting.id,
        request: {
          cause: 'approval_completed',
          proposalId: randomUUID(),
          actionRevisionId: randomUUID(),
        },
        actor: { kind: 'human', id: 'operator', roles: ['operator'] },
        requestId: 'f59-wait-irrelevant',
        correlationId: 'f59-wait-irrelevant',
      }),
    ).rejects.toMatchObject({ name: 'RunControlError', code: 'ILLEGAL_WAKE' });
    expect((await runByTrigger(eventId)).status).toBe('waiting_input');
    expect(
      await count('SELECT count(*)::int AS count FROM nexus.workflow_jobs WHERE run_id = $1', [
        waiting.id,
      ]),
    ).toBe(1);

    const attempts = await Promise.allSettled([
      resumeService.resume({
        sandboxId: SANDBOX_ID,
        runId: waiting.id,
        request: { cause: 'human_input' },
        actor: { kind: 'human', id: 'operator', roles: ['operator'] },
        requestId: 'f59-wait-resume-a',
        correlationId: 'f59-wait-resume-a',
      }),
      resumeService.resume({
        sandboxId: SANDBOX_ID,
        runId: waiting.id,
        request: { cause: 'human_input' },
        actor: { kind: 'human', id: 'operator', roles: ['operator'] },
        requestId: 'f59-wait-resume-b',
        correlationId: 'f59-wait-resume-b',
      }),
    ]);
    const fulfilled = attempts.filter((attempt) => attempt.status === 'fulfilled');
    expect(fulfilled).toHaveLength(1);
    expect(
      attempts.filter(
        (attempt) =>
          attempt.status === 'rejected' && attempt.reason instanceof RunControlError,
      ),
    ).toHaveLength(1);
    expect((await runByTrigger(eventId)).status).toBe('queued');
    expect((await restarted.runOnce()).status).toBe('completed');
    const completed = await runByTrigger(eventId);
    expect(completed.status).toBe('completed');
    expect((await dbOne<{ status: string }>('SELECT status FROM nexus.cases WHERE id = $1', [caseId])).status).toBe('resolved');
    // The wait released its first job; the single accepted resume created the
    // second and only job for this run.
    const jobs = await dbAll<{ state: string }>(
      'SELECT state FROM nexus.workflow_jobs WHERE run_id = $1',
      [waiting.id],
    );
    expect(jobs).toHaveLength(2);
    for (const job of jobs) {
      expect(['succeeded', 'cancelled']).toContain(job.state);
    }
    expect(
      await count(
        "SELECT count(*)::int AS count FROM nexus.event_outbox WHERE event_type = 'nexus.case.completed.v1' AND aggregate_id = $1",
        [caseId],
      ),
    ).toBe(1);
    await expect(
      resumeService.resume({
        sandboxId: SANDBOX_ID,
        runId: waiting.id,
        request: { cause: 'human_input' },
        actor: { kind: 'human', id: 'operator', roles: ['operator'] },
        requestId: 'f59-wait-terminal',
        correlationId: 'f59-wait-terminal',
      }),
    ).rejects.toBeInstanceOf(RunControlError);
    expect(
      await count('SELECT count(*)::int AS count FROM nexus.workflow_jobs WHERE run_id = $1', [
        waiting.id,
      ]),
    ).toBe(2);

    recordEvidence({
      scenario: 'wait-restart-resume-once',
      repetition: 0,
      runId: waiting.id,
      jobStates: [completed.status],
      elapsedMs: Date.now() - startedAt,
    });
  }, 120_000);

  it('rejects a stale fencing token after lease theft and completes once, three times', async () => {
    const registry = new WorkflowDefinitionRegistry(createTestWorkflowDefinitions());
    for (let repetition = 0; repetition < 3; repetition += 1) {
      const startedAt = Date.now();
      const caseId = await createCase(`F59 fencing case ${repetition}`);
      const eventId = await createInboxEvent(caseId, 'F59 fencing case');
      await runnerFor(registry).schedulePendingInbox(10);
      const run = await runByTrigger(eventId);
      const claimA = await journal.claimJob(`f59-fence-a-${repetition}`, 5_000);
      expect(claimA).not.toBeNull();
      if (!claimA) {
        throw new Error('Expected claim A');
      }
      await expireLease(run.id);
      const claimB = await journal.claimJob(`f59-fence-b-${repetition}`, 5_000);
      expect(claimB).not.toBeNull();
      if (!claimB) {
        throw new Error('Expected claim B');
      }
      expect(claimB.fencingToken).toBe(claimA.fencingToken + 1);
      expect(await journal.heartbeat(claimA, 5_000)).toBe(false);

      const context = await journal.loadContext(claimB);
      const alpha = context.steps.get('alpha');
      expect(alpha).toBeDefined();
      const inputHash = computeStepInputHash({
        definitionName: 'test-three-step',
        definitionVersion: 'v1',
        ingressHash: context.run.ingressHash,
        stepKey: 'alpha',
        dependencies: [],
      });
      const output = { value: 'stale-fence' };
      const staleInput: CommitStepInput = {
        claim: claimA,
        context,
        stepKey: 'alpha',
        stepKind: 'pure',
        inputHash,
        attemptNo: 1,
        maxAttempts: 3,
        outcomeStatus: 'succeeded',
        output,
        outputHash: computeOutputHash(output),
        evidenceRefs: [],
        errorClass: null,
        waitReason: null,
        runStatusAfter: 'running',
        jobAction: 'continue',
        caseStatusAfter: 'investigating',
        retryAt: null,
        dependencyKeys: [],
        startedAt: new Date(),
        finishedAt: new Date(),
        activeMs: 1,
      };
      await expect(journal.commitStep(staleInput)).rejects.toMatchObject({
        name: 'LeaseLostError',
      });
      await expireLease(run.id);
      const final = runnerFor(registry, 'test-three-step', `f59-fence-final-${repetition}`);
      expect((await final.runOnce()).status).toBe('completed');
      const steps = await stepsFor(run.id);
      expect(steps.map((step) => step.attempt_count)).toEqual([1, 1, 1]);
      expect(steps.every((step) => step.status === 'succeeded')).toBe(true);
      expect(await count('SELECT count(*)::int AS count FROM nexus.workflow_jobs WHERE run_id = $1', [run.id])).toBe(1);
      recordEvidence({
        scenario: 'stale-fencing-token',
        repetition,
        runId: run.id,
        jobId: claimB.jobId,
        attemptCounts: steps.map((step) => step.attempt_count),
        fencingTokens: [claimA.fencingToken, claimB.fencingToken],
        elapsedMs: Date.now() - startedAt,
      });
    }
  }, 180_000);

  it('escalates on child escalation and bounded dependency expiry without reviving the run', async () => {
    const startedAt = Date.now();
    const escalation = await parentWait();
    const siblingId = await insertPendingSibling(escalation.parentRunId);
    await completeChild(escalation.childCaseId, 'escalated');
    const escalatedVersion = (await readChildCase(escalation.childCaseId)).version;
    await createCompletionEvent({
      caseId: escalation.childCaseId,
      terminalRunId: escalation.childRunId,
      terminalTriggerEventId: escalation.childTriggerEventId,
      terminalCaseVersion: escalatedVersion,
      terminalStatus: 'escalated',
    });
    await control.processDependencyEvents(10);
    expect((await dbOne<{ status: string }>('SELECT status FROM nexus.workflow_runs WHERE id = $1', [escalation.parentRunId])).status).toBe('cancelled');
    expect((await dbOne<{ status: string }>('SELECT status FROM nexus.cases WHERE id = $1', [escalation.parentCaseId])).status).toBe('escalated');
    expect((await dbOne<{ state: string }>('SELECT state FROM nexus.workflow_dependencies WHERE parent_run_id = $1', [escalation.parentRunId])).state).toBe('escalated');
    expect((await dbOne<{ status: string }>('SELECT status FROM nexus.workflow_steps WHERE id = $1', [siblingId])).status).toBe('cancelled');

    const expired = await parentWait();
    await superuser.query(
      `UPDATE nexus.workflow_dependencies
       SET expires_at = clock_timestamp() - interval '1 second'
       WHERE parent_run_id = $1`,
      [expired.parentRunId],
    );
    await completeChild(expired.childCaseId, 'resolved');
    const resolvedVersion = (await readChildCase(expired.childCaseId)).version;
    await createCompletionEvent({
      caseId: expired.childCaseId,
      terminalRunId: expired.childRunId,
      terminalTriggerEventId: expired.childTriggerEventId,
      terminalCaseVersion: resolvedVersion,
      terminalStatus: 'resolved',
    });
    await control.processDependencyEvents(10);
    expect((await dbOne<{ status: string }>('SELECT status FROM nexus.workflow_runs WHERE id = $1', [expired.parentRunId])).status).toBe('cancelled');
    expect((await dbOne<{ status: string }>('SELECT status FROM nexus.cases WHERE id = $1', [expired.parentCaseId])).status).toBe('escalated');
    expect((await dbOne<{ state: string }>('SELECT state FROM nexus.workflow_dependencies WHERE parent_run_id = $1', [expired.parentRunId])).state).toBe('expired');

    const jobsBefore = await count(
      'SELECT count(*)::int AS count FROM nexus.workflow_jobs WHERE run_id = $1',
      [expired.parentRunId],
    );
    await createCompletionEvent({
      caseId: expired.childCaseId,
      terminalRunId: expired.childRunId,
      terminalTriggerEventId: expired.childTriggerEventId,
      terminalCaseVersion: resolvedVersion,
      terminalStatus: 'resolved',
    });
    await control.processDependencyEvents(10);
    expect((await dbOne<{ status: string }>('SELECT status FROM nexus.workflow_runs WHERE id = $1', [expired.parentRunId])).status).toBe('cancelled');
    expect(
      await count('SELECT count(*)::int AS count FROM nexus.workflow_jobs WHERE run_id = $1', [
        expired.parentRunId,
      ]),
    ).toBe(jobsBefore);
    expect((await expired.runner.runOnce()).status).toBe('idle');
    recordEvidence({
      scenario: 'child-escalation-and-deadline',
      repetition: 0,
      runId: expired.parentRunId,
      jobStates: ['cancelled', 'expired'],
      elapsedMs: Date.now() - startedAt,
    });
  }, 120_000);

  it('resumes a parent exactly once when the child resolves before the deadline', async () => {
    const startedAt = Date.now();
    const resolved = await parentWait();
    expect((await dbOne<{ state: string }>(
      'SELECT state FROM nexus.workflow_dependencies WHERE parent_run_id = $1',
      [resolved.parentRunId],
    )).state).toBe('waiting');

    await completeChild(resolved.childCaseId, 'resolved');
    const version = (await readChildCase(resolved.childCaseId)).version;
    const completion = {
      caseId: resolved.childCaseId,
      terminalRunId: resolved.childRunId,
      terminalTriggerEventId: resolved.childTriggerEventId,
      terminalCaseVersion: version,
      terminalStatus: 'resolved' as const,
    };
    await createCompletionEvent(completion);
    await control.processDependencyEvents(10);
    expect((await dbOne<{ state: string }>(
      'SELECT state FROM nexus.workflow_dependencies WHERE parent_run_id = $1',
      [resolved.parentRunId],
    )).state).toBe('resolved');
    const queued = await dbOne<{ status: string; resume_cause: string | null }>(
      'SELECT status, resume_cause FROM nexus.workflow_runs WHERE id = $1',
      [resolved.parentRunId],
    );
    expect(queued).toMatchObject({ status: 'queued', resume_cause: 'dependency_retry' });

    const jobsBefore = await count(
      'SELECT count(*)::int AS count FROM nexus.workflow_jobs WHERE run_id = $1',
      [resolved.parentRunId],
    );
    await createCompletionEvent(completion);
    await control.processDependencyEvents(10);
    expect(
      await count('SELECT count(*)::int AS count FROM nexus.workflow_jobs WHERE run_id = $1', [
        resolved.parentRunId,
      ]),
    ).toBe(jobsBefore);
    expect((await dbOne<{ status: string }>(
      'SELECT status FROM nexus.workflow_runs WHERE id = $1',
      [resolved.parentRunId],
    )).status).toBe('queued');

    expect((await resolved.runner.runOnce()).status).toBe('completed');
    const steps = await stepsFor(resolved.parentRunId);
    expect(steps).toHaveLength(1);
    // One waiting commit plus exactly one resumed execution; no repeat runs.
    expect(steps[0]).toMatchObject({ status: 'succeeded', attempt_count: 2 });
    expect((await dbOne<{ status: string }>(
      'SELECT status FROM nexus.cases WHERE id = $1',
      [resolved.parentCaseId],
    )).status).toBe('resolved');
    expect(
      await count('SELECT count(*)::int AS count FROM nexus.workflow_jobs WHERE run_id = $1', [
        resolved.parentRunId,
      ]),
    ).toBe(2);
    recordEvidence({
      scenario: 'child-resolved-resume',
      repetition: 0,
      runId: resolved.parentRunId,
      attemptCounts: steps.map((step) => step.attempt_count),
      jobStates: ['resolved', 'completed'],
      elapsedMs: Date.now() - startedAt,
    });
  }, 120_000);

  it('cancels a waiting run without claiming a rollback and refuses revival', async () => {
    const startedAt = Date.now();
    const registry = new WorkflowDefinitionRegistry(createTestWorkflowDefinitions());
    const caseId = await createCase('F59 cancellation case');
    const eventId = await createInboxEvent(caseId, 'F59 cancellation case');
    const runner = runnerFor(registry, 'test-wait');
    await runner.schedulePendingInbox(10);
    await runner.runOnce();
    const waiting = await runByTrigger(eventId);
    const cancelled = await cancellationServiceWithEffects.cancel({
      sandboxId: SANDBOX_ID,
      runId: waiting.id,
      request: { cause: 'operator_request' },
      actor: { kind: 'human', id: 'operator', roles: ['operator'] },
      requestId: 'f59-cancel',
      correlationId: 'f59-cancel',
    });
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.caseStatus).toBe('cancelled');
    expect(reconcilerCalls).toEqual([waiting.id]);
    const partialEffects = await dbOne<{ partial_effects: PartialEffect[] }>(
      'SELECT partial_effects FROM nexus.workflow_runs WHERE id = $1',
      [waiting.id],
    );
    expect(partialEffects.partial_effects).toEqual([
      { kind: 'enterprise_command', reference: `receipt:${waiting.id}` },
      { kind: 'communication_draft', reference: 'draft:f59-partial' },
    ]);
    expect((await dbOne<{ status: string }>('SELECT status FROM nexus.cases WHERE id = $1', [caseId])).status).toBe('cancelled');
    const job = await dbOne<{ state: string; lease_owner: string | null }>(
      'SELECT state, lease_owner FROM nexus.workflow_jobs WHERE run_id = $1',
      [waiting.id],
    );
    expect(job.lease_owner).toBeNull();
    expect(['succeeded', 'cancelled']).toContain(job.state);
    const steps = await stepsFor(waiting.id);
    expect(steps).toHaveLength(1);
    // Cancellation finalizes the waiting step; it never fabricates a reverse
    // effect or a rollback event for work that did not run.
    expect(steps[0]?.status).toBe('cancelled');
    const caseEvents = await dbAll<{ event_type: string }>(
      'SELECT event_type FROM nexus.event_outbox WHERE aggregate_id = $1',
      [caseId],
    );
    expect(caseEvents.map((event) => event.event_type)).toEqual([
      'nexus.case.completed.v1',
    ]);
    expect(
      await count(
        "SELECT count(*)::int AS count FROM nexus.event_outbox WHERE event_type = 'nexus.case.completed.v1' AND aggregate_id = $1",
        [caseId],
      ),
    ).toBe(1);
    await expect(
      resumeService.resume({
        sandboxId: SANDBOX_ID,
        runId: waiting.id,
        request: { cause: 'human_input' },
        actor: { kind: 'human', id: 'operator', roles: ['operator'] },
        requestId: 'f59-cancel-resume',
        correlationId: 'f59-cancel-resume',
      }),
    ).rejects.toBeInstanceOf(RunControlError);
    await expect(
      cancellationServiceWithEffects.cancel({
        sandboxId: SANDBOX_ID,
        runId: waiting.id,
        request: { cause: 'operator_request' },
        actor: { kind: 'human', id: 'operator', roles: ['operator'] },
        requestId: 'f59-cancel-twice',
        correlationId: 'f59-cancel-twice',
      }),
    ).rejects.toBeInstanceOf(RunControlError);
    expect(reconcilerCalls).toEqual([waiting.id]);
    expect((await runner.runOnce()).status).toBe('idle');
    expect((await runByTrigger(eventId)).status).toBe('cancelled');
    recordEvidence({
      scenario: 'cancellation-no-rollback',
      repetition: 0,
      runId: waiting.id,
      jobStates: [job.state],
      elapsedMs: Date.now() - startedAt,
    });
  }, 120_000);

  it('exhausts a run deadline and an active-time budget without committing a step', async () => {
    const startedAt = Date.now();
    const registry = new WorkflowDefinitionRegistry(createTestWorkflowDefinitions());

    const deadlineCase = await createCase('F59 deadline case');
    const deadlineEvent = await createInboxEvent(deadlineCase, 'F59 deadline case');
    const deadlineRunner = runnerFor(registry);
    await deadlineRunner.schedulePendingInbox(10);
    const deadlineRun = await runByTrigger(deadlineEvent);
    await superuser.query(
      `UPDATE nexus.workflow_runs
       SET deadline_at = clock_timestamp() - interval '1 second'
       WHERE id = $1`,
      [deadlineRun.id],
    );
    expect((await deadlineRunner.runOnce()).status).toBe('budget_exhausted');
    expect((await dbOne<{ status: string }>(
      'SELECT status FROM nexus.workflow_runs WHERE id = $1',
      [deadlineRun.id],
    )).status).toBe('budget_exhausted');
    expect((await dbOne<{ state: string }>(
      'SELECT state FROM nexus.workflow_jobs WHERE run_id = $1',
      [deadlineRun.id],
    )).state).toBe('failed');
    expect((await stepsFor(deadlineRun.id)).every((step) => step.status === 'pending')).toBe(
      true,
    );

    const activeDefinition: WorkflowDefinition = {
      name: 'test-active',
      version: 'v1',
      steps: [
        {
          key: 'active',
          kind: 'pure',
          dependsOn: [],
          execute: async () => {
            await new Promise((resolve) => setTimeout(resolve, 10));
            return { status: 'succeeded', output: { active: true }, evidenceRefs: [] };
          },
        },
      ],
    };
    const activeRegistry = new WorkflowDefinitionRegistry([
      ...createTestWorkflowDefinitions(),
      activeDefinition,
    ]);
    const activeCase = await createCase('F59 active budget case');
    const activeEvent = await createInboxEvent(activeCase, 'F59 active budget case');
    const activeRunner = runnerFor(activeRegistry, 'test-active');
    await activeRunner.schedulePendingInbox(10);
    const activeRun = await runByTrigger(activeEvent);
    await superuser.query(
      'UPDATE nexus.workflow_runs SET active_ms_limit = 1 WHERE id = $1',
      [activeRun.id],
    );
    expect((await activeRunner.runOnce()).status).toBe('budget_exhausted');
    expect((await dbOne<{ status: string; last_error: string | null }>(
      'SELECT status, last_error FROM nexus.workflow_runs WHERE id = $1',
      [activeRun.id],
    ))).toMatchObject({
      status: 'budget_exhausted',
      last_error: 'ACTIVE_LIMIT_EXCEEDED',
    });
    expect(
      (await stepsFor(activeRun.id)).some((step) => step.status === 'succeeded'),
    ).toBe(false);
    recordEvidence({
      scenario: 'run-deadline-and-active-budget',
      repetition: 0,
      runId: activeRun.id,
      jobStates: ['failed', 'budget_exhausted'],
      elapsedMs: Date.now() - startedAt,
    });
  }, 120_000);

  it('replays ordered persisted events across a browser disconnect and Last-Event-ID reconnect', async () => {
    const startedAt = Date.now();
    const registry = new WorkflowDefinitionRegistry(createTestWorkflowDefinitions());
    const caseId = await createCase('F59 SSE case');
    const eventId = await createInboxEvent(caseId, 'F59 SSE case');
    const scheduler = runnerFor(registry);
    await scheduler.schedulePendingInbox(10);
    const run = await runByTrigger(eventId);
    await addTraceEvents(run.id, 3);

    const first = new SseStream(`${apiBase}/api/v1/runs/${run.id}/events`, operatorCookie);
    await first.open();
    expect(first.status).toBe(200);
    await first.waitFor((stream) => stream.events.length >= 3);
    first.close();
    const lastId = first.events[first.events.length - 1]?.id ?? 0;

    const workers = [0, 1, 2].map(() => runnerFor(registry));
    await Promise.all(workers.map((worker) => worker.runOnce()));
    const completed = await runByTrigger(eventId);
    expect(completed.status).toBe('completed');
    expect((await stepsFor(run.id)).map((step) => step.attempt_count)).toEqual([
      1, 1, 1,
    ]);

    const second = new SseStream(
      `${apiBase}/api/v1/runs/${run.id}/events`,
      operatorCookie,
      lastId,
    );
    await second.open();
    expect(second.status).toBe(200);
    await second.waitFor((stream) =>
      stream.events.some((event) => event.event === 'final'),
    );
    second.close();

    const combined = [...first.events, ...second.events];
    const ids = combined.map((event) => event.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (let index = 1; index < ids.length; index += 1) {
      expect(ids[index]!).toBeGreaterThan(ids[index - 1]!);
    }
    expect(combined.some((event) => event.event === 'final')).toBe(true);
    const page = RunEventsPageSchema.parse(
      (await requestJson(`/api/v1/runs/${run.id}/events/page?limit=200`, operatorCookie))
        .body,
    );
    expect(ids).toEqual(page.items.map((event) => event.id));
    const detail = RunDetailSchema.parse(
      (await requestJson(`/api/v1/runs/${run.id}`, operatorCookie)).body,
    );
    expect(detail.status).toBe('completed');
    expect(detail.steps.map((step) => step.stepKey)).toEqual(['alpha', 'beta', 'join']);
    recordEvidence({
      scenario: 'sse-last-event-id',
      repetition: 0,
      runId: run.id,
      lastEventId: lastId,
      attemptCounts: (await stepsFor(run.id)).map((step) => step.attempt_count),
      elapsedMs: Date.now() - startedAt,
    });
  }, 120_000);
});
