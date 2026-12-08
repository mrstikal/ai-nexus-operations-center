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
import { metadataAiPorts, startMetadataFake, type MetadataFake } from '../helpers/f81-metadata-fake.js';

const { Client: PgClient, Pool: PgPool } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const testPassword = 'f81-e2e-password-only';
const SECRET_CANARY = 'f81-e2e-canary-key-must-not-appear';
const webPort = requiredEnv('NEXUS_E2E_PORT');
const webOrigin = `http://127.0.0.1:${webPort}`;

const USERS = [
  { username: 'f81.admin', displayName: 'F81 Admin', roles: ['admin', 'viewer'] },
  { username: 'f81.operator', displayName: 'F81 Operator', roles: ['operator', 'viewer'] },
  { username: 'f81.viewer', displayName: 'F81 Viewer', roles: ['viewer'] },
] as const;

const EXTERNAL_REQUESTS: string[] = [];

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:e2e F81`);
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

async function signOut(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(`${webOrigin}/login`);
}

let superuser: Client;
let workerPool: PgPoolType | null = null;
let workerDb: ReturnType<typeof createNexusDb>;
let seedPool: ReturnType<typeof createNexusPool> | null = null;
let fake: MetadataFake;
let processor: ModelPreflightProcessor;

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

async function resetModelState(): Promise<void> {
  await superuser.query(
    `TRUNCATE TABLE nexus.model_lifecycle_operations,
       nexus.model_validation_attempts, nexus.model_runtime_signals,
       nexus.model_config_validations CASCADE`,
  );
  fake.reset();
}

test.beforeAll('F81 isolated model lifecycle setup', async () => {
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
  workerDb = createNexusDb(workerPool!);
  fake = await startMetadataFake({
    pricingSnapshotPath: path.join(root, 'config/pricing.snapshot.json'),
  });
  processor = new ModelPreflightProcessor(
    modelPreflightStore({
      capabilities: createRuntimeCapabilitiesStore(workerDb),
      validations: createModelConfigValidationStore(workerDb),
    }),
    metadataAiPorts(),
    {
      baseUrl: fake.baseUrl,
      pricingPath: path.join(root, 'config/pricing.snapshot.json'),
      limitsPath: path.join(root, 'config/limits.json'),
      keyConfigured: () => true,
      signalIntervalMs: 0,
      workerId: 'f81-e2e-worker',
    },
  );
});

test.afterAll('F81 isolated model lifecycle teardown', async () => {
  await fake?.close();
  await workerPool?.end();
  await seedPool?.end();
  await superuser?.end();
});

test.beforeEach('F81 model state reset', async ({ page }) => {
  page.on('request', trackExternal);
  await resetModelState();
});

test('operator, viewer and CSRF-less commands cannot drive the model lifecycle', async ({
  page,
}) => {
  for (const username of ['f81.viewer', 'f81.operator']) {
    await signIn(page, username);
    await page.goto('/admin/models');
    await expect(page.getByRole('main').getByTestId('admin-denied')).toBeVisible();
    const status = await page.evaluate(async () => {
      const response = await fetch('/api/v1/admin/models', {
        cache: 'no-store',
        credentials: 'same-origin',
      });
      return response.status;
    });
    expect(status).toBe(403);
    const csrfResponse = await page.evaluate(async () => {
      const response = await fetch('/api/v1/auth/csrf', {
        cache: 'no-store',
        credentials: 'same-origin',
      });
      return { status: response.status, body: (await response.json()) as { csrfToken?: string } };
    });
    const lifecycle = await page.evaluate(
      async (token) => {
        const response = await fetch(
          `/api/v1/admin/models/${crypto.randomUUID()}/lifecycle`,
          {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
              'content-type': 'application/json',
              'x-csrf-token': token,
              'idempotency-key': crypto.randomUUID(),
            },
            body: JSON.stringify({
              action: 'activate',
              expectedVersion: 1,
              expectedConfigHash: 'a'.repeat(64),
              source: null,
              zdrOnly: null,
            }),
          },
        );
        return response.status;
      },
      csrfResponse.body.csrfToken ?? '',
    );
    expect(lifecycle).toBe(403);
    await signOut(page);
  }

  await signIn(page, 'f81.admin');
  const missingCsrf = await page.evaluate(async () => {
    const response = await fetch(
      `/api/v1/admin/models/${crypto.randomUUID()}/lifecycle`,
      {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': crypto.randomUUID(),
        },
        body: JSON.stringify({
          action: 'retire',
          expectedVersion: 1,
          expectedConfigHash: 'a'.repeat(64),
          source: null,
          zdrOnly: null,
        }),
      },
    );
    return response.status;
  });
  expect(missingCsrf).toBe(403);
  expect(EXTERNAL_REQUESTS).toEqual([]);
});

test('a fresh administrator creates, validates, attests, activates and retires through the UI', async ({
  page,
}) => {
  await signIn(page, 'f81.admin');
  await page.goto('/admin/models');
  const main = page.getByRole('main');
  await expect(main.getByTestId('admin-models')).toBeVisible();
  await expect(main.getByTestId('admin-validation-none')).toBeVisible();

  await main.getByTestId('admin-model-revision').fill('live-f81-e2e');
  await main.getByTestId('admin-chat-model').selectOption('anthropic/claude-haiku-5.5');
  await main.getByTestId('admin-verify-model').selectOption('anthropic/claude-sonnet-5.5');
  await main.getByTestId('admin-embed-model').selectOption('openai/text-embedding-3-small');
  await main.getByTestId('admin-model-submit').click();
  await expect(main.getByTestId('admin-models-notice')).toContainText('candidate');
  await expect(main.getByTestId('admin-model-row-live-f81-e2e')).toContainText('candidate');

  expect(await processor.processOnce()).toBe(true);
  await page.reload();
  await expect(main.getByTestId('admin-model-row-live-f81-e2e')).toContainText('ready');
  await expect(main.getByTestId('admin-attempts')).toContainText('ready');
  await expect(main.getByTestId('admin-worker-signal')).toContainText('yes');
  await expect(main.getByTestId('admin-worker-signal')).not.toContainText('OPENROUTER_API_KEY');

  await main.getByTestId('admin-model-zdr').check();
  await main.getByTestId('admin-model-attest-live-f81-e2e').click();
  await expect(main.getByTestId('admin-models-notice')).toContainText('attest');
  await expect(main.getByTestId('admin-model-row-live-f81-e2e')).toContainText('attested');

  await main.getByTestId('admin-model-activate-live-f81-e2e').click();
  await expect(main.getByTestId('admin-models-notice')).toContainText('active');
  await expect(main.getByTestId('admin-model-row-live-f81-e2e')).toContainText('active');
  await expect(main.getByTestId('capability-live-ready')).toBeVisible();

  const html = await page.content();
  expect(html).not.toContain(SECRET_CANARY);
  expect(html).not.toContain('OPENROUTER_API_KEY');

  await main.getByTestId('admin-model-retire-live-f81-e2e').click();
  await expect(main.getByTestId('admin-models-notice')).toContainText('retire');
  await expect(main.getByTestId('admin-model-row-live-f81-e2e')).toContainText('retired');
  await expect(main.getByTestId('capability-disabled-reason')).toBeVisible();
  expect(EXTERNAL_REQUESTS).toEqual([]);
  expect(fake.requests.every((request) => request.method === 'GET')).toBe(true);
});

test('a rejected preflight is inspectable and retryable without source edits', async ({ page }) => {
  await signIn(page, 'f81.admin');
  await page.goto('/admin/models');
  const main = page.getByRole('main');
  await main.getByTestId('admin-model-revision').fill('live-f81-e2e-retry');
  await main.getByTestId('admin-chat-model').selectOption('anthropic/claude-haiku-5.5');
  await main.getByTestId('admin-verify-model').selectOption('anthropic/claude-sonnet-5.5');
  await main.getByTestId('admin-embed-model').selectOption('openai/text-embedding-3-small');
  await main.getByTestId('admin-model-submit').click();
  await expect(main.getByTestId('admin-model-row-live-f81-e2e-retry')).toContainText('candidate');

  fake.setModelStatus('anthropic/claude-haiku-5.5', 500);
  expect(await processor.processOnce()).toBe(true);
  await page.reload();
  await expect(main.getByTestId('admin-model-row-live-f81-e2e-retry')).toContainText('rejected');
  await expect(main.getByTestId('admin-attempts')).toContainText('rejected');
  await expect(main.getByTestId('admin-attempts')).toContainText('EndpointValidationError');
  await expect(main.getByTestId('admin-route-checks')).toContainText('classify');
  await expect(main.getByTestId('admin-route-checks')).toContainText('EndpointValidationError');

  fake.setModelStatus('anthropic/claude-haiku-5.5', null);
  await main.getByTestId('admin-model-retry-live-f81-e2e-retry').click();
  await expect(main.getByTestId('admin-model-row-live-f81-e2e-retry')).toContainText('candidate');
  expect(await processor.processOnce()).toBe(true);
  await page.reload();
  await expect(main.getByTestId('admin-model-row-live-f81-e2e-retry')).toContainText('ready');
  expect(EXTERNAL_REQUESTS).toEqual([]);
});

test('stale lifecycle commands fail safely with a conflict', async ({ page }) => {
  await signIn(page, 'f81.admin');
  await page.goto('/admin/models');
  const main = page.getByRole('main');
  await main.getByTestId('admin-model-revision').fill('live-f81-e2e-stale');
  await main.getByTestId('admin-chat-model').selectOption('anthropic/claude-haiku-5.5');
  await main.getByTestId('admin-verify-model').selectOption('anthropic/claude-sonnet-5.5');
  await main.getByTestId('admin-embed-model').selectOption('openai/text-embedding-3-small');
  await main.getByTestId('admin-model-submit').click();
  await expect(main.getByTestId('admin-model-row-live-f81-e2e-stale')).toContainText('candidate');

  expect(await processor.processOnce()).toBe(true);
  await page.reload();
  await main.getByTestId('admin-model-zdr').check();
  await main.getByTestId('admin-model-attest-live-f81-e2e-stale').click();
  await expect(main.getByTestId('admin-model-row-live-f81-e2e-stale')).toContainText('attested');

  const stale = await page.evaluate(async () => {
    const view = (await (
      await fetch('/api/v1/admin/models', {
        cache: 'no-store',
        credentials: 'same-origin',
      })
    ).json()) as {
      revisions: Array<{
        id: string;
        configRevision: string;
        configHash: string;
        version: number;
      }>;
    };
    const revision = view.revisions.find(
      (candidate) => candidate.configRevision === 'live-f81-e2e-stale',
    );
    if (!revision) {
      return 0;
    }
    const csrfResponse = await fetch('/api/v1/auth/csrf', {
      cache: 'no-store',
      credentials: 'same-origin',
    });
    const csrf = (await csrfResponse.json()) as { csrfToken?: string };
    const response = await fetch(
      `/api/v1/admin/models/${revision.id}/lifecycle`,
      {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrf.csrfToken ?? '',
          'idempotency-key': crypto.randomUUID(),
        },
        body: JSON.stringify({
          action: 'activate',
          expectedVersion: revision.version + 5,
          expectedConfigHash: revision.configHash,
          source: null,
          zdrOnly: null,
        }),
      },
    );
    return response.status;
  });
  expect(stale).toBe(409);
  const rows = await superuser.query(
    `SELECT status FROM nexus.model_config_validations
     WHERE sandbox_id = $1 AND config_revision = 'live-f81-e2e-stale'`,
    [SANDBOX_ID],
  );
  expect(rows.rows[0]?.status).toBe('ready');
  expect(EXTERNAL_REQUESTS).toEqual([]);
});
