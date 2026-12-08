import { createHash, randomUUID } from 'node:crypto';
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
import { readFileSync } from 'node:fs';

const { Client: PgClient } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const liveRevision = 'models-live-f85-e2e';
const testPassword = 'f85-e2e-password-only';
const webPort = requiredEnv('NEXUS_E2E_PORT');
const webOrigin = `http://127.0.0.1:${webPort}`;
const pricingSnapshot = JSON.parse(
  readFileSync(path.join(root, 'config/pricing.snapshot.json'), 'utf8'),
) as unknown;

const USERS = [
  { username: 'f85.operator', displayName: 'F85 Operator', roles: ['operator', 'viewer'] },
  { username: 'f85.viewer', displayName: 'F85 Viewer', roles: ['viewer'] },
] as const;

let documentId = '';
let superuser: Client;
let seedPool: ReturnType<typeof createNexusPool> | null = null;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:e2e F85`);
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
  return ['classify', 'extract', 'analyse', 'verify', 'write', 'vision'].map((role) => ({
    role,
    kind: 'primary',
    status: 'ok',
    code: null,
    message: null,
    embeddingDimensions: null,
  }));
}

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
               true, clock_timestamp(), 'f85-e2e', 'f85-e2e',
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
       worker_available = TRUE, key_configured = TRUE, live_ready = TRUE,
       config_revision = EXCLUDED.config_revision,
       config_hash = EXCLUDED.config_hash,
       detail = '{}'::jsonb, observed_at = clock_timestamp()`,
    [SANDBOX_ID, liveRevision, configHash],
  );
}

async function seedParsedDocument(): Promise<string> {
  const id = randomUUID();
  const versionId = randomUUID();
  const blobId = randomUUID();
  const storageKey = randomUUID();
  const text = 'Synthetic standalone invoice note with no replay record.';
  const bytes = Buffer.from(text);
  const sha = createHash('sha256').update(bytes).digest('hex');
  const blobRoot =
    process.env['NEXUS_BLOB_ROOT'] ?? path.resolve('.data/e2e-blobs');
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const blobDirectory = path.join(blobRoot, 'blobs', storageKey.slice(0, 2));
  mkdirSync(blobDirectory, { recursive: true });
  writeFileSync(path.join(blobDirectory, storageKey), bytes);
  await superuser.query(
    `INSERT INTO nexus.blobs (id, sandbox_id, sha256, size_bytes, media_type, storage_key, state, created_at)
     VALUES ($1, $2, $3, $4, 'text/plain', $5, 'available', clock_timestamp())`,
    [blobId, SANDBOX_ID, sha, bytes.length, storageKey],
  );
  await superuser.query(
    `INSERT INTO nexus.documents (id, sandbox_id, case_id, status, version, created_at, updated_at)
     VALUES ($1, $2, NULL, 'ready', 1, clock_timestamp(), clock_timestamp())`,
    [id, SANDBOX_ID],
  );
  await superuser.query(
    `INSERT INTO nexus.document_versions (
       id, sandbox_id, document_id, version_no, blob_id, filename, media_type,
       size_bytes, sha256, status, page_count, parser_version, created_at
     ) VALUES ($1, $2, $3, 1, $4, 'standalone-f85.txt', 'text/plain',
               $5, $6, 'ready', 1, 'f26-ocr-v1', clock_timestamp())`,
    [versionId, SANDBOX_ID, id, blobId, bytes.length, sha],
  );
  await superuser.query(
    `INSERT INTO nexus.document_page_texts (
       id, sandbox_id, document_version_id, page_no, text, char_count, created_at
     ) VALUES ($1, $2, $3, 1, $4, $5, clock_timestamp())`,
    [randomUUID(), SANDBOX_ID, versionId, text, text.length],
  );
  return id;
}

test.beforeAll('F85 standalone document seed', async () => {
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
  documentId = await seedParsedDocument();
});

test.afterAll(async () => {
  await seedPool?.end();
  await superuser?.end();
});

test.describe.configure({ mode: 'serial' });

test('parses without consent, then queues live extraction only after admission', async ({
  page,
}) => {
  await signIn(page, 'f85.operator');
  await page.goto(`/documents/${documentId}`);
  await expect(page.getByTestId('document-detail')).toBeVisible();
  const panel = page.getByTestId('structured-extraction-panel');
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('structured-parser-status')).toContainText(
    'Parsed and ready',
  );
  await expect(panel.getByTestId('structured-model-status')).toContainText(
    'No model extraction',
  );
  await expect(panel.getByTestId('execution-mode-replay')).toBeChecked();

  await panel.getByTestId('execution-mode-live').check();
  await expect(panel.getByTestId('execution-consent')).toBeVisible();
  await panel.getByTestId('execution-max').fill('40000');
  await panel.getByTestId('execution-preview-submit').click();
  await expect(panel.getByTestId('execution-preview')).toBeVisible();
  await expect(panel.getByTestId('execution-config-revision')).toContainText(
    liveRevision,
  );
  await expect(panel.getByTestId('execution-readiness')).toContainText('Ready');
  await panel.getByTestId('execution-consent').check();
  await panel.getByTestId('structured-extraction-start').click();
  await expect(panel.getByTestId('structured-extraction-notice')).toContainText(
    'queued under the admitted live',
  );
  await expect(panel.getByTestId('structured-model-status')).toContainText(
    'queued',
  );

  const job = await superuser.query<{
    mode: string;
    state: string;
    max_microusd: string;
    document_id: string;
  }>(
    `SELECT mode, state, max_microusd::text, document_id
     FROM nexus.structured_extraction_jobs
     WHERE sandbox_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [SANDBOX_ID],
  );
  expect(job.rows[0]).toEqual({
    mode: 'live',
    state: 'queued',
    max_microusd: '40000',
    document_id: documentId,
  });
});

test('viewer can inspect status but cannot request live extraction', async ({ page }) => {
  await signIn(page, 'f85.viewer');
  await page.goto(`/documents/${documentId}`);
  const panel = page.getByTestId('structured-extraction-panel');
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('structured-extraction-start')).toBeDisabled();
  await expect(panel.getByTestId('execution-mode-live')).toBeDisabled();
});
