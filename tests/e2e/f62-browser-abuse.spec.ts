import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import type { Client } from 'pg';
import { RoleSchema, type Role } from '@nexus/contracts';
import { hashPassword } from '@nexus/application/identity/passwords';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createIdentityUser } from '@nexus/db/repositories/identity';

// F62 browser-abuse gate: the real web shell must not execute injected markup,
// must not expose the session token to scripts, and the proxy/API pair must
// reject cross-origin and CSRF-less mutations. It also checks that a foreign
// case identifier renders no foreign content.

const { Client: PgClient } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const sandboxId = '00000000-0000-4000-8000-000000000001';
const testPassword = 'f62-e2e-password-only';
const webPort = requiredEnv('NEXUS_E2E_PORT');
const webOrigin = `http://127.0.0.1:${webPort}`;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value === 'string' && value !== '') {
    return value;
  }
  throw new Error(`Missing ${name}; run this suite through pnpm test:e2e F62`);
}

function pgConfig(user: string, password: string) {
  return {
    host: requiredEnv('NEXUS_TEST_PG_HOST'),
    port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
    database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    user,
    password,
    application_name: 'f62-browser-abuse',
    connectionTimeoutMillis: 5000,
  };
}

let superuser: Client;
let seedPool: ReturnType<typeof createNexusPool> | null = null;
let foreignCaseId = '';
const foreignTitle = 'F62 FOREIGN SECRET CASE';

async function scalar(sql: string, parameters: unknown[] = []): Promise<number> {
  const result = await superuser.query<{ count: number }>(sql, parameters);
  return result.rows[0]?.count ?? 0;
}

async function signIn(page: Page, username: string): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(testPassword);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(`${webOrigin}/`);
  await expect(page.getByTestId('account-name')).toBeVisible();
}

async function csrfToken(page: Page): Promise<string> {
  const response = await page.evaluate(async () => {
    const csrf = await fetch('/api/v1/auth/csrf', {
      cache: 'no-store',
      credentials: 'same-origin',
    });
    return { status: csrf.status, body: await csrf.json() };
  });
  expect(response.status).toBe(200);
  const token = (response.body as { csrfToken?: string }).csrfToken;
  expect(token).toBeTruthy();
  return token ?? '';
}

test.describe.configure({ mode: 'serial', timeout: 180_000 });

test.beforeAll(async () => {
  if (!existsSync(path.join(root, 'apps/api/dist/main.js'))) {
    throw new Error('The compiled API is missing; run pnpm build');
  }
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
  await superuser.query(
    `INSERT INTO nexus.sandboxes
       (id, name, status, business_effective_at, version, created_at, updated_at)
     VALUES ($1, 'F62 browser sandbox', 'active', '2026-11-02T09:00:00Z', 1,
             clock_timestamp(), clock_timestamp())
     ON CONFLICT (id) DO NOTHING`,
    [sandboxId],
  );
  await superuser.query(
    `UPDATE nexus.active_sandbox
     SET sandbox_id = $1, updated_at = clock_timestamp()
     WHERE singleton = true`,
    [sandboxId],
  );
  seedPool = createNexusPool('api', {
    NEXUS_DB_HOST: requiredEnv('NEXUS_TEST_PG_HOST'),
    NEXUS_DB_PORT: requiredEnv('NEXUS_TEST_PG_PORT'),
    NEXUS_DB_NAME: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    NEXUS_API_DB_USER: requiredEnv('NEXUS_TEST_NEXUS_API_USER'),
    NEXUS_API_DB_PASSWORD: requiredEnv('NEXUS_TEST_NEXUS_API_PASSWORD'),
  });
  const identityDb = createNexusDb(seedPool);
  const roles: Role[] = RoleSchema.array().parse(['operator', 'viewer']);
  await createIdentityUser(identityDb, {
    username: 'f62e.operator',
    displayName: 'F62 E2E Operator',
    roles,
    password: await hashPassword(testPassword),
  });

  const foreignSandbox = randomUUID();
  await superuser.query(
    `INSERT INTO nexus.sandboxes
       (id, name, status, business_effective_at, version, created_at, updated_at)
     VALUES ($1, 'F62 browser foreign sandbox', 'active', '2026-11-02T09:00:00Z', 1,
             clock_timestamp(), clock_timestamp())`,
    [foreignSandbox],
  );
  foreignCaseId = randomUUID();
  await superuser.query(
    `INSERT INTO nexus.cases
       (id, sandbox_id, title, summary, status, version, created_at, updated_at)
     VALUES ($1, $2, $3, NULL, 'investigating', 1, clock_timestamp(), clock_timestamp())`,
    [foreignCaseId, foreignSandbox, foreignTitle],
  );
});

test.afterAll(async () => {
  await seedPool?.end();
  await superuser?.end();
});

test('rejects cross-origin and CSRF-less login attempts', async ({ page, request }) => {
  const crossOrigin = await request.post('/api/v1/auth/login', {
    headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
    data: { username: 'f62e.operator', password: testPassword },
  });
  expect(crossOrigin.status()).toBe(403);

  await page.goto('/login');
  const missingCsrf = await page.evaluate(async (password) => {
    const response = await fetch('/api/v1/auth/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'f62e.operator', password }),
    });
    return response.status;
  }, testPassword);
  expect(missingCsrf).toBe(403);
});

test('keeps the session cookie out of script reach and rejects markup input', async ({ page }) => {
  await signIn(page, 'f62e.operator');
  await expect(page.getByTestId('account-name')).toContainText('F62 E2E Operator');

  const cookies = await page.context().cookies();
  const sessionCookie = cookies.find((cookie) => cookie.name === 'nexus_session');
  expect(sessionCookie).toBeDefined();
  expect(sessionCookie?.httpOnly).toBe(true);
  expect(sessionCookie?.sameSite).toBe('Lax');
  expect(sessionCookie?.path).toBe('/');
  expect(await page.evaluate(() => document.cookie)).toBe('');
  const storage = await page.evaluate(() => ({
    local: { ...localStorage },
    session: { ...sessionStorage },
  }));
  expect(storage.local).toEqual({});
  expect(storage.session).toEqual({});

  const token = await csrfToken(page);
  const markupAttempt = await page.evaluate(
    async (input) => {
      const response = await fetch('/api/v1/cases', {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': input.token,
          'Idempotency-Key': input.key,
        },
        body: JSON.stringify({
          title: '<img src=x onerror=window.__f62Xss=true>',
          summary: '<script>window.__f62Xss=true</script>',
          source: { type: 'text', identity: input.identity, content: 'F62 synthetic source content.' },
        }),
      });
      return { status: response.status, body: await response.json() };
    },
    { token, key: randomUUID(), identity: `f62-e2e-markup-${randomUUID()}` },
  );
  expect(markupAttempt.status).toBe(400);
  expect((markupAttempt.body as { code?: string }).code).toBe('VALIDATION_FAILED');

  const missingCsrf = await page.evaluate(async (identity) => {
    const response = await fetch('/api/v1/cases', {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'F62 missing CSRF',
        summary: null,
        source: { type: 'text', identity, content: 'F62 synthetic source content.' },
      }),
    });
    return response.status;
  }, `f62-e2e-no-csrf-${randomUUID()}`);
  expect(missingCsrf).toBe(403);
});

test('renders hostile plain text inert on the case list', async ({ page }) => {
  await signIn(page, 'f62e.operator');
  const token = await csrfToken(page);
  const hostile = '<img src=x onerror=window.__f62Xss=true';
  const created = await page.evaluate(
    async (input) => {
      const response = await fetch('/api/v1/cases', {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': input.token,
          'Idempotency-Key': input.key,
        },
        body: JSON.stringify({
          title: input.title,
          summary: input.summary,
          source: { type: 'text', identity: input.identity, content: 'F62 synthetic source content.' },
        }),
      });
      return { status: response.status, body: await response.json() };
    },
    {
      token,
      key: randomUUID(),
      title: hostile,
      summary: 'Hostile summary text is displayed literally.',
      identity: `f62-e2e-hostile-${randomUUID()}`,
    },
  );
  expect(created.status).toBe(202);

  let dialogSeen = false;
  page.on('dialog', async (dialog) => {
    dialogSeen = true;
    await dialog.dismiss();
  });
  await page.goto('/cases');
  await expect(page.getByTestId('case-table')).toBeVisible();
  await expect(page.getByTestId('case-table')).toContainText('onerror=window.__f62Xss=true');
  expect(dialogSeen).toBe(false);
  expect(await page.evaluate(() => (window as { __f62Xss?: boolean }).__f62Xss)).toBeUndefined();
  expect(await page.locator('img[src="x"]').count()).toBe(0);
});

test('does not disclose a foreign case through the workbench URL', async ({ page }) => {
  await signIn(page, 'f62e.operator');
  const response = await page.goto(`/cases/${foreignCaseId}`);
  expect(response?.status()).toBeLessThan(500);
  await page.waitForLoadState('load');
  const content = await page.locator('body').innerText();
  expect(content).not.toContain(foreignTitle);
  expect(await page.evaluate(() => document.cookie)).toBe('');
});

test('records no case or approval for a rejected cross-site mutation', async ({ request }) => {
  const before = await scalar('SELECT count(*)::int AS count FROM nexus.cases');
  const response = await request.post('/api/v1/cases', {
    headers: {
      Origin: 'https://evil.example',
      'Content-Type': 'application/json',
      'Idempotency-Key': randomUUID(),
    },
    data: {
      title: 'F62 cross-site create',
      summary: null,
      source: { type: 'text', identity: `f62-e2e-cross-site-${randomUUID()}`, content: 'F62 synthetic source content.' },
    },
  });
  expect(response.status()).toBe(401);
  const after = await scalar('SELECT count(*)::int AS count FROM nexus.cases');
  expect(after).toBe(before);
  expect(await scalar('SELECT count(*)::int AS count FROM nexus.approval_decisions')).toBe(0);
});
