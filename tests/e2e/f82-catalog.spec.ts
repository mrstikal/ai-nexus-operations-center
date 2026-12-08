import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page, type Request } from '@playwright/test';
import pg from 'pg';
import type { Client, Pool as PgPoolType } from 'pg';
import type { Role } from '@nexus/contracts';
import { RoleSchema } from '@nexus/contracts';
import { hashPassword } from '@nexus/application/identity/passwords';
import {
  ModelPreflightProcessor,
  modelPreflightStore,
} from '@nexus/application/admin/model-preflight';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createIdentityUser } from '@nexus/db/repositories/identity';
import {
  createModelConfigValidationStore,
  createRuntimeCapabilitiesStore,
} from '@nexus/db/repositories/model-config-validations';
import { createModelCatalogStore } from '@nexus/db/repositories/model-catalog';
import { metadataAiPorts, startMetadataFake, type MetadataFake } from '../helpers/f81-metadata-fake.js';

const { Client: PgClient, Pool: PgPool } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const testPassword = 'f82-e2e-password-only';
const webPort = requiredEnv('NEXUS_E2E_PORT');
const webOrigin = `http://127.0.0.1:${webPort}`;

const USERS = [
  { username: 'f82.admin', displayName: 'F82 Admin', roles: ['admin', 'viewer'] },
  { username: 'f82.operator', displayName: 'F82 Operator', roles: ['operator', 'viewer'] },
] as const;

const EXTERNAL_REQUESTS: string[] = [];

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:e2e F82`);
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

let superuser: Client;
let workerPool: PgPoolType | null = null;
let workerDb: ReturnType<typeof createNexusDb>;
let seedPool: ReturnType<typeof createNexusPool> | null = null;
let fake: MetadataFake;
let processor: ModelPreflightProcessor;

const CATALOG = {
  revision: 'pricing-f82-e2e',
  checkedAt: new Date().toISOString().slice(0, 10),
  expiresAt: new Date(Date.now() + 120 * 86_400_000).toISOString().slice(0, 10),
  providerConstraint: 'azure',
  providerConstraints: ['azure'],
  currency: 'USD',
  roleModels: {
    classify: 'anthropic/claude-haiku-5.5',
    extract: 'anthropic/claude-haiku-5.5',
    vision: 'anthropic/claude-haiku-5.5',
    embed: 'openai/text-embedding-3-small',
    analyse: 'anthropic/claude-haiku-5.5',
    verify: 'anthropic/claude-sonnet-5.5',
    write: 'anthropic/claude-haiku-5.5',
  },
  models: {
    'anthropic/claude-haiku-5.5': {
      inputUsdPerMillion: '0.10',
      outputUsdPerMillion: '0.50',
      contextTokens: 200000,
      capabilities: ['structured_json', 'vision', 'streaming'],
      embeddingDimensions: null,
    },
    'anthropic/claude-sonnet-5.5': {
      inputUsdPerMillion: '2.00',
      outputUsdPerMillion: '10.00',
      contextTokens: 200000,
      capabilities: ['structured_json', 'vision', 'streaming'],
      embeddingDimensions: null,
    },
    'openai/text-embedding-3-small': {
      inputUsdPerMillion: '0.02',
      outputUsdPerMillion: '0',
      contextTokens: 8192,
      capabilities: ['embedding'],
      embeddingDimensions: 1536,
    },
  },
};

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

test.beforeAll('F82 catalog setup', async () => {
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
  workerPool = new PgPool({
    host: requiredEnv('NEXUS_TEST_PG_HOST'),
    port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
    database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    user: requiredEnv('NEXUS_TEST_NEXUS_WORKER_USER'),
    password: requiredEnv('NEXUS_TEST_NEXUS_WORKER_PASSWORD'),
    max: 2,
  });
  workerDb = createNexusDb(workerPool);
  fake = await startMetadataFake({
    pricingSnapshotPath: path.join(root, 'config/pricing.snapshot.json'),
  });
  const catalog = createModelCatalogStore(workerDb);
  processor = new ModelPreflightProcessor(
    modelPreflightStore({
      capabilities: createRuntimeCapabilitiesStore(workerDb),
      validations: createModelConfigValidationStore(workerDb),
      latestCatalog: (sandboxId) => catalog.latestForSandbox(sandboxId),
    }),
    metadataAiPorts(),
    {
      baseUrl: fake.baseUrl,
      pricingPath: path.join(root, 'config/pricing.snapshot.json'),
      limitsPath: path.join(root, 'config/limits.json'),
      keyConfigured: () => true,
      signalIntervalMs: 0,
      workerId: 'f82-e2e-worker',
    },
  );
});

test.afterAll('F82 catalog teardown', async () => {
  await fake?.close();
  await workerPool?.end();
  await seedPool?.end();
  await superuser?.end();
});

test.beforeEach('F82 catalog reset', async ({ page }) => {
  page.on('request', trackExternal);
  await superuser.query(
    `TRUNCATE TABLE nexus.model_lifecycle_operations,
       nexus.model_validation_attempts, nexus.model_runtime_signals,
       nexus.model_config_validations, nexus.model_catalog_snapshots CASCADE`,
  );
  fake.reset();
});

test('an administrator renews the catalog and preflights exact role routes without inference', async ({
  page,
}) => {
  await signIn(page, 'f82.admin');
  await page.goto('/admin/models');
  const main = page.getByRole('main');
  await expect(main.getByTestId('admin-catalog')).toContainText('pricing-snapshot-2026-11-26');

  await main.getByText('Import a reviewed pricing snapshot').click();
  await main.getByTestId('admin-catalog-json').fill(JSON.stringify(CATALOG));
  await main.getByTestId('admin-catalog-reviewed').check();
  await main.getByTestId('admin-catalog-import').click();
  await expect(main.getByTestId('admin-models-notice')).toContainText('pricing-f82-e2e');
  await expect(main.getByTestId('admin-catalog')).toContainText('admin-import');
  await expect(main.getByTestId('admin-catalog')).toContainText('pricing-f82-e2e');

  await main.getByTestId('admin-model-revision').fill('live-f82-e2e');
  await main.getByTestId('admin-chat-model').selectOption('anthropic/claude-haiku-5.5');
  await main.getByTestId('admin-verify-model').selectOption('anthropic/claude-sonnet-5.5');
  await main.getByTestId('admin-embed-model').selectOption('openai/text-embedding-3-small');
  await main.getByTestId('admin-model-submit').click();
  await expect(main.getByTestId('admin-models-notice')).toContainText('candidate');

  expect(await processor.processOnce()).toBe(true);
  await page.reload();
  await expect(main.getByTestId('admin-model-row-live-f82-e2e')).toContainText('ready');
  await expect(main.getByTestId('admin-route-checks')).toContainText('Azure');
  await expect(main.getByTestId('admin-route-checks')).toContainText('1536d');

  await main.getByTestId('admin-model-zdr').check();
  await main.getByTestId('admin-model-attest-live-f82-e2e').click();
  await expect(main.getByTestId('admin-models-notice')).toContainText('attest');
  await main.getByTestId('admin-model-activate-live-f82-e2e').click();
  await expect(main.getByTestId('admin-models-notice')).toContainText('active');
  await page.reload();
  await expect(main.getByTestId('admin-operation-assistant')).toContainText('ready');
  await expect(main.getByTestId('admin-operation-consequential_workflow')).toContainText(
    'ready',
  );
  await expect(main.getByTestId('admin-operation-vision')).toContainText('blocked');
  await expect(main.getByTestId('admin-validation')).toContainText('pricing-f82-e2e');

  expect(EXTERNAL_REQUESTS).toEqual([]);
});

test('a malformed catalog import is rejected without changing the effective snapshot', async ({
  page,
}) => {
  await signIn(page, 'f82.admin');
  await page.goto('/admin/models');
  const main = page.getByRole('main');
  const invalid = {
    ...CATALOG,
    models: {
      ...CATALOG.models,
      'openai/text-embedding-3-small': {
        ...CATALOG.models['openai/text-embedding-3-small'],
        embeddingDimensions: 1024,
      },
    },
  };
  await main.getByText('Import a reviewed pricing snapshot').click();
  await main.getByTestId('admin-catalog-json').fill(JSON.stringify(invalid));
  await main.getByTestId('admin-catalog-reviewed').check();
  await main.getByTestId('admin-catalog-import').click();
  await expect(main.getByTestId('admin-models-error')).toContainText('1536 dimensions');
  await expect(main.getByTestId('admin-catalog')).toContainText('pricing-snapshot-2026-11-26');
});

test('an expired effective catalog stays visible as stale and can be renewed', async ({
  page,
}) => {
  await signIn(page, 'f82.admin');
  await page.goto('/admin/models');
  const main = page.getByRole('main');
  await main.getByText('Import a reviewed pricing snapshot').click();
  await main.getByTestId('admin-catalog-json').fill(JSON.stringify(CATALOG));
  await main.getByTestId('admin-catalog-reviewed').check();
  await main.getByTestId('admin-catalog-import').click();
  await expect(main.getByTestId('admin-catalog')).toContainText('pricing-f82-e2e');

  await superuser.query(
    `UPDATE nexus.model_catalog_snapshots
     SET expires_at = current_date - 1,
         checked_at = current_date - 30,
         payload = jsonb_set(
           jsonb_set(payload, '{expiresAt}', to_jsonb((current_date - 1)::text)),
           '{checkedAt}',
           to_jsonb((current_date - 30)::text)
         )`,
  );
  await page.reload();
  await expect(main.getByTestId('admin-catalog-panel')).toContainText('stale');
  await expect(main.getByTestId('admin-catalog')).toContainText('pricing-f82-e2e');

  const renewed = {
    ...CATALOG,
    revision: 'pricing-f82-e2e-renewed',
    checkedAt: new Date().toISOString().slice(0, 10),
    expiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString().slice(0, 10),
  };
  await main.getByText('Import a reviewed pricing snapshot').click();
  await main.getByTestId('admin-catalog-json').fill(JSON.stringify(renewed));
  await main.getByTestId('admin-catalog-reviewed').check();
  await main.getByTestId('admin-catalog-import').click();
  await expect(main.getByTestId('admin-models-notice')).toContainText(
    'pricing-f82-e2e-renewed',
  );
  await expect(main.getByTestId('admin-catalog')).toContainText('pricing-f82-e2e-renewed');
  await expect(main.getByTestId('admin-catalog-panel')).not.toContainText('stale');
});

test('operator and viewer cannot import catalogs or store revisions', async ({ page }) => {
  await signIn(page, 'f82.operator');
  await page.goto('/admin/models');
  await expect(page.getByRole('main').getByTestId('admin-denied')).toBeVisible();
  const status = await page.evaluate(async () => {
    const response = await fetch('/api/v1/admin/models/catalog', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ snapshot: {} }),
    });
    return response.status;
  });
  expect(status).toBe(403);
});
