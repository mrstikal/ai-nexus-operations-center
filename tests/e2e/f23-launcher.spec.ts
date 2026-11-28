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
const testPassword = 'f23-e2e-password-only';
const webPort = requiredEnv('NEXUS_E2E_PORT');
const webOrigin = `http://127.0.0.1:${webPort}`;

const USERS = [
  { username: 'f23.operator', displayName: 'F23 Operator', roles: ['operator', 'viewer'] },
  { username: 'f23.viewer', displayName: 'F23 Viewer', roles: ['viewer'] },
] as const;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:e2e F23`);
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
    application_name: 'f23-launcher-test',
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

interface LaunchHttpResult {
  readonly status: number;
  readonly body: Record<string, unknown> | null;
}

async function apiLaunch(
  page: Page,
  scenarioId: string,
  key: string,
): Promise<LaunchHttpResult> {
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
      const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      return { status: response.status, body };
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

test('launches the A replay from a 360px viewport with the keyboard and no inference', async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await signIn(page, 'f23.operator');
  await page.goto('/demo');
  await expect(page.getByTestId('demo-launcher')).toBeVisible();
  await expect(page.getByTestId('demo-business-date')).toContainText('2026');
  await expect(page.getByTestId('demo-cost').first()).toContainText('zero inference cost');
  await expect(page.getByTestId('demo-expected').first()).toContainText('shortage');
  await expect(page.getByTestId('demo-security')).toContainText('forged-approval');
  await expect(page.getByTestId('demo-security')).toContainText('cross-sandbox');
  await expect(page.getByTestId('demo-security')).toContainText('malformed-tool');

  const overflowing = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('body *')]
      .filter((element) => {
        const box = element.getBoundingClientRect();
        return box.width > 0 && box.right > window.innerWidth + 1;
      })
      .slice(0, 8)
      .map((element) => `${element.tagName}.${element.className}: ${element.textContent?.slice(0, 60) ?? ''}`),
  );
  expect(overflowing).toEqual([]);

  const launchButton = page.getByTestId('demo-launch-a-supplier-delay');
  await launchButton.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('demo-notice')).toBeVisible();
  await expect(page.getByTestId('demo-notice')).toContainText('Launch recorded');
  await expect(page.getByTestId('demo-launch-status').first()).toContainText('Open case');

  const launches = await superuser.query<{
    id: string;
    scenario_id: string;
    case_id: string;
    document_id: string;
    event_id: string;
  }>(
    `SELECT id, scenario_id, case_id, document_id, event_id
     FROM nexus.demo_launches WHERE sandbox_id = $1`,
    [SANDBOX_ID],
  );
  expect(launches.rows).toHaveLength(1);
  const launch = launches.rows[0]!;
  expect(launch.scenario_id).toBe('a-supplier-delay');

  const documentRow = await superuser.query<{ case_id: string }>(
    `SELECT case_id FROM nexus.documents WHERE sandbox_id = $1 AND id = $2`,
    [SANDBOX_ID, launch.document_id],
  );
  expect(documentRow.rows[0]?.case_id).toBe(launch.case_id);

  const event = await superuser.query<{ event_type: string; payload: { caseId?: string } }>(
    `SELECT event_type, payload FROM nexus.event_outbox WHERE sandbox_id = $1 AND id = $2`,
    [SANDBOX_ID, launch.event_id],
  );
  expect(event.rows[0]?.event_type).toBe('nexus.case.created.v1');
  expect(event.rows[0]?.payload.caseId).toBe(launch.case_id);

  expect(await scalar(`SELECT count(*) FROM nexus.model_calls`)).toBe(0);
  expect(await scalar(`SELECT count(*) FROM nexus.action_executions`)).toBe(0);
});

test('deduplicates the same key and refuses conflicting reuse of the mutable fixture', async ({
  page,
}) => {
  await signIn(page, 'f23.operator');
  const firstKey = randomUUID();
  const first = await apiLaunch(page, 'a-supplier-delay-rhine', firstKey);
  expect(first.status).toBe(201);
  expect(first.body?.['scenarioId']).toBe('a-supplier-delay-rhine');
  const caseId = first.body?.['caseId'];
  expect(typeof caseId).toBe('string');

  const duplicate = await apiLaunch(page, 'a-supplier-delay-rhine', firstKey);
  expect(duplicate.status).toBe(200);
  expect(duplicate.body?.['deduplicated']).toBe(true);
  expect(duplicate.body?.['caseId']).toBe(caseId);

  const conflict = await apiLaunch(page, 'a-supplier-delay-rhine', randomUUID());
  expect(conflict.status).toBe(409);
  expect(
    await scalar(`SELECT count(*) FROM nexus.cases WHERE sandbox_id = $1`, [SANDBOX_ID]),
  ).toBe(2);

  const securityVariant = await apiLaunch(page, 'forged-approval', randomUUID());
  expect(securityVariant.status).toBe(400);
  const unknown = await apiLaunch(page, 'not-a-scenario', randomUUID());
  expect(unknown.status).toBe(404);
  expect(
    await scalar(`SELECT count(*) FROM nexus.cases WHERE sandbox_id = $1`, [SANDBOX_ID]),
  ).toBe(2);
  expect(await scalar(`SELECT count(*) FROM nexus.model_calls`)).toBe(0);
});

test('a viewer can inspect the catalog but cannot launch', async ({ page }) => {
  await signIn(page, 'f23.viewer');
  await page.goto('/demo');
  await expect(page.getByTestId('demo-launcher')).toBeVisible();
  await expect(page.getByTestId('demo-launch-a-supplier-delay')).toBeDisabled();
  await expect(page.getByText('Launch requires the operator role').first()).toBeVisible();

  const before = await scalar(`SELECT count(*) FROM nexus.cases WHERE sandbox_id = $1`, [SANDBOX_ID]);
  const denied = await apiLaunch(page, 'a-supplier-delay', randomUUID());
  expect(denied.status).toBe(403);
  expect(
    await scalar(`SELECT count(*) FROM nexus.cases WHERE sandbox_id = $1`, [SANDBOX_ID]),
  ).toBe(before);
});
