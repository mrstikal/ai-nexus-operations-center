import { randomUUID } from 'node:crypto';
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
const testPassword = 'f57-e2e-password-only';
const webPort = requiredEnv('NEXUS_E2E_PORT');
const webOrigin = `http://127.0.0.1:${webPort}`;

const USERS = [
  { username: 'f57.admin', displayName: 'F57 Admin', roles: ['admin', 'viewer'] },
  { username: 'f57.operator', displayName: 'F57 Operator', roles: ['operator', 'viewer'] },
] as const;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:e2e F57`);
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
    application_name: 'f57-storage-e2e',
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

async function api(
  page: Page,
  method: 'GET' | 'POST',
  route: string,
  options: { body?: unknown; key?: string; csrf?: boolean } = {},
): Promise<{ status: number; body: Record<string, unknown> | null }> {
  return page.evaluate(
    async (input) => {
      let csrfToken = '';
      if (input.csrf) {
        const csrfResponse = await fetch('/api/v1/auth/csrf', {
          cache: 'no-store',
          credentials: 'same-origin',
        });
        csrfToken = ((await csrfResponse.json()) as { csrfToken?: string }).csrfToken ?? '';
      }
      const response = await fetch(input.route, {
        method: input.method,
        cache: 'no-store',
        credentials: 'same-origin',
        headers: {
          ...(input.body ? { 'content-type': 'application/json' } : {}),
          ...(input.csrf ? { 'x-csrf-token': csrfToken } : {}),
          ...(input.key ? { 'idempotency-key': input.key } : {}),
        },
        ...(input.body ? { body: JSON.stringify(input.body) } : {}),
      });
      const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      return { status: response.status, body };
    },
    { method, route, ...options },
  );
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

test('admin storage status, holds and retention runs require admin and CSRF', async ({ page }) => {
  await signIn(page, 'f57.admin');
  const status = await api(page, 'GET', '/api/v1/admin/storage');
  expect(status.status).toBe(200);
  const statusBody = status.body?.['status'] as Record<string, unknown> | undefined;
  expect(typeof statusBody?.['admissionCapBytes']).toBe('number');
  expect(typeof statusBody?.['usedBytes']).toBe('number');

  const holds = await api(page, 'GET', '/api/v1/admin/storage/holds');
  expect(holds.status).toBe(200);
  expect(Array.isArray(holds.body?.['holds'])).toBe(true);

  const withoutCsrf = await api(page, 'POST', '/api/v1/admin/storage/holds', {
    body: { subjectType: 'blob', subjectId: randomUUID(), reason: 'no csrf' },
  });
  expect(withoutCsrf.status).toBe(403);

  const invalid = await api(page, 'POST', '/api/v1/admin/storage/holds', {
    csrf: true,
    body: { subjectType: 'blob' },
  });
  expect(invalid.status).toBe(400);

  const created = await api(page, 'POST', '/api/v1/admin/storage/holds', {
    csrf: true,
    body: {
      subjectType: 'blob',
      subjectId: randomUUID(),
      reason: 'E2E evidence hold',
    },
  });
  expect(created.status).toBe(201);
  const holdId = (created.body?.['hold'] as Record<string, unknown> | undefined)?.['id'];
  expect(typeof holdId).toBe('string');

  const released = await api(
    page,
    'POST',
    `/api/v1/admin/storage/holds/${String(holdId)}/release`,
    { csrf: true },
  );
  expect(released.status).toBe(200);
  expect(
    (released.body?.['hold'] as Record<string, unknown> | undefined)?.['releasedAt'],
  ).toBeTruthy();

  const unknownRelease = await api(
    page,
    'POST',
    `/api/v1/admin/storage/holds/${randomUUID()}/release`,
    { csrf: true },
  );
  expect(unknownRelease.status).toBe(404);

  const stopped = await api(page, 'POST', '/api/v1/admin/storage/retention-runs', {
    csrf: true,
    key: randomUUID(),
    body: { mode: 'unknown' },
  });
  expect(stopped.status).toBe(400);

  const requested = await api(page, 'POST', '/api/v1/admin/storage/retention-runs', {
    csrf: true,
    key: randomUUID(),
    body: { mode: 'dry_run', batchSize: 10 },
  });
  expect(requested.status).toBe(202);
  const runId = (requested.body?.['run'] as Record<string, unknown> | undefined)?.['id'];
  expect(typeof runId).toBe('string');

  const read = await api(page, 'GET', `/api/v1/admin/storage/retention-runs/${String(runId)}`);
  expect(read.status).toBe(200);
  expect((read.body?.['run'] as Record<string, unknown> | undefined)?.['state']).toBe('pending');

  const unknownRun = await api(
    page,
    'GET',
    `/api/v1/admin/storage/retention-runs/${randomUUID()}`,
  );
  expect(unknownRun.status).toBe(404);
});

test('an operator cannot read storage or start retention', async ({ page }) => {
  await signIn(page, 'f57.operator');
  const status = await api(page, 'GET', '/api/v1/admin/storage');
  expect(status.status).toBe(403);
  const run = await api(page, 'POST', '/api/v1/admin/storage/retention-runs', {
    csrf: true,
    key: randomUUID(),
    body: { mode: 'dry_run' },
  });
  expect(run.status).toBe(403);
});
