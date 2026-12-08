import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page, type Request } from '@playwright/test';
import pg from 'pg';
import type { Client } from 'pg';
import { RoleSchema, type Role } from '@nexus/contracts';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { createIdentityUser } from '@nexus/db/repositories/identity';
import { createAssistantStore } from '@nexus/db/repositories/assistant';
import { createDashboardStore } from '@nexus/db/repositories/dashboard';
import { createModelCallLedger } from '@nexus/db/repositories/model-calls';
import { AssistantService } from '@nexus/application/assistant/service';
import {
  DashboardBriefingProcessor,
  type BriefingGenerator,
} from '@nexus/application/dashboard/briefing';
import { buildModelRevision } from '@nexus/application/admin/model-config';
import { hashPassword } from '@nexus/application/identity/passwords';
import { RunModelCaps } from '@nexus/ai/budgets';
import { loadGatewayLimits } from '@nexus/ai/router';
import { loadPricingSnapshot } from '@nexus/ai/openrouter';
import { loadReplayManifest } from '@nexus/ai/replay';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import { PinnedWorkerGateway } from '../../apps/worker/src/model-runtime.js';
import {
  AdmittedBriefingGenerator,
  LiveBriefingGenerator,
} from '../../apps/worker/src/dashboard.module.js';

const { Client: PgClient } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const CASE_ID = 'f87c0000-0000-4000-8000-000000000001';
const EVIDENCE_ID = 'f87e0000-0000-4000-8000-000000000001';
const testPassword = 'f87-e2e-password-only';
const webPort = requiredEnv('NEXUS_E2E_PORT');
const webOrigin = `http://127.0.0.1:${webPort}`;
const LIVE_REVISION = 'models-live-f87-e2e';
const QUESTION = `Summarize the evidence ${EVIDENCE_ID}.`;

const USERS = [
  { username: 'f87.operator', displayName: 'F87 Operator', roles: ['operator', 'viewer'] },
  { username: 'f87.viewer', displayName: 'F87 Viewer', roles: ['viewer'] },
] as const;

const EXTERNAL_REQUESTS: string[] = [];
const pricingSnapshot = JSON.parse(
  JSON.stringify(loadPricingSnapshot(path.join(root, 'config/pricing.snapshot.json'))),
) as ReturnType<typeof loadPricingSnapshot>;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:e2e F87`);
  }
  return value;
}

function trackExternal(request: Request): void {
  const url = new URL(request.url());
  if (
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    url.hostname !== '127.0.0.1' &&
    url.hostname !== 'localhost'
  ) {
    EXTERNAL_REQUESTS.push(request.url());
  }
}

async function signIn(page: Page, username: string): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(testPassword);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(`${webOrigin}/`);
  await expect(page.getByTestId('account-name')).toBeVisible();
}

function json(response: ServerResponse, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(200, {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(body)),
  });
  response.end(body);
}

let providerRequests = 0;

function fakeProvider(request: IncomingMessage, response: ServerResponse): void {
  let raw = '';
  request.on('data', (chunk: Buffer) => {
    raw += chunk.toString('utf8');
  });
  request.on('end', () => {
    providerRequests += 1;
    const body = JSON.parse(raw) as Record<string, unknown>;
    const schemaName = (
      (body['response_format'] as { json_schema?: { name?: string } } | undefined)
        ?.json_schema?.name
    );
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
        : {
            answer: 'The available evidence supports this answer.',
            abstained: false,
            citations: [{ evidenceId: EVIDENCE_ID, label: 'Case evidence' }],
            suggestedAction: null,
          };
    json(response, {
      id: `fake-f87-e2e-${providerRequests}`,
      choices: [{ message: { content: JSON.stringify(output) } }],
      usage: { prompt_tokens: 30, completion_tokens: 10, cost: 0.000002 },
    });
  });
}

let superuser: Client;
let seedPool: ReturnType<typeof createNexusPool> | null = null;
let workerPool: ReturnType<typeof createNexusPool> | null = null;
let server: ReturnType<typeof createServer>;
let gateway: PinnedWorkerGateway;
let previousKey: string | undefined;
let previousBaseUrl: string | undefined;

async function seedUsers(): Promise<void> {
  seedPool = createNexusPool('api', {
    NEXUS_DB_HOST: requiredEnv('NEXUS_TEST_PG_HOST'),
    NEXUS_DB_PORT: requiredEnv('NEXUS_TEST_PG_PORT'),
    NEXUS_DB_NAME: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    NEXUS_API_DB_USER: requiredEnv('NEXUS_TEST_NEXUS_API_USER'),
    NEXUS_API_DB_PASSWORD: requiredEnv('NEXUS_TEST_NEXUS_API_PASSWORD'),
  });
  const db = createNexusDb(seedPool);
  for (const user of USERS) {
    const roles: Role[] = RoleSchema.array().parse(user.roles);
    await createIdentityUser(db, {
      username: user.username,
      displayName: user.displayName,
      roles,
      password: await hashPassword(testPassword),
    });
  }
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
               true, clock_timestamp(), 'f87-e2e', 'f87-e2e', NULL,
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
  await superuser.query(
    `INSERT INTO nexus.model_runtime_signals (
       sandbox_id, worker_available, key_configured, live_ready,
       config_revision, config_hash, detail, observed_at
     ) VALUES ($1, true, true, true, $2, $3, '{}'::jsonb, clock_timestamp())
     ON CONFLICT (sandbox_id) DO UPDATE SET
       worker_available = true, key_configured = true, live_ready = true,
       config_revision = EXCLUDED.config_revision,
       config_hash = EXCLUDED.config_hash, detail = '{}'::jsonb,
       observed_at = clock_timestamp()`,
    [SANDBOX_ID, LIVE_REVISION, configHash],
  );
}

async function seedData(): Promise<void> {
  await superuser.query(
    `TRUNCATE TABLE
       nexus.assistant_run_events, nexus.assistant_messages,
       nexus.assistant_runs, nexus.assistant_conversations,
       nexus.dashboard_briefings, nexus.operation_admissions,
       nexus.budget_accounts, nexus.model_calls,
       nexus.model_config_validations, nexus.model_runtime_signals,
       nexus.evidence, nexus.cases
     CASCADE`,
  );
  await superuser.query(
    `INSERT INTO nexus.sandboxes
       (id, name, status, business_effective_at, version, created_at, updated_at)
     VALUES ($1, 'F87 E2E sandbox', 'active', clock_timestamp(), 1,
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
  await superuser.query(
    `INSERT INTO nexus.cases (
       id, sandbox_id, title, summary, status, version, terminal_reason, origin,
       created_at, updated_at
     ) VALUES ($1, $2, 'F87 browser case', 'A F87 browser case.', 'resolved', 1,
               'f87', 'runtime', clock_timestamp(), clock_timestamp())`,
    [CASE_ID, SANDBOX_ID],
  );
  await superuser.query(
    `INSERT INTO nexus.evidence (
       id, sandbox_id, case_id, kind, source_status, source_system, source_type,
       source_id, source_version, source_sandbox_id, content_hash, locator,
       captured_facts, missing_reason, captured_at
     ) VALUES ($1, $2, $3, 'enterprise_snapshot', 'available', 'enterprise',
               'supplier', '30000000-0000-4000-8000-0000000000e7', 1, $2, $4,
               NULL, '{"reference":"SUP-F87-E2E"}'::jsonb, NULL,
               clock_timestamp())`,
    [EVIDENCE_ID, SANDBOX_ID, CASE_ID, createHash('sha256').update('f87-e2e-evidence').digest('hex')],
  );
  await seedLiveValidation();
}

function assistantRuntime(): AssistantService {
  return new AssistantService(createAssistantStore(createNexusDb(workerPool!)));
}

async function processAssistant(): Promise<void> {
  const processed = await assistantRuntime().processNext(() => gateway);
  if (!processed) {
    throw new Error('No assistant run was claimed');
  }
}

function briefingGenerator(): BriefingGenerator {
  return new AdmittedBriefingGenerator(
    new LiveBriefingGenerator(() => gateway),
  );
}

async function processBriefing(): Promise<void> {
  const processor = new DashboardBriefingProcessor(
    createDashboardStore(createNexusDb(workerPool!)),
  );
  const processed = await processor.processNext(briefingGenerator());
  if (!processed) {
    throw new Error('No briefing was claimed');
  }
}

test.beforeAll(async () => {
  superuser = new PgClient({
    host: requiredEnv('NEXUS_TEST_PG_HOST'),
    port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
    database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    user: requiredEnv('NEXUS_TEST_SUPERUSER_USER'),
    password: requiredEnv('NEXUS_TEST_SUPERUSER_PASSWORD'),
    connectionTimeoutMillis: 5000,
  });
  await superuser.connect();
  const migrator = new PgClient({
    host: requiredEnv('NEXUS_TEST_PG_HOST'),
    port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
    database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    user: requiredEnv('NEXUS_TEST_NEXUS_MIGRATOR_USER'),
    password: requiredEnv('NEXUS_TEST_NEXUS_MIGRATOR_PASSWORD'),
    connectionTimeoutMillis: 5000,
  });
  await migrator.connect();
  try {
    await applyMigrations(migrator, {
      schema: 'nexus',
      migrations: loadMigrations(path.join(root, 'packages/db/migrations')),
    });
  } finally {
    await migrator.end();
  }
  await seedUsers();
  await seedData();

  server = createServer(fakeProvider);
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  const address = server.address() as AddressInfo;
  previousKey = process.env['OPENROUTER_API_KEY'];
  previousBaseUrl = process.env['OPENROUTER_BASE_URL'];
  process.env['OPENROUTER_API_KEY'] = 'f87-e2e-key';
  process.env['OPENROUTER_BASE_URL'] = `http://127.0.0.1:${address.port}/api/v1`;

  workerPool = createNexusPool('worker', {
    NEXUS_DB_HOST: requiredEnv('NEXUS_TEST_PG_HOST'),
    NEXUS_DB_PORT: requiredEnv('NEXUS_TEST_PG_PORT'),
    NEXUS_DB_NAME: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    NEXUS_WORKER_DB_USER: requiredEnv('NEXUS_TEST_NEXUS_WORKER_USER'),
    NEXUS_WORKER_DB_PASSWORD: requiredEnv('NEXUS_TEST_NEXUS_WORKER_PASSWORD'),
  });
  gateway = new PinnedWorkerGateway(createNexusDb(workerPool), {
    limits: loadGatewayLimits(path.resolve('config/limits.json')),
    ledger: createModelCallLedger(createNexusDb(workerPool)),
    replay: loadReplayManifest(
      path.resolve('fixtures/replay/v1/manifest.json'),
    ).adapter,
    caps: new RunModelCaps({
      maxPhysicalAttempts: 2,
      maxToolRounds: 1,
      maxToolCalls: 3,
    }),
  });
});

test.afterAll(async () => {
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
  await seedPool?.end();
  await superuser?.end();
});

test.beforeEach(async () => {
  await superuser.query(
    `UPDATE nexus.model_runtime_signals
     SET observed_at = clock_timestamp(), worker_available = true,
         key_configured = true, live_ready = true
     WHERE sandbox_id = $1`,
    [SANDBOX_ID],
  );
});

test('operator authorizes a live assistant run in the browser and the persisted answer is visible', async ({
  page,
}) => {
  EXTERNAL_REQUESTS.length = 0;
  providerRequests = 0;
  page.on('request', trackExternal);
  await signIn(page, 'f87.operator');
  await page.goto(`/cases/${CASE_ID}`);
  await expect(page.getByTestId('case-workbench')).toBeVisible();
  await page.getByTestId('assistant-toggle').click();
  await page.getByTestId('assistant-question').fill(QUESTION);

  await page.getByTestId('execution-mode-live').check();
  await expect(page.getByTestId('execution-consent')).toBeVisible();
  await expect(page.getByTestId('assistant-ask')).toBeDisabled();
  await page.getByTestId('execution-consent').check();
  await expect(page.getByTestId('assistant-ask')).toBeEnabled();
  await page.getByTestId('assistant-ask').click();

  let runId: string | null = null;
  await expect
    .poll(async () => {
      const rows = await superuser.query<{
        id: string;
        mode: string;
        admission_id: string | null;
      }>(
        `SELECT id, mode, admission_id FROM nexus.assistant_runs
         ORDER BY created_at DESC LIMIT 1`,
      );
      runId = rows.rows[0]?.id ?? null;
      return rows.rows[0]?.mode ?? null;
    })
    .toBe('live');
  expect(runId).not.toBeNull();
  const admitted = await superuser.query<{
    operation_kind: string;
    mode: string;
    max_microusd: string;
  }>(
    `SELECT operation_kind, mode, max_microusd FROM nexus.operation_admissions
     WHERE id = (SELECT admission_id FROM nexus.assistant_runs WHERE id = $1)`,
    [runId],
  );
  expect(admitted.rows[0]).toMatchObject({
    operation_kind: 'assistant',
    mode: 'live',
    max_microusd: '50000',
  });

  await processAssistant();
  await expect(page.getByTestId('assistant-final')).toContainText(
    'The available evidence supports this answer.',
    { timeout: 20_000 },
  );
  const stored = await superuser.query<{ status: string; cost_basis: string }>(
    `SELECT status, cost_basis FROM nexus.assistant_runs WHERE id = $1`,
    [runId],
  );
  expect(stored.rows[0]?.status).toBe('completed');
  expect(stored.rows[0]?.cost_basis).not.toBe('replay');
  expect(providerRequests).toBe(1);
  expect(EXTERNAL_REQUESTS).toEqual([]);
});

test('dashboard briefing requires an admission, runs live, and no page load starts one', async ({
  page,
}) => {
  EXTERNAL_REQUESTS.length = 0;
  providerRequests = 0;
  page.on('request', trackExternal);
  await signIn(page, 'f87.operator');
  await expect(page.getByTestId('dashboard-view')).toBeVisible();
  const before = await superuser.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM nexus.dashboard_briefings`,
  );
  expect(before.rows[0]?.count).toBe('0');

  await page.getByTestId('execution-mode-live').check();
  await page.getByTestId('execution-consent').check();
  await page.getByTestId('briefing-generate').click();

  let briefingId: string | null = null;
  await expect
    .poll(async () => {
      const rows = await superuser.query<{
        id: string;
        mode: string;
        admission_id: string | null;
      }>(
        `SELECT id, mode, admission_id FROM nexus.dashboard_briefings
         ORDER BY created_at DESC LIMIT 1`,
      );
      briefingId = rows.rows[0]?.id ?? null;
      return rows.rows[0]?.mode ?? null;
    })
    .toBe('live');
  expect(briefingId).not.toBeNull();

  await processBriefing();
  await expect(page.getByTestId('briefing-status')).toContainText('completed', {
    timeout: 20_000,
  });
  await expect(page.getByTestId('briefing-mode')).toContainText('Live');
  const stored = await superuser.query<{ status: string; cost_basis: string }>(
    `SELECT status, cost_basis FROM nexus.dashboard_briefings WHERE id = $1`,
    [briefingId],
  );
  expect(stored.rows[0]?.status).toBe('completed');
  expect(stored.rows[0]?.cost_basis).not.toBe('replay');
  expect(providerRequests).toBe(1);

  await page.reload();
  await expect(page.getByTestId('dashboard-view')).toBeVisible();
  const after = await superuser.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM nexus.dashboard_briefings`,
  );
  expect(after.rows[0]?.count).toBe('1');
  expect(providerRequests).toBe(1);
  expect(EXTERNAL_REQUESTS).toEqual([]);
});

test('viewer cannot launch assistant or briefing operations', async ({ page }) => {
  await signIn(page, 'f87.viewer');
  await expect(page.getByTestId('dashboard-view')).toBeVisible();
  await expect(page.getByTestId('briefing-generate')).toHaveCount(0);
  await expect(page.getByTestId('dashboard-briefing-readonly')).toBeVisible();

  await page.goto(`/cases/${CASE_ID}`);
  await expect(page.getByTestId('case-workbench')).toBeVisible();
  await expect(page.getByTestId('assistant-toggle')).toHaveCount(0);
  await expect(page.getByTestId('assistant-panel')).toHaveCount(0);
});
