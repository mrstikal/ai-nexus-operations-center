import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page, type Request } from '@playwright/test';
import pg from 'pg';
import type { Client } from 'pg';
import { RoleSchema, type Role } from '@nexus/contracts';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { createIdentityUser } from '@nexus/db/repositories/identity';
import { hashPassword } from '@nexus/application/identity/passwords';

const { Client: PgClient } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const testPassword = 'f53-e2e-password-only';
const webPort = requiredEnv('NEXUS_E2E_PORT');
const webOrigin = `http://127.0.0.1:${webPort}`;
const EXTERNAL_REQUESTS: string[] = [];

const USERS = [
  { username: 'f53.admin', displayName: 'F53 Admin', roles: ['admin', 'viewer'] },
  { username: 'f53.operator', displayName: 'F53 Operator', roles: ['operator', 'viewer'] },
] as const;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:e2e F53`);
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
let seedPool: ReturnType<typeof createNexusPool> | null = null;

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
});

test.afterAll(async () => {
  await seedPool?.end();
  await superuser?.end();
});

test.beforeEach(async ({ page }) => {
  page.on('request', trackExternal);
});

test('operator cannot read or start an evaluation run', async ({ page }) => {
  await signIn(page, 'f53.operator');
  await page.goto('/admin/evaluations');
  await expect(page.getByTestId('admin-denied')).toHaveCount(1);
  await expect(page.getByTestId('admin-denied')).toBeVisible();
  const read = await page.evaluate(async () => {
    const response = await fetch('/api/v1/evaluations', {
      cache: 'no-store',
      credentials: 'same-origin',
    });
    return response.status;
  });
  expect(read).toBe(403);
  const start = await page.evaluate(async () => {
    const csrfResponse = await fetch('/api/v1/auth/csrf', {
      cache: 'no-store',
      credentials: 'same-origin',
    });
    const csrf = (await csrfResponse.json()) as { csrfToken?: string };
    const response = await fetch('/api/v1/evaluations', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': csrf.csrfToken ?? '',
        'idempotency-key': crypto.randomUUID(),
      },
      body: JSON.stringify({ datasetVersion: 'smoke-v1' }),
    });
    return response.status;
  });
  expect(start).toBe(403);
  expect(EXTERNAL_REQUESTS).toEqual([]);
});

test('admin starts offline runs, inspects per-case evidence and compares a baseline', async ({
  page,
}) => {
  await signIn(page, 'f53.admin');
  await page.goto('/admin/evaluations');
  await expect(page.getByTestId('admin-evaluations')).toHaveCount(1);
  await expect(page.getByTestId('admin-evaluations')).toBeVisible();
  await expect(page.getByTestId('evaluation-start-v1').last()).toBeVisible();

  await page.getByTestId('evaluation-start-v1').click();
  await expect(page.getByTestId('evaluation-detail')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('evaluation-offline-notice')).toContainText(
    'not live-model quality',
  );
  await expect(page.getByTestId('evaluation-metric-classification')).toContainText('100.0%');
  await expect(page.getByTestId('evaluation-case-v1-s-001-full-on-hand')).toBeVisible();
  const firstUrl = page.url();

  await page.goto('/admin/evaluations');
  await page.getByTestId('evaluation-start-v1').click();
  await expect(page.getByTestId('evaluation-detail')).toBeVisible({ timeout: 60_000 });
  const secondUrl = page.url();
  expect(secondUrl).not.toBe(firstUrl);

  await expect(page.getByTestId('evaluation-baseline')).toBeVisible();
  const options = page.getByTestId('evaluation-baseline').locator('option');
  await expect(options.first()).toHaveText('No baseline');
  await expect(options).toHaveCount(2);
  await page.getByTestId('evaluation-baseline').selectOption({ index: 1 });
  await expect(page.getByTestId('evaluation-baseline-report')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('evaluation-baseline-report')).toContainText(
    'Latency p95',
  );
  expect(EXTERNAL_REQUESTS).toEqual([]);
});
