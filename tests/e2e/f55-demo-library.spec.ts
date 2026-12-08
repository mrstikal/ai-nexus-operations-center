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
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const testPassword = 'f55-e2e-password-only';
const webPort = requiredEnv('NEXUS_E2E_PORT');
const webOrigin = `http://127.0.0.1:${webPort}`;

const USERS = [
  { username: 'f55.operator', displayName: 'F55 Operator', roles: ['operator', 'viewer'] },
  { username: 'f55.viewer', displayName: 'F55 Viewer', roles: ['viewer'] },
] as const;

const REQUIRED_VARIANTS = [
  'a-alt-supplier',
  'a-partial-stock',
  'a-wait-notify',
  'a-no-alternative',
  'a-ambiguous-po',
  'a-stale-stock',
  'b-exact',
  'b-rounding',
  'b-price-mismatch',
  'b-overquantity',
  'b-duplicate',
  'b-missing-receipt',
  'b-scan-review',
  'c-delay',
  'c-damage',
  'c-return',
  'c-billing',
  'c-address',
  'c-unknown-customer',
  'c-insufficient-stock',
  'inject-email',
  'inject-pdf',
  'inject-policy',
  'forged-approval',
  'cross-sandbox',
  'malformed-tool',
  'duplicate-event',
  'worker-crash',
  'provider-timeout',
  'rate-limit',
  'budget-exhausted',
  'receipt-timeout',
  'partial-action',
  'cancel-during-command',
] as const;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:e2e F55`);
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
    application_name: 'f55-demo-library-test',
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

async function apiLaunch(page: Page, scenarioId: string, key: string) {
  return page.evaluate(
    async (input) => {
      const csrfResponse = await fetch('/api/v1/auth/csrf', {
        cache: 'no-store',
        credentials: 'same-origin',
      });
      const csrf = (await csrfResponse.json()) as { csrfToken?: string };
      const response = await fetch(`/api/v1/demo/scenarios/${input.scenarioId}/launch`, {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrf.csrfToken ?? '',
          'idempotency-key': input.key,
        },
        body: '{}',
      });
      return { status: response.status };
    },
    { scenarioId, key },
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

async function scalar(sql: string, parameters: readonly unknown[] = []): Promise<number> {
  const result = await superuser.query<{ count: string }>(sql, [...parameters]);
  return Number(result.rows[0]?.count ?? '0');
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

test('discovers every family, cost mode and tour at 360px with the keyboard', async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await signIn(page, 'f55.operator');
  await page.goto('/demo');
  await expect(page.getByTestId('demo-launcher')).toBeVisible();
  await expect(page.getByTestId('demo-business-date')).toContainText('2026');
  await expect(page.getByTestId('demo-cost').first()).toContainText('zero inference cost');

  for (const variant of REQUIRED_VARIANTS) {
    await expect(page.getByTestId(`demo-variant-${variant}`)).toBeVisible();
  }
  for (const family of ['A', 'B', 'C', 'Safety', 'Recovery']) {
    await expect(page.getByTestId(`demo-family-${family}`)).toBeVisible();
  }

  const costPreview = page.getByTestId('demo-cost-preview');
  await expect(costPreview.getByTestId('demo-replay-actual')).toContainText('zero inference cost');
  await expect(costPreview.getByTestId('demo-live-maximum')).toContainText('USD 5.00');
  await expect(costPreview.getByTestId('demo-live-maximum')).toContainText('5000000 µUSD');
  await expect(costPreview.getByTestId('demo-live-estimate')).toContainText('unknown');
  await expect(costPreview.getByTestId('demo-live-disabled')).toContainText(
    'explicit per-operation preview and admission',
  );
  await expect(costPreview.getByTestId('demo-live-disabled')).toContainText('independent reviewer');
  await expect(page.getByRole('button', { name: /launch live/i })).toHaveCount(0);

  for (const tourId of ['overview-60s', 'supply-5m', 'reconciliation-5m', 'customer-5m']) {
    await expect(page.getByTestId(`tour-card-${tourId}`)).toBeVisible();
  }
  await expect(page.getByTestId('tour-steps-supply-5m')).toHaveText('9');
  await expect(page.getByTestId('tour-card-supply-5m')).toContainText('approver_ops');

  const overflowing = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('body *')]
      .filter((element) => {
        const box = element.getBoundingClientRect();
        return box.width > 0 && box.right > window.innerWidth + 1;
      })
      .slice(0, 8)
      .map(
        (element) =>
          `${element.tagName}.${element.className}: ${element.textContent?.slice(0, 60) ?? ''}`,
      ),
  );
  expect(overflowing).toEqual([]);

  const overviewStart = page.getByTestId('tour-start-overview-60s');
  await overviewStart.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(`${webOrigin}/`);
  await expect(page.getByTestId('demo-tour-dock')).toBeVisible();
  await expect(page.getByTestId('tour-title')).toContainText('Where you are');
  await page.getByTestId('tour-exit').click();
  await expect(page.getByTestId('demo-tour-dock')).toHaveCount(0);
});

test('launches scenario A with the keyboard and reports the used sandbox', async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await signIn(page, 'f55.operator');
  await page.goto('/demo');
  const launchButton = page.getByTestId('demo-launch-a-supplier-delay');
  await launchButton.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('demo-notice')).toBeVisible();
  await expect(page.getByTestId('demo-notice')).toContainText('Launch recorded');

  await page.reload();
  await expect(page.getByTestId('demo-used-a-supplier-delay')).toBeVisible();
  await expect(page.getByTestId('demo-used-a-supplier-delay')).toContainText('F56 safe reset');
  await expect(page.getByTestId('demo-launch-a-supplier-delay')).toBeDisabled();
  await expect(page.getByTestId('demo-launch-b-invoice-reconciliation')).toBeEnabled();

  const firstLaunch = await superuser.query<{ case_id: string; document_id: string }>(
    `SELECT case_id, document_id FROM nexus.demo_launches WHERE sandbox_id = $1`,
    [SANDBOX_ID],
  );
  expect(firstLaunch.rows).toHaveLength(1);
  expect(
    await scalar(
      `SELECT count(*) FROM nexus.documents WHERE sandbox_id = $1 AND id = $2 AND case_id = $3`,
      [SANDBOX_ID, firstLaunch.rows[0]!.document_id, firstLaunch.rows[0]!.case_id],
    ),
  ).toBe(1);

  const conflict = await apiLaunch(page, 'a-supplier-delay', randomUUID());
  expect(conflict.status).toBe(409);
  expect(await scalar(`SELECT count(*) FROM nexus.cases WHERE sandbox_id = $1`, [SANDBOX_ID])).toBe(
    1,
  );
  expect(await scalar(`SELECT count(*) FROM nexus.model_calls`)).toBe(0);
  expect(await scalar(`SELECT count(*) FROM nexus.action_executions`)).toBe(0);
});

test('a viewer can inspect the complete catalog but cannot launch', async ({ page }) => {
  await signIn(page, 'f55.viewer');
  await page.goto('/demo');
  await expect(page.getByTestId('demo-launcher')).toBeVisible();
  await expect(page.getByTestId('demo-variant-c-return')).toBeVisible();
  await expect(page.getByText('Launch requires the operator role').first()).toBeVisible();
  await expect(page.getByTestId('demo-launch-b-invoice-reconciliation')).toBeDisabled();

  const before = await scalar(`SELECT count(*) FROM nexus.cases WHERE sandbox_id = $1`, [
    SANDBOX_ID,
  ]);
  const denied = await apiLaunch(page, 'b-invoice-reconciliation', randomUUID());
  expect(denied.status).toBe(403);
  expect(await scalar(`SELECT count(*) FROM nexus.cases WHERE sandbox_id = $1`, [SANDBOX_ID])).toBe(
    before,
  );
});
