import { expect, test, type Page } from '@playwright/test';
import path from 'node:path';
import pg from 'pg';
import type { Role } from '@nexus/contracts';
import { RoleSchema } from '@nexus/contracts';
import { hashPassword } from '@nexus/application/identity/passwords';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createIdentityUser } from '@nexus/db/repositories/identity';

const { Client: PgClient } = pg;
const migrationsRoot = path.resolve('packages/db/migrations');

const testPassword = 'f83-e2e-password-only';
const webPort = requiredEnv('NEXUS_E2E_PORT');
const webOrigin = `http://127.0.0.1:${webPort}`;

const USERS = [
  { username: 'f83.operator', displayName: 'F83 Operator', roles: ['operator', 'viewer'] },
  { username: 'f83.viewer', displayName: 'F83 Viewer', roles: ['viewer'] },
] as const;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:e2e F83`);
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

test.beforeAll('F83 isolated admission users', async () => {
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
      migrations: loadMigrations(migrationsRoot),
    });
  } finally {
    await migrator.end();
  }
  const pool = createNexusPool('api', {
    NEXUS_DB_HOST: requiredEnv('NEXUS_TEST_PG_HOST'),
    NEXUS_DB_PORT: requiredEnv('NEXUS_TEST_PG_PORT'),
    NEXUS_DB_NAME: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    NEXUS_API_DB_USER: requiredEnv('NEXUS_TEST_NEXUS_API_USER'),
    NEXUS_API_DB_PASSWORD: requiredEnv('NEXUS_TEST_NEXUS_API_PASSWORD'),
  });
  try {
    const db = createNexusDb(pool);
    for (const user of USERS) {
      const roles: Role[] = RoleSchema.array().parse(user.roles);
      await createIdentityUser(db, {
        username: user.username,
        displayName: user.displayName,
        roles,
        password: await hashPassword(testPassword),
      }).catch((error: unknown) => {
        if (
          error instanceof Error &&
          /already|duplicate|unique/i.test(error.message)
        ) {
          return;
        }
        throw error;
      });
    }
  } finally {
    await pool.end();
  }
});

test('viewer, missing CSRF and operator replay admission follow the F83 boundary', async ({
  page,
}) => {
  const requestBody = {
    operationKind: 'supply',
    mode: 'replay',
    maxMicrousd: '100000',
    inputHash: 'a'.repeat(64),
  };

  await signIn(page, 'f83.viewer');
  const viewerPreview = await page.evaluate(async (body) => {
    const csrf = await fetch('/api/v1/auth/csrf', {
      credentials: 'same-origin',
      cache: 'no-store',
    }).then((response) => response.json() as Promise<{ csrfToken?: string }>);
    const response = await fetch('/api/v1/execution/previews', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': csrf.csrfToken ?? '',
      },
      body: JSON.stringify(body),
    });
    return response.status;
  }, requestBody);
  expect(viewerPreview).toBe(403);

  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(`${webOrigin}/login`);
  await signIn(page, 'f83.operator');

  const noCsrf = await page.evaluate(async (body) => {
    const response = await fetch('/api/v1/execution/previews', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return response.status;
  }, requestBody);
  expect(noCsrf).toBe(403);

  const admission = await page.evaluate(async (body) => {
    const csrf = await fetch('/api/v1/auth/csrf', {
      credentials: 'same-origin',
      cache: 'no-store',
    }).then((response) => response.json() as Promise<{ csrfToken?: string }>);
    const previewResponse = await fetch('/api/v1/execution/previews', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': csrf.csrfToken ?? '',
      },
      body: JSON.stringify(body),
    });
    const preview = (await previewResponse.json()) as {
      previewId?: string;
      mode?: string;
      maxMicrousd?: string;
      requiresConsent?: boolean;
      readiness?: { ready: boolean };
    };
    if (previewResponse.status !== 201 || !preview.previewId) {
      return { previewStatus: previewResponse.status, preview };
    }
    const admitResponse = await fetch('/api/v1/execution/admissions', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': csrf.csrfToken ?? '',
        'idempotency-key': 'f83-e2e-replay-admission',
      },
      body: JSON.stringify({
        previewId: preview.previewId,
        maxMicrousd: '0',
        consent: false,
      }),
    });
    return {
      previewStatus: previewResponse.status,
      preview,
      admitStatus: admitResponse.status,
      admission: (await admitResponse.json()) as {
        mode?: string;
        maxMicrousd?: string;
        idempotent?: boolean;
      },
    };
  }, requestBody);

  expect(admission.previewStatus).toBe(201);
  expect(admission.preview?.mode).toBe('replay');
  expect(admission.preview?.requiresConsent).toBe(false);
  expect(admission.preview?.maxMicrousd).toBe('0');
  expect(admission.admitStatus).toBe(201);
  expect(admission.admission?.mode).toBe('replay');
  expect(admission.admission?.maxMicrousd).toBe('0');
  expect(admission.admission?.idempotent).toBe(false);
});
