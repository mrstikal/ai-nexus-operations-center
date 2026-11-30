import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import type { Client } from 'pg';
import { RoleSchema, type Role } from '@nexus/contracts';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { createIdentityUser } from '@nexus/db/repositories/identity';
import { hashPassword } from '@nexus/application/identity/passwords';

const { Client: PgClient } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const testPassword = 'f56-e2e-password-only';
const webPort = requiredEnv('NEXUS_E2E_PORT');
const webOrigin = `http://127.0.0.1:${webPort}`;

const USERS = [
  { username: 'f56.admin', displayName: 'F56 Admin', roles: ['admin', 'viewer'] },
  { username: 'f56.operator', displayName: 'F56 Operator', roles: ['operator', 'viewer'] },
] as const;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:e2e F56`);
  }
  return value;
}

function pgConfig(user: string, password: string) {
  return {
    host: requiredEnv('NEXUS_TEST_PG_HOST'),
    port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
    database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    user,
    password,
    application_name: 'f56-reset-e2e',
    connectionTimeoutMillis: 5000,
  };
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
  superuser = new PgClient(
    pgConfig(
      requiredEnv('NEXUS_TEST_SUPERUSER_USER'),
      requiredEnv('NEXUS_TEST_SUPERUSER_PASSWORD'),
    ),
  );
  await superuser.connect();
  const migrator = new PgClient(
    pgConfig(
      requiredEnv('NEXUS_TEST_NEXUS_MIGRATOR_USER'),
      requiredEnv('NEXUS_TEST_NEXUS_MIGRATOR_PASSWORD'),
    ),
  );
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

test.describe.configure({ mode: 'serial' });

test('an admin can request a safe reset and inspect its persisted status', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await signIn(page, 'f56.admin');
  await page.goto('/demo');
  await expect(page.getByTestId('demo-reset')).toBeVisible();
  await page.getByTestId('demo-reset-reason').fill('E2E admin reset request');
  await page.getByTestId('demo-reset-submit').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('demo-reset-notice')).toBeVisible();
  await expect(page.getByTestId('demo-reset-status')).toContainText('pending');
  await expect(page.getByTestId('demo-reset')).toContainText('never deletes a volume');

  const rows = await superuser.query<{ state: string; step: string }>(
    'SELECT state, step FROM nexus.sandbox_resets ORDER BY created_at DESC LIMIT 1',
  );
  expect(rows.rows[0]).toMatchObject({ state: 'pending', step: 'maintenance' });
  const maintenance = await superuser.query<{ enabled: boolean }>(
    'SELECT enabled FROM nexus.maintenance_state',
  );
  expect(maintenance.rows[0]?.enabled).toBe(false);
});

test('an operator cannot see or call the reset control', async ({ page }) => {
  await signIn(page, 'f56.operator');
  await page.goto('/demo');
  await expect(page.getByTestId('demo-launcher')).toBeVisible();
  await expect(page.getByTestId('demo-reset')).toHaveCount(0);
  const status = await page.evaluate(async () => {
    const response = await fetch('/api/v1/demo/reset', {
      cache: 'no-store',
      credentials: 'same-origin',
    });
    return response.status;
  });
  expect(status).toBe(403);
});
