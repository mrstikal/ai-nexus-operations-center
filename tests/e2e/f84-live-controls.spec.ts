import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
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
const testPassword = 'f84-e2e-password-only';
const webPort = requiredEnv('NEXUS_E2E_PORT');
const webOrigin = `http://127.0.0.1:${webPort}`;
const liveRevision = 'models-live-f84-e2e';
const pricingSnapshot = JSON.parse(
  readFileSync(path.join(root, 'config/pricing.snapshot.json'), 'utf8'),
) as unknown;

const USERS = [
  { username: 'f84.operator', displayName: 'F84 Operator', roles: ['operator', 'viewer'] },
  { username: 'f84.viewer', displayName: 'F84 Viewer', roles: ['viewer'] },
] as const;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:e2e F84`);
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
  return ['classify', 'extract', 'analyse', 'verify', 'write'].map((role) => ({
    role,
    kind: 'primary',
    status: 'ok',
    code: null,
    message: null,
    embeddingDimensions: null,
  }));
}

async function seedLiveConfig(superuser: Client): Promise<void> {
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
               true, clock_timestamp(), 'f84-e2e', 'f84-e2e',
               clock_timestamp() + interval '1 hour', clock_timestamp(), 1)
     ON CONFLICT DO NOTHING`,
    [randomUUID(), SANDBOX_ID, liveRevision, configHash, JSON.stringify(content), JSON.stringify(routeChecks())],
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
    [SANDBOX_ID, liveRevision, configHash],
  );
}

let superuser: Client;
let seedPool: ReturnType<typeof createNexusPool> | null = null;

test.beforeAll('F84 live controls seed', async () => {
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
  await seedLiveConfig(superuser);
});

test.afterAll(async () => {
  await seedPool?.end();
  await superuser?.end();
});

test.describe.configure({ mode: 'serial' });

test('live controls show prerequisites, require consent and persist the admitted id', async ({
  page,
}) => {
  await signIn(page, 'f84.operator');
  await page.goto('/demo');
  await expect(page.getByTestId('demo-launcher')).toBeVisible();
  await expect(page.getByTestId('demo-live-operations')).toContainText('supply: 200000 µUSD');
  await expect(page.getByTestId('demo-live-maximum')).toContainText('not a workflow');

  const card = page.getByTestId('demo-scenario-a-supplier-delay');
  await expect(card).toBeVisible();
  await expect(card.getByTestId('execution-required-capabilities')).toBeVisible();
  await expect(card.getByTestId('execution-mode-replay')).toBeChecked();

  await card.getByTestId('execution-mode-live').check();
  await expect(card.getByTestId('execution-consent')).toBeVisible();
  await expect(card.getByTestId('demo-launch-a-supplier-delay')).toBeDisabled();

  await card.getByTestId('execution-max').fill('150000');
  await card.getByTestId('execution-preview-submit').click();
  await expect(card.getByTestId('execution-preview')).toBeVisible();
  await expect(card.getByTestId('execution-config-revision')).toContainText(liveRevision);
  await expect(card.getByTestId('execution-admitted-maximum')).toContainText('150000 µUSD');
  await expect(card.getByTestId('execution-readiness')).toContainText('Ready');

  await card.getByTestId('execution-consent').check();
  await expect(card.getByTestId('demo-launch-a-supplier-delay')).toBeEnabled();
  await card.getByTestId('demo-launch-a-supplier-delay').click();
  await expect(page.getByTestId('demo-notice')).toContainText('Launch recorded');

  const outbox = await superuser.query<{ payload: Record<string, unknown> }>(
    `SELECT payload FROM nexus.event_outbox
     WHERE sandbox_id = $1 AND event_type = 'nexus.case.created.v1'
     ORDER BY created_at DESC LIMIT 1`,
    [SANDBOX_ID],
  );
  expect(typeof outbox.rows[0]?.payload['admissionId']).toBe('string');

  const admission = await superuser.query<{ operation_kind: string; mode: string; max_microusd: string }>(
    `SELECT operation_kind, mode, max_microusd::text FROM nexus.operation_admissions
     WHERE id = $1`,
    [outbox.rows[0]?.payload['admissionId']],
  );
  expect(admission.rows[0]).toEqual({
    operation_kind: 'supply',
    mode: 'live',
    max_microusd: '150000',
  });
});

test('changing the maximum invalidates the preview and consent', async ({ page }) => {
  await signIn(page, 'f84.operator');
  await page.goto('/demo');
  const card = page.getByTestId('demo-scenario-a-supplier-delay-rhine');
  await card.getByTestId('execution-mode-live').check();
  await card.getByTestId('execution-preview-submit').click();
  await expect(card.getByTestId('execution-preview')).toBeVisible();
  await card.getByTestId('execution-consent').check();
  await expect(card.getByTestId('demo-launch-a-supplier-delay-rhine')).toBeEnabled();

  await card.getByTestId('execution-max').fill('90000');
  await expect(card.getByTestId('execution-preview')).toHaveCount(0);
  await expect(card.getByTestId('execution-consent')).not.toBeChecked();
  await expect(card.getByTestId('demo-launch-a-supplier-delay-rhine')).toBeDisabled();
});

test('document identity offers A and B case creation from the detail screen', async ({ page }) => {
  await signIn(page, 'f84.operator');
  await page.goto('/documents');
  const fixture = path.join(root, 'fixtures/documents/intake/supply-delay-1001.txt');
  expect(statSync(fixture).isFile()).toBe(true);
  await expect(page.getByTestId('document-upload-input')).toHaveCount(1);
  await page.getByTestId('document-upload-input').setInputFiles(fixture);
  await expect(page.getByTestId('document-upload-submit')).toHaveCount(1);
  await page.getByTestId('document-upload-submit').click();
  await expect(page.getByTestId('document-upload-notice')).toBeVisible();
  await page.goto('/documents');
  await page.getByRole('link', { name: 'supply-delay-1001.txt' }).first().click();
  await expect(page.getByTestId('document-detail')).toBeVisible();
  const launcher = page.getByTestId('document-case-launcher');
  await expect(launcher).toBeVisible();
  await expect(launcher.getByTestId('document-case-scenario')).toHaveValue('supply');
  await launcher.getByTestId('document-case-scenario').selectOption('reconciliation');
  await expect(launcher.getByTestId('execution-mode-replay')).toBeChecked();

  await launcher.getByTestId('execution-mode-live').check();
  await launcher.getByTestId('execution-max').fill('120000');
  await launcher.getByTestId('execution-preview-submit').click();
  await expect(launcher.getByTestId('execution-preview')).toBeVisible();
  await expect(launcher.getByTestId('execution-readiness')).toContainText('Ready');
  await launcher.getByTestId('execution-consent').check();
  await launcher.getByTestId('document-case-launch').click();
  await expect(page).toHaveURL(/\/cases\/[0-9a-f-]{36}$/);

  const outbox = await superuser.query<{ payload: Record<string, unknown> }>(
    `SELECT payload FROM nexus.event_outbox
     WHERE sandbox_id = $1 AND event_type = 'nexus.case.created.v1'
     ORDER BY created_at DESC LIMIT 1`,
    [SANDBOX_ID],
  );
  const admission = await superuser.query<{ operation_kind: string; mode: string }>(
    `SELECT operation_kind, mode FROM nexus.operation_admissions WHERE id = $1`,
    [outbox.rows[0]?.payload['admissionId']],
  );
  expect(admission.rows[0]).toEqual({ operation_kind: 'reconciliation', mode: 'live' });
  const attached = await superuser.query<{ count: number }>(
    `SELECT count(*)::int AS count
     FROM nexus.documents AS document
     JOIN nexus.document_versions AS version
       ON version.document_id = document.id
      AND version.version_no = (
        SELECT max(inner_version.version_no)
        FROM nexus.document_versions AS inner_version
        WHERE inner_version.document_id = document.id
      )
     WHERE document.sandbox_id = $1
       AND document.case_id = $2
       AND version.filename = 'supply-delay-1001.txt'`,
    [SANDBOX_ID, outbox.rows[0]?.payload['caseId']],
  );
  expect(attached.rows[0]?.count).toBe(1);
});

test('creates a non-template customer case from actual source content through live admission', async ({
  page,
}) => {
  await signIn(page, 'f84.operator');
  await page.goto('/demo');
  const panel = page.getByTestId('customer-custom-intake');
  await expect(panel).toBeVisible();
  const unique = `Unique F84 customer message ${randomUUID()} with no replay record.`;
  await panel.getByTestId('customer-custom-title').fill('Novel customer request');
  await panel.getByTestId('customer-custom-message').fill(unique);
  await panel.getByTestId('execution-mode-live').check();
  await panel.getByTestId('execution-max').fill('90000');
  await panel.getByTestId('execution-preview-submit').click();
  await expect(panel.getByTestId('execution-preview')).toBeVisible();
  await panel.getByTestId('execution-consent').check();
  await panel.getByTestId('customer-custom-launch').click();
  await expect(page).toHaveURL(/\/cases\/[0-9a-f-]{36}\?customerTemplate=custom$/);
  await expect(page.getByTestId('case-source-content')).toContainText(unique);

  const source = await superuser.query<{ source_content: string }>(
    `SELECT source_content FROM nexus.cases
     WHERE sandbox_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [SANDBOX_ID],
  );
  expect(source.rows[0]?.source_content).toBe(unique);
  const outbox = await superuser.query<{ payload: Record<string, unknown> }>(
    `SELECT payload FROM nexus.event_outbox
     WHERE sandbox_id = $1 AND event_type = 'nexus.case.created.v1'
     ORDER BY created_at DESC LIMIT 1`,
    [SANDBOX_ID],
  );
  const admission = await superuser.query<{ operation_kind: string; mode: string }>(
    `SELECT operation_kind, mode FROM nexus.operation_admissions WHERE id = $1`,
    [outbox.rows[0]?.payload['admissionId']],
  );
  expect(admission.rows[0]).toEqual({ operation_kind: 'customer', mode: 'live' });
});
