import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  canonicalizeEnterpriseCommandItem,
  CaseIntakeResponseSchema,
  EnterpriseCommandReceiptSchema,
  RoleSchema,
  parseEventEnvelope,
  type EnterpriseBaseExpectedVersion,
  type EnterpriseCommandReceipt,
  type EnterpriseCommandRequest,
  type EventEnvelope,
} from '@nexus/contracts';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { createIdentityUser } from '@nexus/db/repositories/identity';
import { hashPassword } from '@nexus/application/identity/passwords';
import {
  applyMigrations as applyEnterpriseMigrations,
  loadMigrations as loadEnterpriseMigrations,
} from '@nexus/enterprise-db/migrate';
import {
  INITIAL_ENTERPRISE_SANDBOX,
  seedEnterpriseSupply,
} from '@nexus/enterprise-db/seed';
import {
  DEAD_LETTER_QUEUE,
  ENTERPRISE_EVENT_EXCHANGE,
  NEXUS_EVENT_EXCHANGE,
} from '@nexus/messaging/topology';
import {
  connectTestBroker,
  pauseTestService,
  publishRaw,
  queueDepth,
  restartTestService,
  spawnTestApp,
  testBrokerEnv,
  testServicePort,
  unpauseTestService,
  waitFor,
  waitForTcp,
  waitForTestBroker,
  type SpawnedTestApp,
  type TestBroker,
} from '../helpers/faults.js';

const { Client: PgClient } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const apiEntry = path.join(root, 'apps/api/dist/main.js');
const workerEntry = path.join(root, 'apps/worker/dist/main.js');
const simulatorEntry = path.join(root, 'apps/enterprise-sim/dist/main.js');
const fixturesDirectory = path.join(root, 'fixtures/company');
const allowedOrigin = 'http://127.0.0.1:3000';
const testPassword = 'f58-fault-gate-password-only';
const SANDBOX_ID = INITIAL_ENTERPRISE_SANDBOX.id;
const CONSUMER_NAME = 'nexus.worker.events.v1';

const SUPPLIER_RHINE = '10000000-0000-4000-8000-000000000002';
const PRODUCT_MONITOR_27 = '20000000-0000-4000-8000-000000000001';
const AGREEMENT_RHINE_MONITOR = '40000000-0000-4000-8000-000000000002';
const SOURCE_PURCHASE_ORDER = '50000000-0000-4000-8000-000000000001';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:integration F58`);
  }
  return value;
}

function pgConfig(user: string, password: string): ConstructorParameters<typeof PgClient>[0] {
  return {
    host: requiredEnv('NEXUS_TEST_PG_HOST'),
    port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
    database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    user,
    password,
    application_name: 'f58-events-infrastructure-test',
    connectionTimeoutMillis: 5000,
  };
}

function nexusRuntimeEnv(
  role: 'api' | 'worker',
  password: string,
): Record<string, string> {
  const prefix = role === 'api' ? 'NEXUS_API' : 'NEXUS_WORKER';
  return {
    NEXUS_DB_HOST: requiredEnv('NEXUS_TEST_PG_HOST'),
    NEXUS_DB_PORT: requiredEnv('NEXUS_TEST_PG_PORT'),
    NEXUS_DB_NAME: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    [`${prefix}_DB_USER`]: requiredEnv(`NEXUS_TEST_${prefix}_USER`),
    [`${prefix}_DB_PASSWORD`]: password,
  };
}

function apiEnv(): Record<string, string> {
  return {
    ...nexusRuntimeEnv('api', requiredEnv('NEXUS_TEST_NEXUS_API_PASSWORD')),
    VALKEY_HOST: requiredEnv('NEXUS_TEST_VALKEY_HOST'),
    VALKEY_PORT: requiredEnv('NEXUS_TEST_VALKEY_PORT'),
    VALKEY_PASSWORD: requiredEnv('NEXUS_TEST_VALKEY_PASSWORD'),
    NEXUS_ALLOWED_ORIGINS: allowedOrigin,
    NEXUS_COOKIE_SECURE: 'false',
    ...testBrokerEnv(),
  };
}

function workerEnv(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    ...nexusRuntimeEnv('worker', requiredEnv('NEXUS_TEST_NEXUS_WORKER_PASSWORD')),
    ...testBrokerEnv(),
    NEXUS_OUTBOX_CLAIM_TIMEOUT_MS: '100',
    NEXUS_WORKFLOW_TEST_DEFINITION: '1',
    ...overrides,
  };
}

function simulatorEnv(): Record<string, string> {
  return {
    ENTERPRISE_DB_HOST: requiredEnv('NEXUS_TEST_PG_HOST'),
    ENTERPRISE_DB_PORT: requiredEnv('NEXUS_TEST_PG_PORT'),
    ENTERPRISE_DB_NAME: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    ENTERPRISE_APP_DB_USER: requiredEnv('NEXUS_TEST_ENTERPRISE_APP_USER'),
    ENTERPRISE_APP_DB_PASSWORD: requiredEnv('NEXUS_TEST_ENTERPRISE_APP_PASSWORD'),
    ENTERPRISE_SIM_READ_TOKEN: requiredEnv('NEXUS_TEST_ENTERPRISE_READ_TOKEN'),
    ENTERPRISE_SIM_COMMAND_TOKEN: requiredEnv('NEXUS_TEST_ENTERPRISE_COMMAND_TOKEN'),
    ...testBrokerEnv(),
  };
}

interface ApiSession {
  readonly cookie: string;
  readonly csrfToken: string;
}

interface ApiResponse {
  readonly status: number;
  readonly body: unknown;
}

interface EvidenceRecord {
  readonly scenario: string;
  readonly repetition: number;
  readonly acceptedCaseId?: string;
  readonly acceptedEventId?: string;
  readonly inboxId?: string;
  readonly runId?: string;
  readonly jobId?: string;
  readonly receiptId?: string;
  readonly receiptKey?: string;
  readonly deadLetterId?: string;
  readonly elapsedMs: number;
  readonly retryDelayMs?: number;
  readonly dlqDepthBefore?: number;
  readonly dlqDepthAfter?: number;
}

const evidence: EvidenceRecord[] = [];

function recordEvidence(record: EvidenceRecord): void {
  evidence.push(record);
  console.log(`F58_EVIDENCE ${JSON.stringify(record)}`);
}

let api: SpawnedTestApp;
let simulator: SpawnedTestApp;
let worker: SpawnedTestApp | null = null;
let broker: TestBroker;
let operator: ApiSession;
let admin: ApiSession;
let dbClient: Client;
let nexusMigrator: Client;
let enterpriseMigrator: Client;
let apiBase: string;
let simulatorBase: string;

async function dbAll<T>(sql: string, parameters: unknown[] = []): Promise<T[]> {
  const result = await dbClient.query(sql, parameters);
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

async function dbOneOrNull<T>(sql: string, parameters: unknown[] = []): Promise<T | null> {
  const rows = await dbAll<T>(sql, parameters);
  return rows[0] ?? null;
}

async function count(sql: string, parameters: unknown[] = []): Promise<number> {
  const row = await dbOne<{ count: number }>(sql, parameters);
  return row.count;
}

async function request(
  baseUrl: string,
  route: string,
  options: RequestInit = {},
): Promise<ApiResponse> {
  const response = await fetch(`${baseUrl}${route}`, options);
  const text = await response.text();
  let body: unknown;
  try {
    body = text === '' ? null : JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: response.status, body };
}

async function login(baseUrl: string, username: string): Promise<ApiSession> {
  const csrf = await request(baseUrl, '/api/v1/auth/csrf');
  expect(csrf.status).toBe(200);
  const challenge = (csrf.body as { csrfToken: string }).csrfToken;
  const response = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: {
      Origin: allowedOrigin,
      'X-CSRF-Token': challenge,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ username, password: testPassword }),
  });
  expect(response.status).toBe(200);
  const cookie = response.headers.getSetCookie?.()[0]?.split(';')[0] ?? '';
  const body = (await response.json()) as { csrfToken: string };
  return { cookie, csrfToken: body.csrfToken };
}

function intakeBody(
  sourceIdentity: string,
  title = 'F58 durable intake',
): {
  title: string;
  summary: string;
  source: { type: 'text'; identity: string; content: string };
} {
  return {
    title,
    summary: 'F58 fault-gate intake summary',
    source: { type: 'text', identity: sourceIdentity, content: 'F58 synthetic source content.' },
  };
}

async function intake(
  baseUrl: string,
  session: ApiSession,
  body: unknown,
  idempotencyKey: string | undefined,
): Promise<ApiResponse> {
  const headers: Record<string, string> = {
    Origin: allowedOrigin,
    Cookie: session.cookie,
    'X-CSRF-Token': session.csrfToken,
    'Content-Type': 'application/json',
  };
  if (idempotencyKey !== undefined) {
    headers['Idempotency-Key'] = idempotencyKey;
  }
  return request(baseUrl, '/api/v1/cases', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

function expectProblem(response: ApiResponse, status: number, code: string): void {
  expect(response.status).toBe(status);
  const body = response.body as { code?: unknown; requestId?: unknown };
  expect(body.code).toBe(code);
  expect(typeof body.requestId).toBe('string');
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

interface OutboxDbRow {
  id: string;
  sandbox_id: string;
  event_type: string;
  schema_version: number;
  producer: string;
  occurred_at: Date;
  correlation_id: string;
  causation_id: string | null;
  payload: Record<string, unknown>;
  status: string;
  attempt_count: number;
  next_attempt_at: Date;
  last_error: string | null;
  version: number;
}

interface InboxDbRow {
  id: string;
  event_id: string;
  event_type: string;
  producer: string;
  dispatch_state: string;
  envelope: Record<string, unknown>;
}

interface EnterpriseOutboxDbRow {
  id: string;
  event_type: string;
  status: string;
  payload: Record<string, unknown>;
}

interface RunDbRow {
  id: string;
  status: string;
}

interface JobDbRow {
  id: string;
  state: string;
}

interface DeadLetterDbRow {
  id: string;
  event_id: string;
  reason_code: string;
}

function envelopeFromOutbox(row: OutboxDbRow): EventEnvelope<unknown> {
  return parseEventEnvelope({
    eventId: row.id,
    eventType: row.event_type,
    schemaVersion: row.schema_version,
    occurredAt: new Date(row.occurred_at).toISOString(),
    sandboxId: row.sandbox_id,
    correlationId: row.correlation_id,
    causationId: row.causation_id,
    producer: row.producer,
    payload: row.payload,
  });
}

async function outboxRow(eventId: string): Promise<OutboxDbRow> {
  return dbOne<OutboxDbRow>('SELECT * FROM nexus.event_outbox WHERE id = $1', [eventId]);
}

async function waitForOutboxPublished(
  eventId: string,
  timeoutMs = 30_000,
): Promise<OutboxDbRow> {
  return waitFor(
    async () => {
      const row = await dbOneOrNull<OutboxDbRow>(
        'SELECT * FROM nexus.event_outbox WHERE id = $1',
        [eventId],
      );
      return row?.status === 'published' ? row : null;
    },
    { timeoutMs, intervalMs: 100 },
  );
}

async function waitForOutboxAttempt(
  eventId: string,
  timeoutMs = 45_000,
): Promise<OutboxDbRow> {
  return waitFor(
    async () => {
      const row = await dbOneOrNull<OutboxDbRow>(
        'SELECT * FROM nexus.event_outbox WHERE id = $1',
        [eventId],
      );
      return row && row.attempt_count >= 1 ? row : null;
    },
    { timeoutMs, intervalMs: 100 },
  );
}

async function waitForPendingOutboxAttempt(
  eventId: string,
  timeoutMs = 45_000,
): Promise<OutboxDbRow> {
  return waitFor(
    async () => {
      const row = await dbOneOrNull<OutboxDbRow>(
        'SELECT * FROM nexus.event_outbox WHERE id = $1',
        [eventId],
      );
      return row && row.attempt_count >= 1 && row.status === 'pending' ? row : null;
    },
    { timeoutMs, intervalMs: 100 },
  );
}

async function waitForInbox(eventId: string, timeoutMs = 30_000): Promise<InboxDbRow> {
  return waitFor(
    async () =>
      dbOneOrNull<InboxDbRow>(
        'SELECT id, event_id, event_type, producer, dispatch_state, envelope FROM nexus.event_inbox WHERE event_id = $1',
        [eventId],
      ),
    { timeoutMs, intervalMs: 100 },
  );
}

async function waitForScheduledInbox(
  eventId: string,
  timeoutMs = 30_000,
): Promise<InboxDbRow> {
  return waitFor(
    async () => {
      const row = await dbOneOrNull<InboxDbRow>(
        'SELECT id, event_id, event_type, producer, dispatch_state, envelope FROM nexus.event_inbox WHERE event_id = $1',
        [eventId],
      );
      return row?.dispatch_state === 'scheduled' ? row : null;
    },
    { timeoutMs, intervalMs: 100 },
  );
}

async function waitForRun(eventId: string, timeoutMs = 30_000): Promise<RunDbRow> {
  return waitFor(
    async () =>
      dbOneOrNull<RunDbRow>(
        'SELECT id, status FROM nexus.workflow_runs WHERE trigger_event_id = $1',
        [eventId],
      ),
    { timeoutMs, intervalMs: 100 },
  );
}

async function waitForJob(runId: string, timeoutMs = 30_000): Promise<JobDbRow> {
  return waitFor(
    async () =>
      dbOneOrNull<JobDbRow>(
        'SELECT id, state FROM nexus.workflow_jobs WHERE run_id = $1',
        [runId],
      ),
    { timeoutMs, intervalMs: 100 },
  );
}

async function waitForDeadLetters(
  eventIds: readonly string[],
  expected: number,
  timeoutMs = 20_000,
): Promise<DeadLetterDbRow[]> {
  return waitFor(
    async () => {
      const rows = await dbAll<DeadLetterDbRow>(
        'SELECT id, event_id, reason_code FROM nexus.dead_letters WHERE event_id = ANY($1::uuid[]) ORDER BY event_id',
        [eventIds],
      );
      return rows.length === expected ? rows : null;
    },
    { timeoutMs, intervalMs: 100 },
  );
}

async function waitForDlqDepth(minimum: number, timeoutMs = 20_000): Promise<number> {
  return waitFor(
    async () => {
      const depth = await queueDepth(broker, DEAD_LETTER_QUEUE);
      return depth >= minimum ? depth : null;
    },
    { timeoutMs, intervalMs: 100 },
  );
}

async function countInbox(eventId: string): Promise<number> {
  return count('SELECT count(*)::int AS count FROM nexus.event_inbox WHERE event_id = $1', [
    eventId,
  ]);
}

async function countRuns(eventId: string): Promise<number> {
  return count(
    'SELECT count(*)::int AS count FROM nexus.workflow_runs WHERE trigger_event_id = $1',
    [eventId],
  );
}

async function countJobs(eventId: string): Promise<number> {
  return count(
    `SELECT count(*)::int AS count
     FROM nexus.workflow_jobs j
     JOIN nexus.workflow_runs r ON r.sandbox_id = j.sandbox_id AND r.id = j.run_id
     WHERE r.trigger_event_id = $1`,
    [eventId],
  );
}

async function insertInboxRow(
  envelope: EventEnvelope<unknown>,
  dispatchState: 'pending' | 'dead',
): Promise<string> {
  const id = randomUUID();
  await dbClient.query(
    `INSERT INTO nexus.event_inbox
       (id, sandbox_id, consumer_name, event_id, event_type, producer,
        correlation_id, causation_id, occurred_at, envelope, dispatch_state,
        attempt_count, next_attempt_at, received_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11,
             0, clock_timestamp(), clock_timestamp(), clock_timestamp())`,
    [
      id,
      envelope.sandboxId,
      CONSUMER_NAME,
      envelope.eventId,
      envelope.eventType,
      envelope.producer,
      envelope.correlationId,
      envelope.causationId,
      new Date(envelope.occurredAt),
      JSON.stringify(envelope),
      dispatchState,
    ],
  );
  return id;
}

async function insertDeadLetter(envelope: EventEnvelope<unknown>): Promise<string> {
  const id = randomUUID();
  await dbClient.query(
    `INSERT INTO nexus.dead_letters
       (id, sandbox_id, consumer_name, event_id, event_type, exchange, routing_key,
        producer, message_id, body_sha256, body_bytes, reason_code, reason_detail, created_at)
     VALUES ($1, $2, $3, $4, $5, 'nexus.events', $5, $6, $8, $7, 100,
             'SCHEMA_INVALID', 'deterministic poison payload used by the F58 gate',
             clock_timestamp())`,
    [
      id,
      envelope.sandboxId,
      CONSUMER_NAME,
      envelope.eventId,
      envelope.eventType,
      envelope.producer,
      createHash('sha256')
        .update(JSON.stringify(envelope))
        .update(randomUUID())
        .digest('hex'),
      envelope.eventId,
    ],
  );
  return id;
}

async function startWorker(overrides: Record<string, string> = {}): Promise<void> {
  if (worker) {
    return;
  }
  worker = spawnTestApp(workerEntry, workerEnv(overrides));
  await worker.waitForOutput(/NEXUS_WORKER_READY/);
}

async function stopWorker(): Promise<void> {
  if (!worker) {
    return;
  }
  const current = worker;
  worker = null;
  await current.stop();
}

function planHashFor(seed: string): string {
  return createHash('sha256').update(seed, 'utf8').digest('hex');
}

function itemHashFor(
  payloadTemplate: EnterpriseCommandRequest['payloadTemplate'],
  baseExpectedVersions: readonly EnterpriseBaseExpectedVersion[],
): string {
  return createHash('sha256')
    .update(
      canonicalizeEnterpriseCommandItem({
        payloadTemplate,
        baseExpectedVersions,
      }),
      'utf8',
    )
    .digest('hex');
}

interface BaseSpec {
  readonly supplierIds?: readonly string[];
  readonly sourcePurchaseOrderId?: string;
  readonly agreementIds?: readonly string[];
  readonly productIds?: readonly string[];
}

async function baseVersions(spec: BaseSpec): Promise<EnterpriseBaseExpectedVersion[]> {
  const versions: EnterpriseBaseExpectedVersion[] = [];
  for (const supplierId of spec.supplierIds ?? []) {
    const row = await dbOne<{ reference: string; version: number }>(
      'SELECT reference, version FROM enterprise.suppliers WHERE sandbox_id = $1 AND id = $2',
      [SANDBOX_ID, supplierId],
    );
    versions.push({
      system: 'enterprise',
      type: 'supplier',
      id: supplierId,
      reference: row.reference,
      version: row.version,
    });
  }
  if (spec.sourcePurchaseOrderId) {
    const row = await dbOne<{ reference: string; version: number }>(
      'SELECT reference, version FROM enterprise.purchase_orders WHERE sandbox_id = $1 AND id = $2',
      [SANDBOX_ID, spec.sourcePurchaseOrderId],
    );
    versions.push({
      system: 'enterprise',
      type: 'purchase_order',
      id: spec.sourcePurchaseOrderId,
      reference: row.reference,
      version: row.version,
    });
  }
  for (const agreementId of spec.agreementIds ?? []) {
    const row = await dbOne<{ reference: string; version: number }>(
      'SELECT reference, version FROM enterprise.agreements WHERE sandbox_id = $1 AND id = $2',
      [SANDBOX_ID, agreementId],
    );
    versions.push({
      system: 'enterprise',
      type: 'agreement',
      id: agreementId,
      reference: row.reference,
      version: row.version,
    });
  }
  for (const productId of spec.productIds ?? []) {
    const row = await dbOne<{ sku: string; version: number }>(
      'SELECT sku, version FROM enterprise.products WHERE sandbox_id = $1 AND id = $2',
      [SANDBOX_ID, productId],
    );
    versions.push({
      system: 'enterprise',
      type: 'product',
      id: productId,
      reference: row.sku,
      version: row.version,
    });
    const inventory = await dbOne<{ version: number }>(
      'SELECT version FROM enterprise.inventory WHERE sandbox_id = $1 AND product_id = $2',
      [SANDBOX_ID, productId],
    );
    versions.push({
      system: 'enterprise',
      type: 'inventory',
      id: productId,
      reference: null,
      version: inventory.version,
    });
  }
  return versions;
}

function createOrderPayload(): EnterpriseCommandRequest['payloadTemplate'] {
  return {
    kind: 'enterprise.create_purchase_order',
    supplierId: SUPPLIER_RHINE,
    sourcePurchaseOrderId: SOURCE_PURCHASE_ORDER,
    lines: [
      {
        productId: PRODUCT_MONITOR_27,
        quantity: 5,
        agreementId: AGREEMENT_RHINE_MONITOR,
        unitPriceMinor: '17900',
        arrivalAt: '2026-11-04T09:00:00Z',
      },
    ],
    expediteChargeMinor: '0',
  };
}

async function postCommand(
  body: EnterpriseCommandRequest,
): Promise<EnterpriseCommandReceipt> {
  const response = await fetch(
    `${simulatorBase}/v1/commands/${body.payloadTemplate.kind}`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${requiredEnv('NEXUS_TEST_ENTERPRISE_COMMAND_TOKEN')}`,
        'x-nexus-sandbox-id': SANDBOX_ID,
        'x-correlation-id': `f58-${randomUUID()}`,
      },
      body: JSON.stringify(body),
    },
  );
  expect(response.status).toBe(200);
  return EnterpriseCommandReceiptSchema.parse(await response.json());
}

async function adminRetry(
  session: ApiSession,
  failureId: string,
): Promise<ApiResponse> {
  return request(apiBase, `/api/v1/admin/failures/${failureId}/retry`, {
    method: 'POST',
    headers: {
      Origin: allowedOrigin,
      Cookie: session.cookie,
      'X-CSRF-Token': session.csrfToken,
      'Content-Type': 'application/json',
      'Idempotency-Key': randomUUID(),
    },
    body: '{}',
  });
}

beforeAll(async () => {
  dbClient = new PgClient(
    pgConfig(
      requiredEnv('NEXUS_TEST_SUPERUSER_USER'),
      requiredEnv('NEXUS_TEST_SUPERUSER_PASSWORD'),
    ),
  );
  await dbClient.connect();
  nexusMigrator = new PgClient(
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
  await nexusMigrator.connect();
  await enterpriseMigrator.connect();
  await applyMigrations(nexusMigrator, {
    schema: 'nexus',
    migrations: loadMigrations(path.join(root, 'packages/db/migrations')),
  });
  await applyEnterpriseMigrations(enterpriseMigrator, {
    schema: 'enterprise',
    migrations: loadEnterpriseMigrations(
      path.join(root, 'packages/enterprise-db/migrations'),
    ),
  });
  await seedEnterpriseSupply(enterpriseMigrator, { fixturesDirectory });
  await seedIdentity();
  broker = await connectTestBroker();
  api = spawnTestApp(apiEntry, apiEnv());
  const apiPort = await api.waitForOutput(/NEXUS_API_READY port=(\d+)/);
  apiBase = `http://127.0.0.1:${apiPort[1]}`;
  simulator = spawnTestApp(simulatorEntry, simulatorEnv());
  const simulatorPort = await simulator.waitForOutput(/ENTERPRISE_SIM_READY port=(\d+)/);
  simulatorBase = `http://127.0.0.1:${simulatorPort[1]}`;
  operator = await login(apiBase, 'operator');
  admin = await login(apiBase, 'finance.admin');
}, 180_000);

afterAll(async () => {
  const evidenceFile = path.join(process.cwd(), 'agent-memory', '.f58-evidence.json');
  mkdirSync(path.dirname(evidenceFile), { recursive: true });
  writeFileSync(
    evidenceFile,
    JSON.stringify({ capturedAt: new Date().toISOString(), evidence }, null, 2),
  );
  console.log(`F58_EVIDENCE_SUMMARY ${JSON.stringify(evidence)}`);
  console.log(`F58_EVIDENCE_FILE ${evidenceFile}`);
  await stopWorker();
  await simulator?.stop();
  await api?.stop();
  await broker?.close();
  await dbClient?.end();
  await nexusMigrator?.end();
  await enterpriseMigrator?.end();
});

describe('F58 event and infrastructure recovery gate', () => {
  it('reclaims a publish confirmed before the outbox mark three times', async () => {
    for (let repetition = 0; repetition < 3; repetition += 1) {
      const startedAt = Date.now();
      await stopWorker();
      const body = intakeBody(
        `f58-publisher-${randomUUID()}`,
        `F58 publisher crash ${repetition}`,
      );
      const acceptedResponse = await intake(
        apiBase,
        operator,
        body,
        `f58-publisher-key-${randomUUID()}`,
      );
      expect(acceptedResponse.status).toBe(202);
      const accepted = CaseIntakeResponseSchema.parse(acceptedResponse.body);
      const outbox = await outboxRow(accepted.eventId);
      const envelope = envelopeFromOutbox(outbox);

      // The broker confirmed this publish, then the publisher died before its
      // terminal outbox update. A later claim republishes the same event ID.
      await publishRaw(
        broker,
        NEXUS_EVENT_EXCHANGE,
        envelope.eventType,
        envelope,
        envelope.eventId,
      );
      await dbClient.query(
        `UPDATE nexus.event_outbox
         SET status = 'publishing',
             attempt_count = 1,
             version = version + 1,
             updated_at = clock_timestamp() - interval '5 seconds'
         WHERE id = $1`,
        [accepted.eventId],
      );

      await startWorker();
      const published = await waitForOutboxPublished(accepted.eventId);
      expect(published.status).toBe('published');
      const inbox = await waitForScheduledInbox(accepted.eventId);
      const run = await waitForRun(accepted.eventId);
      const job = await waitForJob(run.id);
      expect(inbox.dispatch_state).toBe('scheduled');
      expect(inbox.event_id).toBe(accepted.eventId);
      expect(await countInbox(accepted.eventId)).toBe(1);
      expect(await countRuns(accepted.eventId)).toBe(1);
      expect(await countJobs(accepted.eventId)).toBe(1);

      await publishRaw(
        broker,
        NEXUS_EVENT_EXCHANGE,
        envelope.eventType,
        envelope,
        envelope.eventId,
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await countInbox(accepted.eventId)).toBe(1);
      expect(await countRuns(accepted.eventId)).toBe(1);
      expect(await countJobs(accepted.eventId)).toBe(1);

      recordEvidence({
        scenario: 'publisher-confirm-before-mark',
        repetition,
        acceptedCaseId: accepted.case.id,
        acceptedEventId: accepted.eventId,
        inboxId: inbox.id,
        runId: run.id,
        jobId: job.id,
        elapsedMs: Date.now() - startedAt,
      });
    }
  }, 120_000);

  it('deduplicates a redelivery after the inbox commit before acknowledgement three times', async () => {
    for (let repetition = 0; repetition < 3; repetition += 1) {
      const startedAt = Date.now();
      await stopWorker();
      const body = intakeBody(
        `f58-consumer-${randomUUID()}`,
        `F58 consumer crash ${repetition}`,
      );
      const acceptedResponse = await intake(
        apiBase,
        operator,
        body,
        `f58-consumer-key-${randomUUID()}`,
      );
      expect(acceptedResponse.status).toBe(202);
      const accepted = CaseIntakeResponseSchema.parse(acceptedResponse.body);
      const outbox = await outboxRow(accepted.eventId);
      const envelope = envelopeFromOutbox(outbox);

      // The consumer committed the inbox row and died before the ack. The
      // broker redelivers the same event ID after restart.
      const inboxId = await insertInboxRow(envelope, 'pending');
      await publishRaw(
        broker,
        NEXUS_EVENT_EXCHANGE,
        envelope.eventType,
        envelope,
        envelope.eventId,
      );
      await startWorker();
      const inbox = await waitForScheduledInbox(accepted.eventId);
      const run = await waitForRun(accepted.eventId);
      const job = await waitForJob(run.id);
      expect(inbox.id).toBe(inboxId);
      expect(inbox.dispatch_state).toBe('scheduled');
      expect(await countInbox(accepted.eventId)).toBe(1);
      expect(await countRuns(accepted.eventId)).toBe(1);
      expect(await countJobs(accepted.eventId)).toBe(1);

      await publishRaw(
        broker,
        NEXUS_EVENT_EXCHANGE,
        envelope.eventType,
        envelope,
        envelope.eventId,
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await countInbox(accepted.eventId)).toBe(1);
      expect(await countRuns(accepted.eventId)).toBe(1);
      expect(await countJobs(accepted.eventId)).toBe(1);

      recordEvidence({
        scenario: 'inbox-commit-before-ack',
        repetition,
        acceptedCaseId: accepted.case.id,
        acceptedEventId: accepted.eventId,
        inboxId,
        runId: run.id,
        jobId: job.id,
        elapsedMs: Date.now() - startedAt,
      });
    }
  }, 120_000);

  it('retains accepted input across a broker outage and resumes with the bounded retry schedule', async () => {
    await startWorker();
    for (let repetition = 0; repetition < 3; repetition += 1) {
      const startedAt = Date.now();
      await broker.close().catch(() => undefined);
      pauseTestService('rabbitmq');
      let accepted: ReturnType<typeof CaseIntakeResponseSchema.parse>;
      let retryDelayMs: number | undefined;
      try {
        const body = intakeBody(
          `f58-outage-${randomUUID()}`,
          `F58 broker outage ${repetition}`,
        );
        const acceptedResponse = await intake(
          apiBase,
          operator,
          body,
          `f58-outage-key-${randomUUID()}`,
        );
        expect(acceptedResponse.status).toBe(202);
        accepted = CaseIntakeResponseSchema.parse(acceptedResponse.body);

        const attempted = await waitForOutboxAttempt(accepted.eventId);
        expect(['pending', 'publishing']).toContain(attempted.status);
        expect(attempted.attempt_count).toBeGreaterThanOrEqual(1);
        if (repetition === 0) {
          // Let the paused broker fail one confirm so the persisted bounded
          // retry schedule itself is observable, not only the claim count.
          const pendingAttempt = await waitForPendingOutboxAttempt(
            accepted.eventId,
            45_000,
          );
          expect(pendingAttempt.last_error).toBe('PUBLISH_FAILED');
          const now = await dbOne<{ now: Date }>('SELECT clock_timestamp() AS now');
          retryDelayMs =
            new Date(pendingAttempt.next_attempt_at).getTime() -
            new Date(now.now).getTime();
          expect(retryDelayMs).toBeLessThanOrEqual(31_000);
          expect(retryDelayMs).toBeGreaterThanOrEqual(0);
        } else if (attempted.status === 'pending') {
          const now = await dbOne<{ now: Date }>('SELECT clock_timestamp() AS now');
          retryDelayMs =
            new Date(attempted.next_attempt_at).getTime() -
            new Date(now.now).getTime();
          expect(retryDelayMs).toBeLessThanOrEqual(31_000);
          expect(retryDelayMs).toBeGreaterThanOrEqual(0);
        }
        expect(await countInbox(accepted.eventId)).toBe(0);
        expect(await countRuns(accepted.eventId)).toBe(0);
        expect(worker?.child.exitCode ?? null).toBeNull();
      } finally {
        unpauseTestService('rabbitmq');
        broker = await waitForTestBroker(90_000);
      }
      await waitForOutboxPublished(accepted.eventId, 90_000);
      const inbox = await waitForScheduledInbox(accepted.eventId, 60_000);
      const run = await waitForRun(accepted.eventId, 60_000);
      const job = await waitForJob(run.id, 60_000);
      expect(inbox.dispatch_state).toBe('scheduled');
      expect(await countInbox(accepted.eventId)).toBe(1);
      expect(await countRuns(accepted.eventId)).toBe(1);
      expect(await countJobs(accepted.eventId)).toBe(1);

      recordEvidence({
        scenario: 'broker-outage-restart',
        repetition,
        acceptedCaseId: accepted.case.id,
        acceptedEventId: accepted.eventId,
        inboxId: inbox.id,
        runId: run.id,
        jobId: job.id,
        ...(retryDelayMs === undefined ? {} : { retryDelayMs }),
        elapsedMs: Date.now() - startedAt,
      });
    }
  }, 300_000);

  it('fails mutation admission closed while Valkey is paused and recovers', async () => {
    await startWorker();
    const startedAt = Date.now();
    const sourceIdentity = `f58-cache-${randomUUID()}`;
    const title = 'F58 cache outage';
    const body = intakeBody(sourceIdentity, title);
    const before = {
      cases: await count('SELECT count(*)::int AS count FROM nexus.cases WHERE title = $1', [
        title,
      ]),
      outbox: await count(
        "SELECT count(*)::int AS count FROM nexus.event_outbox WHERE payload->>'title' = $1",
        [title],
      ),
      ingress: await count(
        'SELECT count(*)::int AS count FROM nexus.ingress_keys WHERE source_identity = $1',
        [`text:${sourceIdentity}`],
      ),
    };

    pauseTestService('valkey');
    try {
      const me = await request(apiBase, '/api/v1/auth/me', {
        headers: { Cookie: operator.cookie },
      });
      expect(me.status).toBe(200);
      expectProblem(
        await intake(apiBase, operator, body, `f58-cache-key-${randomUUID()}`),
        503,
        'DEPENDENCY_UNAVAILABLE',
      );
    } finally {
      unpauseTestService('valkey');
      await waitForTcp(
        requiredEnv('NEXUS_TEST_VALKEY_HOST'),
        Number(requiredEnv('NEXUS_TEST_VALKEY_PORT')),
        30_000,
      );
    }

    expect(
      await count('SELECT count(*)::int AS count FROM nexus.cases WHERE title = $1', [
        title,
      ]),
    ).toBe(before.cases);
    expect(
      await count(
        "SELECT count(*)::int AS count FROM nexus.event_outbox WHERE payload->>'title' = $1",
        [title],
      ),
    ).toBe(before.outbox);
    expect(
      await count(
        'SELECT count(*)::int AS count FROM nexus.ingress_keys WHERE source_identity = $1',
        [`text:${sourceIdentity}`],
      ),
    ).toBe(before.ingress);

    let accepted: ReturnType<typeof CaseIntakeResponseSchema.parse> | null = null;
    const deadline = Date.now() + 30_000;
    while (accepted === null && Date.now() < deadline) {
      const response = await intake(
        apiBase,
        operator,
        body,
        `f58-cache-key-${randomUUID()}`,
      );
      if (response.status === 202) {
        accepted = CaseIntakeResponseSchema.parse(response.body);
      } else {
        expect(response.status).toBe(503);
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    if (accepted === null) {
      throw new Error('Intake did not recover after the Valkey outage');
    }
    const inbox = await waitForScheduledInbox(accepted.eventId);
    const run = await waitForRun(accepted.eventId);
    const job = await waitForJob(run.id);
    expect(inbox.dispatch_state).toBe('scheduled');
    expect(await countInbox(accepted.eventId)).toBe(1);
    expect(await countRuns(accepted.eventId)).toBe(1);
    expect(await countJobs(accepted.eventId)).toBe(1);
    recordEvidence({
      scenario: 'cache-outage-fail-closed',
      repetition: 0,
      acceptedCaseId: accepted.case.id,
      acceptedEventId: accepted.eventId,
      inboxId: inbox.id,
      runId: run.id,
      jobId: job.id,
      elapsedMs: Date.now() - startedAt,
    });
  }, 120_000);

  it('keeps malformed and mismatched events in the DLQ across a broker restart', async () => {
    await startWorker();
    const startedAt = Date.now();
    const schemaPoisonId = randomUUID();
    const schemaPoison = {
      eventId: schemaPoisonId,
      eventType: 'nexus.case.created.v1',
      schemaVersion: 1,
      occurredAt: new Date().toISOString(),
      sandboxId: SANDBOX_ID,
      correlationId: 'f58-poison-schema',
      causationId: null,
      producer: 'api',
      payload: { caseId: randomUUID() },
    };
    const versionPoisonId = randomUUID();
    const versionPoison = {
      ...schemaPoison,
      eventId: versionPoisonId,
      schemaVersion: 2,
      correlationId: 'f58-poison-version',
    };
    const exchangePoisonId = randomUUID();
    const exchangePoison = {
      eventId: exchangePoisonId,
      eventType: 'enterprise.inventory.changed.v1',
      schemaVersion: 1,
      occurredAt: new Date().toISOString(),
      sandboxId: SANDBOX_ID,
      correlationId: 'f58-poison-exchange',
      causationId: null,
      producer: 'enterprise-sim',
      payload: {},
    };

    await publishRaw(
      broker,
      NEXUS_EVENT_EXCHANGE,
      'nexus.case.created.v1',
      schemaPoison,
      schemaPoisonId,
    );
    await publishRaw(
      broker,
      NEXUS_EVENT_EXCHANGE,
      'nexus.case.created.v1',
      versionPoison,
      versionPoisonId,
    );
    await publishRaw(
      broker,
      NEXUS_EVENT_EXCHANGE,
      exchangePoison.eventType,
      exchangePoison,
      exchangePoisonId,
    );

    const dead = await waitForDeadLetters(
      [schemaPoisonId, versionPoisonId, exchangePoisonId],
      3,
    );
    const byEvent = new Map(dead.map((row) => [row.event_id, row.reason_code]));
    expect(byEvent.get(schemaPoisonId)).toBe('SCHEMA_INVALID');
    expect(byEvent.get(versionPoisonId)).toBe('SCHEMA_INVALID');
    expect(byEvent.get(exchangePoisonId)).toBe('EXCHANGE_MISMATCH');
    for (const eventId of [schemaPoisonId, versionPoisonId, exchangePoisonId]) {
      expect(await countInbox(eventId)).toBe(0);
      expect(await countRuns(eventId)).toBe(0);
    }
    const dlqBefore = await waitForDlqDepth(3);
    expect(dlqBefore).toBeGreaterThanOrEqual(3);

    await broker.close().catch(() => undefined);
    restartTestService('rabbitmq');
    const restartedPort = testServicePort('rabbitmq', 5672);
    process.env['NEXUS_TEST_RABBIT_PORT'] = String(restartedPort);
    // A broker restart may re-publish the ephemeral host port. The worker is
    // restarted with the current mapping just as an operator would after an
    // infrastructure change; all business state stays in PostgreSQL.
    await stopWorker();
    await startWorker();
    broker = await waitForTestBroker(90_000);
    await simulator.stop();
    simulator = spawnTestApp(simulatorEntry, simulatorEnv());
    const restartedSimulatorPort = await simulator.waitForOutput(
      /ENTERPRISE_SIM_READY port=(\d+)/,
    );
    simulatorBase = `http://127.0.0.1:${restartedSimulatorPort[1]}`;
    const dlqAfter = await waitForDlqDepth(dlqBefore);
    expect(dlqAfter).toBe(dlqBefore);
    const deadAfter = await dbAll<DeadLetterDbRow>(
      'SELECT id, event_id, reason_code FROM nexus.dead_letters WHERE event_id = ANY($1::uuid[]) ORDER BY event_id',
      [[schemaPoisonId, versionPoisonId, exchangePoisonId]],
    );
    expect(deadAfter).toHaveLength(3);
    for (const eventId of [schemaPoisonId, versionPoisonId, exchangePoisonId]) {
      expect(await countInbox(eventId)).toBe(0);
    }

    // The consumer and publisher are usable again after the restart.
    const probe = intakeBody(`f58-poison-probe-${randomUUID()}`, 'F58 post-DLQ probe');
    const probeResponse = await intake(
      apiBase,
      operator,
      probe,
      `f58-poison-probe-key-${randomUUID()}`,
    );
    expect(probeResponse.status).toBe(202);
    const probeAccepted = CaseIntakeResponseSchema.parse(probeResponse.body);
    const probeInbox = await waitForScheduledInbox(probeAccepted.eventId, 60_000);

    recordEvidence({
      scenario: 'dlq-persistence',
      repetition: 0,
      acceptedEventId: probeAccepted.eventId,
      inboxId: probeInbox.id,
      elapsedMs: Date.now() - startedAt,
      dlqDepthBefore: dlqBefore,
      dlqDepthAfter: dlqAfter,
    });
  }, 240_000);

  it('retries a dead-lettered accepted event through the admin route without a duplicate job', async () => {
    await stopWorker();
    const startedAt = Date.now();
    const body = intakeBody(`f58-retry-${randomUUID()}`, 'F58 admin retry');
    const acceptedResponse = await intake(
      apiBase,
      operator,
      body,
      `f58-retry-key-${randomUUID()}`,
    );
    expect(acceptedResponse.status).toBe(202);
    const accepted = CaseIntakeResponseSchema.parse(acceptedResponse.body);
    const outbox = await outboxRow(accepted.eventId);
    const envelope = envelopeFromOutbox(outbox);
    const inboxId = await insertInboxRow(envelope, 'dead');
    const deadLetterId = await insertDeadLetter(envelope);

    const retried = await adminRetry(admin, deadLetterId);
    expect(retried.status).toBe(201);
    expect(retried.body).toMatchObject({
      failureId: deadLetterId,
      action: 'retried',
      eventId: accepted.eventId,
    });
    const pending = await dbOne<{ dispatch_state: string }>(
      'SELECT dispatch_state FROM nexus.event_inbox WHERE id = $1',
      [inboxId],
    );
    expect(pending.dispatch_state).toBe('pending');

    await startWorker();
    const inbox = await waitForScheduledInbox(accepted.eventId);
    const run = await waitForRun(accepted.eventId);
    const job = await waitForJob(run.id);
    expect(inbox.id).toBe(inboxId);
    expect(inbox.dispatch_state).toBe('scheduled');
    expect(await countInbox(accepted.eventId)).toBe(1);
    expect(await countRuns(accepted.eventId)).toBe(1);
    expect(await countJobs(accepted.eventId)).toBe(1);

    const second = await adminRetry(admin, deadLetterId);
    expect(second.status).toBe(201);
    expect(second.body).toMatchObject({ action: 'already_retried' });
    expect(await countInbox(accepted.eventId)).toBe(1);
    expect(await countRuns(accepted.eventId)).toBe(1);
    expect(await countJobs(accepted.eventId)).toBe(1);
    const audit = await count(
      `SELECT count(*)::int AS count FROM nexus.audit_events
       WHERE action = 'admin.failure.retry' AND target_id = $1`,
      [deadLetterId],
    );
    expect(audit).toBe(1);

    recordEvidence({
      scenario: 'admin-dead-letter-retry',
      repetition: 0,
      acceptedCaseId: accepted.case.id,
      acceptedEventId: accepted.eventId,
      inboxId,
      runId: run.id,
      jobId: job.id,
      deadLetterId,
      elapsedMs: Date.now() - startedAt,
    });
  }, 120_000);

  it('preserves one receipt and event identity under duplicate enterprise delivery three times', async () => {
    await startWorker();
    for (let repetition = 0; repetition < 3; repetition += 1) {
      const startedAt = Date.now();
      const revisionId = randomUUID();
      const itemId = randomUUID();
      const payload = createOrderPayload();
      const bases = await baseVersions({
        supplierIds: [SUPPLIER_RHINE],
        sourcePurchaseOrderId: SOURCE_PURCHASE_ORDER,
        agreementIds: [AGREEMENT_RHINE_MONITOR],
        productIds: [PRODUCT_MONITOR_27],
      });
      const now = Date.now();
      const command: EnterpriseCommandRequest = {
        sandboxId: SANDBOX_ID,
        actionRevisionId: revisionId,
        itemId,
        planHash: planHashFor(`f58-plan:${revisionId}`),
        itemHash: itemHashFor(payload, bases),
        baseExpectedVersions: bases,
        payloadTemplate: payload,
        priorReceiptKeys: [],
        executeBefore: new Date(now + 10_000).toISOString(),
        authorizationValidUntil: new Date(now + 20_000).toISOString(),
      };
      const receipt = await postCommand(command);
      expect(receipt.status).toBe('succeeded');
      expect(receipt.actionRevisionId).toBe(revisionId);
      expect(receipt.itemId).toBe(itemId);

      const event = await waitFor(
        async () =>
          dbOneOrNull<EnterpriseOutboxDbRow>(
            'SELECT id, event_type, status, payload FROM enterprise.event_outbox WHERE origin_action_revision_id = $1',
            [revisionId],
          ),
        { timeoutMs: 15_000, intervalMs: 100 },
      );
      expect(event.event_type).toBe('enterprise.inventory.changed.v1');
      const inbox = await waitForInbox(event.id, 30_000);
      expect(inbox.producer).toBe('enterprise-sim');
      expect(inbox.dispatch_state).toBe('pending');

      const envelope = parseEventEnvelope(inbox.envelope);
      await publishRaw(
        broker,
        ENTERPRISE_EVENT_EXCHANGE,
        envelope.eventType,
        envelope,
        envelope.eventId,
      );
      await publishRaw(
        broker,
        ENTERPRISE_EVENT_EXCHANGE,
        envelope.eventType,
        envelope,
        envelope.eventId,
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await countInbox(event.id)).toBe(1);

      recordEvidence({
        scenario: 'enterprise-receipt-identity',
        repetition,
        acceptedEventId: event.id,
        inboxId: inbox.id,
        receiptId: receipt.id,
        receiptKey: receipt.idempotencyKey,
        elapsedMs: Date.now() - startedAt,
      });
    }
  }, 120_000);
});
