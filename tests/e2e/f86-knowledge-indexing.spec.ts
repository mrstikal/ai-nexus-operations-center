import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import type { Client } from 'pg';
import { RoleSchema, type Role } from '@nexus/contracts';
import { buildModelRevision } from '@nexus/application/admin/model-config';
import { hashPassword } from '@nexus/application/identity/passwords';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createIdentityUser } from '@nexus/db/repositories/identity';

const { Client: PgClient } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const testPassword = 'f86-e2e-password-only';
const webPort = requiredEnv('NEXUS_E2E_PORT');
const webOrigin = `http://127.0.0.1:${webPort}`;
const liveRevision = 'models-live-f86-e2e';
const SUPPORT_SOURCE = 'fixtures/knowledge/support-guide.md';
const pricingSnapshot = JSON.parse(
  readFileSync(path.join(root, 'config/pricing.snapshot.json'), 'utf8'),
) as unknown;

const USERS = [
  {
    username: 'f86.admin',
    displayName: 'F86 Admin',
    roles: ['admin', 'operator', 'viewer'],
  },
  { username: 'f86.operator', displayName: 'F86 Operator', roles: ['operator', 'viewer'] },
  { username: 'f86.viewer', displayName: 'F86 Viewer', roles: ['viewer'] },
] as const;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:e2e F86`);
  }
  return value;
}

async function signIn(page: Page, username: string): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(testPassword);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(`${webOrigin}/`);
  await expect(page.getByTestId('account-name')).toBeVisible();
}

function routeChecks(): unknown[] {
  return ['classify', 'extract', 'analyse', 'verify', 'write', 'vision', 'embed'].map(
    (role) => ({
      role,
      kind: 'primary',
      status: 'ok',
      code: null,
      message: null,
      embeddingDimensions: role === 'embed' ? 1536 : null,
    }),
  );
}

let superuser: Client;
let seedPool: ReturnType<typeof createNexusPool> | null = null;

async function seedLiveConfig(): Promise<void> {
  const content = buildModelRevision(
    {
      configRevision: liveRevision,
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
               true, clock_timestamp(), 'f86-e2e', 'f86-e2e',
               clock_timestamp() + interval '1 hour', clock_timestamp(), 1)`,
    [
      randomUUID(),
      SANDBOX_ID,
      liveRevision,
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
       config_hash = EXCLUDED.config_hash, detail = '{}'::jsonb,
       observed_at = clock_timestamp()`,
    [SANDBOX_ID, liveRevision, configHash],
  );
}

test.beforeAll('F86 indexing seed', async () => {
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
    }).catch((error: unknown) => {
      if (error instanceof Error && /already|duplicate|unique/i.test(error.message)) {
        return;
      }
      throw error;
    });
  }
  await seedLiveConfig();
});

test.afterAll(async () => {
  await seedPool?.end();
  await superuser?.end();
});

test.describe.configure({ mode: 'serial' });

test('publishing a source alone never indexes, and an admin queues an admitted batch', async ({
  page,
}) => {
  await signIn(page, 'f86.admin');
  await page.goto('/knowledge');
  const center = page.getByTestId('knowledge-center').first();
  await expect(center).toBeVisible();
  await center.getByTestId('knowledge-ingest-path').selectOption(SUPPORT_SOURCE);
  await center.getByTestId('knowledge-ingest-submit').click();
  await expect(page.getByTestId('knowledge-document').first()).toBeVisible();
  await page.getByTestId('knowledge-publish-submit').first().click();
  await expect(page.getByTestId('knowledge-action-notice').first()).toContainText(
    'Published version',
  );

  const afterPublish = await superuser.query<{ batches: number; jobs: number }>(
    `SELECT
       (SELECT count(*)::int FROM nexus.knowledge_index_batches) AS batches,
       (SELECT count(*)::int FROM nexus.knowledge_query_jobs) AS jobs`,
  );
  expect(afterPublish.rows[0]).toEqual({ batches: 0, jobs: 0 });

  await page.goto('/knowledge');
  const panel = page.getByTestId('knowledge-index-batch-panel').first();
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('knowledge-index-batch-state')).toContainText(
    'No batch',
  );
  await panel.getByTestId('execution-mode-live').check();
  await panel.getByTestId('execution-max').fill('500000');
  await panel.getByTestId('execution-preview-submit').click();
  await expect(panel.getByTestId('execution-preview')).toBeVisible();
  await expect(panel.getByTestId('execution-config-revision')).toContainText(
    liveRevision,
  );
  await expect(panel.getByTestId('execution-readiness')).toContainText('Ready');
  await panel.getByTestId('execution-consent').check();
  await panel.getByTestId('knowledge-index-batch-start').click();
  await expect(panel.getByTestId('knowledge-index-batch-notice')).toContainText(
    'queued in live mode',
  );
  await expect(panel.getByTestId('knowledge-index-batch-state')).toContainText(
    'queued',
  );
  await expect(panel.getByTestId('knowledge-index-batch-identity')).toContainText(
    'openai-text-embedding-3-small-1536-v1',
  );

  const rows = await superuser.query<{
    mode: string;
    state: string;
    max_microusd: string;
    identity_model: string;
  }>(
    `SELECT mode, state, max_microusd::text AS max_microusd, identity_model
     FROM nexus.knowledge_index_batches
     WHERE sandbox_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [SANDBOX_ID],
  );
  expect(rows.rows[0]).toEqual({
    mode: 'live',
    state: 'queued',
    max_microusd: '500000',
    identity_model: 'openai/text-embedding-3-small',
  });
});

test('operator keeps the free lexical search and queues an admitted hybrid query', async ({
  page,
}) => {
  await signIn(page, 'f86.operator');
  await page.goto('/knowledge');
  await page.getByTestId('knowledge-query').first().fill('support');
  await page.getByTestId('knowledge-search-submit').first().click();
  await expect(page.getByTestId('knowledge-search-mode').first()).toContainText('lexical');
  await expect(page.getByTestId('knowledge-index-status').first()).toContainText(
    'Lexical fallback is active',
  );

  const hybrid = page.getByTestId('knowledge-hybrid-query').first();
  await expect(hybrid).toBeVisible();
  await hybrid.getByTestId('knowledge-hybrid-query-input').fill('support');
  await hybrid.getByTestId('execution-mode-live').check();
  await hybrid.getByTestId('execution-max').fill('50000');
  await hybrid.getByTestId('execution-preview-submit').click();
  await expect(hybrid.getByTestId('execution-preview')).toBeVisible();
  await expect(hybrid.getByTestId('execution-readiness')).toContainText('Ready');
  await hybrid.getByTestId('execution-consent').check();
  await hybrid.getByTestId('knowledge-hybrid-query-start').click();
  await expect(hybrid.getByTestId('knowledge-hybrid-notice')).toContainText(
    'queued in live mode',
  );
  await expect(hybrid.getByTestId('knowledge-hybrid-state')).toContainText(
    'queued',
  );

  const rows = await superuser.query<{
    mode: string;
    state: string;
    query_text: string;
  }>(
    `SELECT mode, state, query_text FROM nexus.knowledge_query_jobs
     WHERE sandbox_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [SANDBOX_ID],
  );
  expect(rows.rows[0]).toEqual({
    mode: 'live',
    state: 'queued',
    query_text: 'support',
  });
});

test('viewer cannot start indexing or an admitted hybrid query', async ({ page }) => {
  await signIn(page, 'f86.viewer');
  await page.goto('/knowledge');
  const panel = page.getByTestId('knowledge-index-batch-panel');
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('knowledge-index-batch-start')).toHaveCount(0);
  await expect(page.getByTestId('knowledge-hybrid-readonly').first()).toBeVisible();
});
