import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Client, PoolConfig } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  MemoryCandidateResponseSchema,
  MemoryEntrySchema,
  MemoryFeedbackResponseSchema,
  MemorySearchResponseSchema,
  KnowledgeSearchResponseSchema,
  RoleSchema,
  type MemoryEntry,
} from '@nexus/contracts';
import { HistoricalCaseImportService } from '@nexus/application/memory/historical';
import { hashPassword } from '@nexus/application/identity/passwords';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createIdentityUser } from '@nexus/db/repositories/identity';
import { createMemoryStore } from '@nexus/db/repositories/memory';

const { Client: PgClient } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const apiEntry = path.join(root, 'apps/api/dist/main.js');
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_SANDBOX_ID = '00000000-0000-4000-8000-000000000002';
const allowedOrigin = 'http://127.0.0.1:3000';
const testPassword = 'f45-test-password-only';
const POLICY_PATH = 'fixtures/knowledge/northstar-v1.md';
const PRODUCT_ID = '20000000-0000-4000-8000-000000000001';
const SUPPLIER_ID = '10000000-0000-4000-8000-000000000001';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:integration F45`);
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
    application_name: 'f45-memory-test',
    connectionTimeoutMillis: 5000,
  };
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

interface Session {
  readonly cookie: string;
  readonly csrfToken: string;
}

interface SpawnedApi {
  readonly baseUrl: string;
  stop(): Promise<void>;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startApi(): Promise<SpawnedApi> {
  if (!existsSync(apiEntry)) {
    throw new Error('Compiled API is missing; run pnpm build first');
  }
  const child: ChildProcess = spawn(process.execPath, [apiEntry], {
    cwd: root,
    env: {
      ...process.env,
      PORT: '0',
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
      NEXUS_BLOB_ROOT: path.join(tmpdir(), 'nexus-f45-unused-blobs'),
      NEXUS_RABBIT_PASSWORD: '',
      RABBITMQ_DEFAULT_PASS: '',
    },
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
    await delay(50);
  }
  if (baseUrl === '') {
    child.kill('SIGKILL');
    throw new Error(`API did not become ready. stderr: ${stderr}`);
  }
  return {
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
  const responseText = await response.text();
  if (response.status !== 200) {
    throw new Error(`Login ${username} failed: ${response.status} ${responseText}`);
  }
  const cookie = response.headers.getSetCookie?.()[0]?.split(';')[0] ?? '';
  const body = JSON.parse(responseText) as { csrfToken: string };
  return { cookie, csrfToken: body.csrfToken };
}

let superuser: Client;
let migrator: Client;
let api: SpawnedApi;
let operator: Session;
let admin: Session;
let viewer: Session;

async function dbAll<T>(text: string, values: unknown[] = []): Promise<T[]> {
  const result = await superuser.query(text, values);
  return result.rows as T[];
}

async function dbOne<T>(text: string, values: unknown[] = []): Promise<T> {
  const rows = await dbAll<T>(text, values);
  if (!rows[0]) {
    throw new Error('Expected one database row');
  }
  return rows[0];
}

async function seedIdentity(): Promise<void> {
  await superuser.query(
    'TRUNCATE TABLE nexus.sessions, nexus.user_roles, nexus.users CASCADE',
  );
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

interface CallOptions {
  readonly session: Session;
  readonly method: 'GET' | 'POST' | 'PATCH';
  readonly url: string;
  readonly body?: unknown;
  readonly ifMatch?: number;
  readonly idempotencyKey?: string;
}

async function call(options: CallOptions): Promise<Response> {
  const headers: Record<string, string> = {
    Cookie: options.session.cookie,
    Origin: allowedOrigin,
    'X-CSRF-Token': options.session.csrfToken,
  };
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (options.ifMatch !== undefined) {
    headers['If-Match'] = String(options.ifMatch);
  }
  if (options.idempotencyKey !== undefined) {
    headers['Idempotency-Key'] = options.idempotencyKey;
  }
  return fetch(`${api.baseUrl}${options.url}`, {
    method: options.method,
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
}

async function createCandidate(
  session: Session,
  caseId: string,
): Promise<MemoryEntry> {
  const response = await call({
    session,
    method: 'POST',
    url: `/api/v1/cases/${caseId}/memory-candidate`,
    idempotencyKey: randomUUID(),
  });
  const text = await response.text();
  expect(response.status, text).toBe(201);
  return MemoryCandidateResponseSchema.parse(JSON.parse(text)).entry;
}

async function editSummary(
  session: Session,
  entry: MemoryEntry,
  summary: string,
): Promise<MemoryEntry> {
  const response = await call({
    session,
    method: 'PATCH',
    url: `/api/v1/memory/${entry.id}`,
    ifMatch: entry.version,
    body: {
      summary,
      applicability: entry.currentRevision?.applicability ?? {
        productIds: [],
        supplierIds: [],
      },
    },
  });
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return MemoryEntrySchema.parse(JSON.parse(text));
}

async function approve(
  session: Session,
  entry: MemoryEntry,
): Promise<MemoryEntry> {
  const response = await call({
    session,
    method: 'POST',
    url: `/api/v1/memory/${entry.id}/approve`,
    ifMatch: entry.version,
    body: { reviewDueDays: 180 },
  });
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return MemoryEntrySchema.parse(JSON.parse(text));
}

async function searchMemory(
  session: Session,
  query: string,
): Promise<ReturnType<typeof MemorySearchResponseSchema.parse>> {
  const response = await call({
    session,
    method: 'POST',
    url: '/api/v1/memory/search',
    body: { query, limit: 5 },
  });
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return MemorySearchResponseSchema.parse(JSON.parse(text));
}

async function searchKnowledge(
  session: Session,
  query: string,
  kind?: 'policy' | 'informational' | 'memory',
): Promise<ReturnType<typeof KnowledgeSearchResponseSchema.parse>> {
  const response = await call({
    session,
    method: 'POST',
    url: '/api/v1/knowledge/search',
    body: { query, limit: 6, ...(kind === undefined ? {} : { kind }) },
  });
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return KnowledgeSearchResponseSchema.parse(JSON.parse(text));
}

async function seedClosedCase(input: {
  readonly marker: string;
  readonly status?: 'resolved' | 'escalated' | 'cancelled';
}): Promise<{ caseId: string; evidenceId: string }> {
  const caseId = randomUUID();
  const evidenceId = randomUUID();
  const facts = {
    artifact: 'f45_calculation_snapshot',
    marker: input.marker,
    outcome: input.status ?? 'resolved',
  };
  await superuser.query(
    `INSERT INTO nexus.cases (
       id, sandbox_id, title, summary, status, version, terminal_reason,
       created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, 1, 'f45_test_closed', clock_timestamp(),
               clock_timestamp())`,
    [
      caseId,
      SANDBOX_ID,
      `F45 closed case ${input.marker}`,
      `A reviewed resolution exists for ${input.marker}.`,
      input.status ?? 'resolved',
    ],
  );
  await superuser.query(
    `INSERT INTO nexus.case_entity_links (
       id, sandbox_id, case_id, system, entity_type, entity_id,
       entity_version, created_at
     ) VALUES
       ($1, $2, $3, 'enterprise', 'product', $4, 4, clock_timestamp()),
       ($5, $2, $3, 'enterprise', 'supplier', $6, 6, clock_timestamp())`,
    [randomUUID(), SANDBOX_ID, caseId, PRODUCT_ID, randomUUID(), SUPPLIER_ID],
  );
  await superuser.query(
    `INSERT INTO nexus.evidence (
       id, sandbox_id, case_id, kind, source_status, source_system,
       source_type, source_id, source_version, source_sandbox_id,
       content_hash, locator, captured_facts, missing_reason, captured_at
     ) VALUES ($1, $2, $3, 'calculation', 'available', 'nexus',
               'calculation', $4, 1, $2, $5, NULL, $6::jsonb, NULL,
               clock_timestamp())`,
    [
      evidenceId,
      SANDBOX_ID,
      caseId,
      randomUUID(),
      sha256(JSON.stringify(facts)),
      JSON.stringify(facts),
    ],
  );
  return { caseId, evidenceId };
}

async function seedForeignMemory(marker: string): Promise<string> {
  const caseId = randomUUID();
  const entryId = randomUUID();
  const revisionId = randomUUID();
  const evidenceId = randomUUID();
  await superuser.query(
    `INSERT INTO nexus.sandboxes
       (id, name, status, business_effective_at, version, created_at, updated_at)
     VALUES ($1, 'F45 other sandbox', 'active', '2026-11-02T09:00:00Z', 1,
             clock_timestamp(), clock_timestamp())
     ON CONFLICT (id) DO NOTHING`,
    [OTHER_SANDBOX_ID],
  );
  await superuser.query(
    `INSERT INTO nexus.cases (
       id, sandbox_id, title, summary, status, version, terminal_reason,
       created_at, updated_at
     ) VALUES ($1, $2, 'Foreign memory case', NULL, 'resolved', 1,
               'foreign', clock_timestamp(), clock_timestamp())`,
    [caseId, OTHER_SANDBOX_ID],
  );
  await superuser.query(
    `INSERT INTO nexus.evidence (
       id, sandbox_id, case_id, kind, source_status, source_system,
       source_type, source_id, source_version, source_sandbox_id,
       content_hash, locator, captured_facts, missing_reason, captured_at
     ) VALUES ($1, $2, $3, 'calculation', 'available', 'nexus',
               'calculation', $4, 1, $2, $5, NULL, $6::jsonb, NULL,
               clock_timestamp())`,
    [
      evidenceId,
      OTHER_SANDBOX_ID,
      caseId,
      randomUUID(),
      sha256(marker),
      JSON.stringify({ marker }),
    ],
  );
  await superuser.query(
    `INSERT INTO nexus.memory_entries (
       id, sandbox_id, case_id, state, current_revision_id, review_due_at,
       approved_at, approved_by_id, revoked_at, revoked_reason, version,
       created_at, updated_at
     ) VALUES ($1, $2, $3, 'approved', NULL, clock_timestamp() + interval '30 days',
             clock_timestamp(), 'foreign-reviewer', NULL, NULL, 1,
             clock_timestamp(), clock_timestamp())`,
    [entryId, OTHER_SANDBOX_ID, caseId],
  );
  await superuser.query(
    `INSERT INTO nexus.memory_revisions (
       id, sandbox_id, entry_id, revision_number, summary, applicability,
       outcome, source_case_version, source_hash, authored_by_kind,
       authored_by_id, created_at
     ) VALUES ($1, $2, $3, 1, $4, '{"productIds":[],"supplierIds":[]}'::jsonb,
               'resolved', 1, $5, 'human', 'foreign-author', clock_timestamp())`,
    [revisionId, OTHER_SANDBOX_ID, entryId, `Foreign experience ${marker}`, sha256(marker)],
  );
  await superuser.query(
    `UPDATE nexus.memory_entries SET current_revision_id = $1 WHERE id = $2`,
    [revisionId, entryId],
  );
  await superuser.query(
    `INSERT INTO nexus.memory_evidence (
       id, sandbox_id, entry_id, revision_id, evidence_id, relation, created_at
     ) VALUES ($1, $2, $3, $4, $5, 'case_evidence', clock_timestamp())`,
    [randomUUID(), OTHER_SANDBOX_ID, entryId, revisionId, evidenceId],
  );
  return entryId;
}

async function ingestPolicy(): Promise<void> {
  const ingestResponse = await call({
    session: admin,
    method: 'POST',
    url: '/api/v1/knowledge',
    body: { kind: 'policy', policyId: 'northstar-v1', path: POLICY_PATH },
  });
  const ingestText = await ingestResponse.text();
  expect(ingestResponse.status, ingestText).toBe(201);
  const document = JSON.parse(ingestText) as { document: { id: string } };
  const publishResponse = await call({
    session: admin,
    method: 'POST',
    url: `/api/v1/knowledge/${document.document.id}/publish`,
  });
  const publishText = await publishResponse.text();
  expect(publishResponse.status, publishText).toBe(200);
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
  await seedIdentity();
  await superuser.query(
    `INSERT INTO nexus.sandboxes
       (id, name, status, business_effective_at, version, created_at, updated_at)
     VALUES ($1, 'F45 sandbox', 'active', '2026-11-02T09:00:00Z', 1,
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
  api = await startApi();
  operator = await login(api.baseUrl, 'operator');
  admin = await login(api.baseUrl, 'finance.admin');
  viewer = await login(api.baseUrl, 'ops.approver');
}, 120_000);

afterAll(async () => {
  await api?.stop();
  await migrator?.end();
  await superuser?.end();
});

beforeEach(async () => {
  await superuser.query(
    `TRUNCATE TABLE
       nexus.memory_feedback,
       nexus.memory_evidence,
       nexus.memory_revisions,
       nexus.memory_entries,
       nexus.knowledge_chunks,
       nexus.knowledge_versions,
       nexus.knowledge_documents,
       nexus.knowledge_retrieval_state,
       nexus.action_revision_evidence,
       nexus.approval_decisions,
       nexus.action_executions,
       nexus.action_revisions,
       nexus.action_proposals,
       nexus.workflow_runs,
       nexus.evidence,
       nexus.case_entity_links,
       nexus.audit_events,
       nexus.event_outbox,
       nexus.sequence_counters,
       nexus.cases
     CASCADE`,
  );
});

describe('F45 reviewed operational memory', () => {
  it('builds one deterministic candidate and keeps it out of retrieval until approval', async () => {
    const marker = 'quokkacandidatetoken';
    const seeded = await seedClosedCase({ marker });
    const candidate = await createCandidate(operator, seeded.caseId);
    expect(candidate.state).toBe('candidate');
    expect(candidate.provenance.evidenceIds).toEqual([seeded.evidenceId]);
    expect(candidate.currentRevision?.summary).toContain(marker);
    expect(candidate.currentRevision?.applicability.productIds).toEqual([PRODUCT_ID]);
    expect(candidate.currentRevision?.applicability.supplierIds).toEqual([SUPPLIER_ID]);

    const repeated = await createCandidate(operator, seeded.caseId);
    expect(repeated.id).toBe(candidate.id);
    const entryCount = await dbOne<{ count: string }>(
      'SELECT count(*)::text AS count FROM nexus.memory_entries',
    );
    expect(entryCount.count).toBe('1');

    const memory = await searchMemory(operator, marker);
    expect(memory.noEvidence).toBe(true);
    expect(memory.items).toEqual([]);
    const knowledge = await searchKnowledge(operator, marker);
    expect(knowledge.noEvidence).toBe(true);
    const selfApproval = await call({
      session: operator,
      method: 'POST',
      url: `/api/v1/memory/${candidate.id}/approve`,
      ifMatch: candidate.version,
      body: { reviewDueDays: 180 },
    });
    expect(selfApproval.status).toBe(403);
    const modelCalls = await dbOne<{ count: string }>(
      'SELECT count(*)::text AS count FROM nexus.model_calls',
    );
    expect(modelCalls.count).toBe('0');
  });

  it('replays a candidate idempotency key and rejects reuse for another case', async () => {
    const firstCase = await seedClosedCase({ marker: 'quokkaidempotentone' });
    const secondCase = await seedClosedCase({ marker: 'quokkaidempotenttwo' });
    const key = randomUUID();
    const first = await call({
      session: operator,
      method: 'POST',
      url: `/api/v1/cases/${firstCase.caseId}/memory-candidate`,
      idempotencyKey: key,
    });
    expect(first.status).toBe(201);
    const firstBody = MemoryCandidateResponseSchema.parse(await first.json());
    const replay = await call({
      session: operator,
      method: 'POST',
      url: `/api/v1/cases/${firstCase.caseId}/memory-candidate`,
      idempotencyKey: key,
    });
    expect(replay.status).toBe(201);
    expect(MemoryCandidateResponseSchema.parse(await replay.json()).entry.id).toBe(firstBody.entry.id);
    const mismatch = await call({
      session: operator,
      method: 'POST',
      url: `/api/v1/cases/${secondCase.caseId}/memory-candidate`,
      idempotencyKey: key,
    });
    expect(mismatch.status).toBe(409);
  });

  it('requires a distinct reviewer and exposes approved provenance and citations', async () => {
    const marker = 'quokkaapprovedtoken';
    const seeded = await seedClosedCase({ marker });
    const candidate = await createCandidate(operator, seeded.caseId);
    const edited = await editSummary(
      operator,
      candidate,
      `# Approved experience\n\nUse the alternative supplier review for ${marker}.`,
    );
    expect(edited.state).toBe('candidate');

    const selfApproval = await call({
      session: operator,
      method: 'POST',
      url: `/api/v1/memory/${edited.id}/approve`,
      ifMatch: edited.version,
      body: { reviewDueDays: 180 },
    });
    expect(selfApproval.status).toBe(403);

    const approved = await approve(admin, edited);
    expect(approved.state).toBe('approved');
    expect(approved.approvedById).not.toBe(operator.cookie);
    expect(approved.provenance.caseId).toBe(seeded.caseId);
    expect(approved.provenance.evidenceIds).toEqual([seeded.evidenceId]);
    expect(approved.reviewDueAt).not.toBeNull();

    const retrieved = await searchMemory(operator, marker);
    expect(retrieved.noEvidence).toBe(false);
    expect(retrieved.items).toHaveLength(1);
    expect(retrieved.items[0]?.summary).toContain(marker);
    expect(retrieved.items[0]?.authority).toBe('historical_experience');
    expect(retrieved.items[0]?.sourceCaseId).toBe(seeded.caseId);
    expect(retrieved.items[0]?.sourceCaseVersion).toBe(1);
    expect(retrieved.items[0]?.evidenceIds).toEqual([seeded.evidenceId]);

    const projection = await dbOne<{ document_id: string }>(
      `SELECT v.document_id
       FROM nexus.knowledge_versions v
       WHERE v.sandbox_id = $1 AND v.source_kind = 'memory_revision'
       ORDER BY v.created_at DESC LIMIT 1`,
      [SANDBOX_ID],
    );
    expect(projection.document_id).toBe(approved.id);

    const publishResponse = await call({
      session: admin,
      method: 'POST',
      url: `/api/v1/knowledge/${projection.document_id}/publish`,
    });
    expect(publishResponse.status).toBe(409);
    const revokeResponse = await call({
      session: admin,
      method: 'POST',
      url: `/api/v1/knowledge/${projection.document_id}/revoke`,
      body: { reason: 'must stay read-only' },
    });
    expect(revokeResponse.status).toBe(409);
    const derivedIngest = await call({
      session: admin,
      method: 'POST',
      url: '/api/v1/knowledge',
      body: { kind: 'memory', path: `memory/${approved.id}` },
    });
    expect(derivedIngest.status).toBe(400);

    const knowledge = await searchKnowledge(operator, marker, 'memory');
    expect(knowledge.noEvidence).toBe(false);
    expect(knowledge.chunks[0]?.text).toContain(marker);
  });

  it('excludes expired, revoked and reopened memory from retrieval and storage projections', async () => {
    const marker = 'quokkaexpiredtoken';
    const seeded = await seedClosedCase({ marker });
    const candidate = await createCandidate(operator, seeded.caseId);
    const edited = await editSummary(
      operator,
      candidate,
      `Expired experience ${marker} remains historical only.`,
    );
    const approved = await approve(admin, edited);
    expect((await searchMemory(operator, marker)).noEvidence).toBe(false);

    await superuser.query(
      `UPDATE nexus.memory_entries
       SET review_due_at = clock_timestamp() - interval '1 day'
       WHERE id = $1`,
      [approved.id],
    );
    const expiredSearch = await searchMemory(operator, marker);
    expect(expiredSearch.noEvidence).toBe(true);
    const expiredGet = await call({
      session: viewer,
      method: 'GET',
      url: `/api/v1/memory/${approved.id}`,
    });
    expect(expiredGet.status).toBe(200);
    const current = MemoryEntrySchema.parse(await expiredGet.json());
    expect(current.state).toBe('expired');
    const expiredKnowledge = await searchKnowledge(operator, marker, 'memory');
    expect(expiredKnowledge.noEvidence).toBe(true);

    const revokeResponse = await call({
      session: admin,
      method: 'POST',
      url: `/api/v1/memory/${approved.id}/revoke`,
      ifMatch: current.version,
      body: { reason: 'Review found stale context' },
    });
    const revokeText = await revokeResponse.text();
    expect(revokeResponse.status, revokeText).toBe(200);
    expect(MemoryEntrySchema.parse(JSON.parse(revokeText)).state).toBe('revoked');
    expect((await searchMemory(operator, marker)).noEvidence).toBe(true);
    expect((await searchKnowledge(operator, marker, 'memory')).noEvidence).toBe(true);
    expect(
      await dbOne<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM nexus.knowledge_versions
         WHERE sandbox_id = $1 AND document_id = $2 AND state = 'published'`,
        [SANDBOX_ID, approved.id],
      ),
    ).toEqual({ count: '0' });

    const secondMarker = 'quokkareopentoken';
    const second = await seedClosedCase({ marker: secondMarker });
    const secondCandidate = await createCandidate(operator, second.caseId);
    const secondEdited = await editSummary(
      operator,
      secondCandidate,
      `Reopen experience ${secondMarker}.`,
    );
    const secondApproved = await approve(admin, secondEdited);
    const reopenResponse = await call({
      session: admin,
      method: 'POST',
      url: `/api/v1/memory/${secondApproved.id}/reopen`,
      ifMatch: secondApproved.version,
      body: { reason: 'Underlying case reopened' },
    });
    const reopenText = await reopenResponse.text();
    expect(reopenResponse.status, reopenText).toBe(200);
    expect(MemoryEntrySchema.parse(JSON.parse(reopenText)).state).toBe('candidate');
    expect((await searchMemory(operator, secondMarker)).noEvidence).toBe(true);
    expect((await searchKnowledge(operator, secondMarker, 'memory')).noEvidence).toBe(true);
  });

  it('filters memory by sandbox and requires an exact scoped entry read', async () => {
    const marker = 'quokkaforeignmemorytoken';
    const foreignEntryId = await seedForeignMemory(marker);
    const response = await call({
      session: viewer,
      method: 'GET',
      url: `/api/v1/memory/${foreignEntryId}`,
    });
    expect(response.status).toBe(404);
    const searched = await searchMemory(operator, marker);
    expect(searched.noEvidence).toBe(true);
    const list = await call({
      session: viewer,
      method: 'GET',
      url: `/api/v1/cases/${randomUUID()}/memory`,
    });
    expect(list.status).toBe(404);
  });

  it('keeps current policy authoritative when memory conflicts', async () => {
    const marker = 'quokkathresholdtoken';
    await ingestPolicy();
    const before = await dbOne<{ version: string }>(
      `SELECT v.id AS version
       FROM nexus.knowledge_versions v
       JOIN nexus.knowledge_documents d
         ON d.sandbox_id = v.sandbox_id AND d.id = v.document_id
       WHERE d.kind = 'policy' AND v.state = 'published'
       ORDER BY v.created_at DESC LIMIT 1`,
    );

    const seeded = await seedClosedCase({ marker });
    const candidate = await createCandidate(operator, seeded.caseId);
    const edited = await editSummary(
      operator,
      candidate,
      `Experience claims the finance threshold is EUR 1000.00 ${marker}.`,
    );
    const approved = await approve(admin, edited);

    const memory = await searchMemory(operator, marker);
    expect(memory.items[0]?.summary).toContain('EUR 1000.00');
    expect(memory.items[0]?.authority).toBe('historical_experience');

    const policy = await searchKnowledge(
      operator,
      'cumulative additional procurement approval threshold',
    );
    expect(policy.noEvidence).toBe(false);
    expect(policy.chunks.some((chunk) => chunk.text.includes('EUR 500.00'))).toBe(true);
    const after = await dbOne<{ version: string }>(
      `SELECT v.id AS version
       FROM nexus.knowledge_versions v
       JOIN nexus.knowledge_documents d
         ON d.sandbox_id = v.sandbox_id AND d.id = v.document_id
       WHERE d.kind = 'policy' AND v.state = 'published'
       ORDER BY v.created_at DESC LIMIT 1`,
    );
    expect(after.version).toBe(before.version);
    expect(approved.state).toBe('approved');
    expect(await dbOne<{ count: string }>(
      'SELECT count(*)::text AS count FROM nexus.model_calls',
    )).toEqual({ count: '0' });
  });

  it('returns edited claims to review and keeps feedback out of configuration', async () => {
    const marker = 'quokkaeditedtoken';
    const seeded = await seedClosedCase({ marker });
    const candidate = await createCandidate(operator, seeded.caseId);
    const edited = await editSummary(
      operator,
      candidate,
      `First reviewed experience ${marker}.`,
    );
    const approved = await approve(admin, edited);
    expect((await searchMemory(operator, marker)).noEvidence).toBe(false);

    const changed = await editSummary(
      operator,
      approved,
      `Unverified edited claim ${marker} requires new review.`,
    );
    expect(changed.state).toBe('candidate');
    expect((await searchMemory(operator, marker)).noEvidence).toBe(true);
    expect((await searchKnowledge(operator, marker, 'memory')).noEvidence).toBe(true);

    const reapproved = await approve(admin, changed);
    expect(reapproved.state).toBe('approved');
    const retrieved = await searchMemory(operator, marker);
    expect(retrieved.items[0]?.summary).toContain('Unverified edited claim');

    const feedbackResponse = await call({
      session: operator,
      method: 'POST',
      url: `/api/v1/memory/${reapproved.id}/feedback`,
      body: { rating: 'helpful', comment: 'Useful prior context, not current stock.' },
    });
    const feedbackText = await feedbackResponse.text();
    expect(feedbackResponse.status, feedbackText).toBe(200);
    expect(MemoryFeedbackResponseSchema.parse(JSON.parse(feedbackText)).rating).toBe('helpful');
    const after = await dbOne<{ state: string; summary: string }>(
      `SELECT e.state, r.summary
       FROM nexus.memory_entries e
       JOIN nexus.memory_revisions r
         ON r.sandbox_id = e.sandbox_id AND r.id = e.current_revision_id
       WHERE e.id = $1`,
      [reapproved.id],
    );
    expect(after.state).toBe('approved');
    expect(after.summary).toContain('Unverified edited claim');
    expect(await dbOne<{ count: string }>(
      `SELECT count(*)::text AS count
       FROM nexus.knowledge_documents
       WHERE sandbox_id = $1 AND kind = 'policy'`,
      [SANDBOX_ID],
    )).toEqual({ count: '0' });
    expect(await dbOne<{ count: string }>(
      `SELECT count(*)::text AS count
       FROM nexus.model_calls`,
    )).toEqual({ count: '0' });
  });

  it('imports twelve synthetic historical cases without workflow or approval receipts', async () => {
    const raw = JSON.parse(
      readFileSync(path.join(root, 'fixtures/company/historical-cases.json'), 'utf8'),
    ) as unknown;
    const pool = createNexusPool('api', {
      NEXUS_DB_HOST: requiredEnv('NEXUS_TEST_PG_HOST'),
      NEXUS_DB_PORT: requiredEnv('NEXUS_TEST_PG_PORT'),
      NEXUS_DB_NAME: requiredEnv('NEXUS_TEST_PG_DATABASE'),
      NEXUS_API_DB_USER: requiredEnv('NEXUS_TEST_NEXUS_API_USER'),
      NEXUS_API_DB_PASSWORD: requiredEnv('NEXUS_TEST_NEXUS_API_PASSWORD'),
    });
    try {
      const importer = new HistoricalCaseImportService(createMemoryStore(createNexusDb(pool)));
      const first = await importer.import(raw);
      expect(first).toEqual({ inserted: 12, existing: 0 });
      const second = await importer.import(raw);
      expect(second).toEqual({ inserted: 0, existing: 12 });
    } finally {
      await pool.end();
    }
    const counts = await dbOne<{
      cases: string;
      evidence: string;
      links: string;
      runs: string;
      proposals: string;
    }>(
      `SELECT
         (SELECT count(*)::text FROM nexus.cases
           WHERE id::text LIKE '70000000-%') AS cases,
         (SELECT count(*)::text FROM nexus.evidence e
           JOIN nexus.cases c ON c.sandbox_id = e.sandbox_id AND c.id = e.case_id
           WHERE c.id::text LIKE '70000000-%') AS evidence,
         (SELECT count(*)::text FROM nexus.case_entity_links l
           JOIN nexus.cases c ON c.sandbox_id = l.sandbox_id AND c.id = l.case_id
           WHERE c.id::text LIKE '70000000-%') AS links,
         (SELECT count(*)::text FROM nexus.workflow_runs r
           JOIN nexus.cases c ON c.sandbox_id = r.sandbox_id AND c.id = r.case_id
           WHERE c.id::text LIKE '70000000-%') AS runs,
         (SELECT count(*)::text FROM nexus.action_proposals p
           JOIN nexus.cases c ON c.sandbox_id = p.sandbox_id AND c.id = p.case_id
           WHERE c.id::text LIKE '70000000-%') AS proposals`,
    );
    expect(counts.cases).toBe('12');
    expect(counts.evidence).toBe('12');
    expect(Number(counts.links)).toBeGreaterThanOrEqual(12);
    expect(counts.runs).toBe('0');
    expect(counts.proposals).toBe('0');
  });
});
