import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { expect } from '@playwright/test';
import pg from 'pg';
import type { Client } from 'pg';
import { RoleSchema, type Role } from '@nexus/contracts';
import { createFilePolicySource } from '@nexus/application/actions/policy-source';
import { hashPassword } from '@nexus/application/identity/passwords';
import { KnowledgeIngestService } from '@nexus/application/knowledge/ingest';
import { KnowledgePublishService } from '@nexus/application/knowledge/publish';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createIdentityUser } from '@nexus/db/repositories/identity';
import { createKnowledgeStore } from '@nexus/db/repositories/knowledge';
import {
  applyMigrations as applyEnterpriseMigrations,
  loadMigrations as loadEnterpriseMigrations,
} from '@nexus/enterprise-db/migrate';
import { seedEnterpriseSupply } from '@nexus/enterprise-db/seed';

const { Client: PgClient } = pg;

export const F65_ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
export const F65_PASSWORD = 'f65-local-test-password-only';
export const F65_SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
export const F65_WEB_ORIGIN = `http://127.0.0.1:${requiredF65Env('NEXUS_E2E_PORT')}`;

export const F65_USERS = [
  { username: 'f65.operator', displayName: 'F65 Operator', roles: ['operator', 'viewer'] },
  { username: 'f65.ops', displayName: 'F65 Ops Approver', roles: ['approver_ops', 'viewer'] },
  { username: 'f65.viewer', displayName: 'F65 Viewer', roles: ['viewer'] },
] as const;

export function requiredF65Env(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:e2e F65`);
  }
  return value;
}

export function f65PgConfig(user: string, password: string) {
  return {
    host: requiredF65Env('NEXUS_TEST_PG_HOST'),
    port: Number(requiredF65Env('NEXUS_TEST_PG_PORT')),
    database: requiredF65Env('NEXUS_TEST_PG_DATABASE'),
    user,
    password,
    application_name: 'f65-usability',
    connectionTimeoutMillis: 5000,
  };
}

export interface F65Environment {
  readonly superuser: Client;
  runStatusForCase(caseId: string): Promise<string | null>;
  latestDemoCase(scenarioId: string): Promise<string | null>;
  close(): Promise<void>;
}

export async function prepareF65Environment({
  enterprise,
}: {
  enterprise: boolean;
}): Promise<F65Environment> {
  const superuser = new PgClient(
    f65PgConfig(
      requiredF65Env('NEXUS_TEST_SUPERUSER_USER'),
      requiredF65Env('NEXUS_TEST_SUPERUSER_PASSWORD'),
    ),
  );
  await superuser.connect();
  const migrator = new PgClient(
    f65PgConfig(
      requiredF65Env('NEXUS_TEST_NEXUS_MIGRATOR_USER'),
      requiredF65Env('NEXUS_TEST_NEXUS_MIGRATOR_PASSWORD'),
    ),
  );
  await migrator.connect();
  try {
    await applyMigrations(migrator, {
      schema: 'nexus',
      migrations: loadMigrations(path.join(F65_ROOT, 'packages/db/migrations')),
    });
    if (enterprise) {
      const enterpriseMigrator = new PgClient(
        f65PgConfig(
          requiredF65Env('NEXUS_TEST_ENTERPRISE_MIGRATOR_USER'),
          requiredF65Env('NEXUS_TEST_ENTERPRISE_MIGRATOR_PASSWORD'),
        ),
      );
      await enterpriseMigrator.connect();
      try {
        await applyEnterpriseMigrations(enterpriseMigrator, {
          schema: 'enterprise',
          migrations: loadEnterpriseMigrations(path.join(F65_ROOT, 'packages/enterprise-db/migrations')),
        });
        await seedEnterpriseSupply(enterpriseMigrator, {
          fixturesDirectory: path.join(F65_ROOT, 'fixtures/company'),
        });
      } finally {
        await enterpriseMigrator.end();
      }
    }
  } finally {
    await migrator.end();
  }

  await superuser.query(
    `INSERT INTO nexus.sandboxes
       (id, name, status, business_effective_at, version, created_at, updated_at)
     VALUES ($1, 'F65 sandbox', 'active', '2026-11-02T09:00:00Z', 1,
             clock_timestamp(), clock_timestamp())
     ON CONFLICT (id) DO NOTHING`,
    [F65_SANDBOX_ID],
  );
  await superuser.query(
    `UPDATE nexus.active_sandbox
     SET sandbox_id = $1, updated_at = clock_timestamp()
     WHERE singleton = true`,
    [F65_SANDBOX_ID],
  );

  const seedPool = createNexusPool('api', {
    NEXUS_DB_HOST: requiredF65Env('NEXUS_TEST_PG_HOST'),
    NEXUS_DB_PORT: requiredF65Env('NEXUS_TEST_PG_PORT'),
    NEXUS_DB_NAME: requiredF65Env('NEXUS_TEST_PG_DATABASE'),
    NEXUS_API_DB_USER: requiredF65Env('NEXUS_TEST_NEXUS_API_USER'),
    NEXUS_API_DB_PASSWORD: requiredF65Env('NEXUS_TEST_NEXUS_API_PASSWORD'),
  });
  try {
    const identityDb = createNexusDb(seedPool);
    for (const user of F65_USERS) {
      const roles: Role[] = RoleSchema.array().parse(user.roles);
      await createIdentityUser(identityDb, {
        username: user.username,
        displayName: user.displayName,
        roles,
        password: await hashPassword(F65_PASSWORD),
      });
    }
  } finally {
    await seedPool.end();
  }

  return {
    superuser,
    async runStatusForCase(caseId: string) {
      const result = await superuser.query<{ status: string }>(
        `SELECT status FROM nexus.workflow_runs
         WHERE sandbox_id = $1 AND case_id = $2
         ORDER BY created_at DESC, id DESC LIMIT 1`,
        [F65_SANDBOX_ID, caseId],
      );
      return result.rows[0]?.status ?? null;
    },
    async latestDemoCase(scenarioId: string) {
      const result = await superuser.query<{ case_id: string }>(
        `SELECT case_id FROM nexus.demo_launches
         WHERE sandbox_id = $1 AND scenario_id = $2
         ORDER BY created_at DESC, id DESC LIMIT 1`,
        [F65_SANDBOX_ID, scenarioId],
      );
      return result.rows[0]?.case_id ?? null;
    },
    async close() {
      await superuser.end();
    },
  };
}

export async function publishF65Policy(): Promise<void> {
  const apiPool = createNexusPool('api', {
    NEXUS_DB_HOST: requiredF65Env('NEXUS_TEST_PG_HOST'),
    NEXUS_DB_PORT: requiredF65Env('NEXUS_TEST_PG_PORT'),
    NEXUS_DB_NAME: requiredF65Env('NEXUS_TEST_PG_DATABASE'),
    NEXUS_API_DB_USER: requiredF65Env('NEXUS_TEST_NEXUS_API_USER'),
    NEXUS_API_DB_PASSWORD: requiredF65Env('NEXUS_TEST_NEXUS_API_PASSWORD'),
  });
  try {
    const db = createNexusDb(apiPool);
    const policySource = createFilePolicySource({ cache: false });
    const knowledgeStore = createKnowledgeStore(db);
    const ingest = new KnowledgeIngestService(knowledgeStore, policySource);
    const ingested = await ingest.ingest({
      sandboxId: F65_SANDBOX_ID,
      kind: 'policy',
      policyId: 'northstar',
      sourcePath: 'fixtures/knowledge/northstar-v1.md',
      effectiveFrom: null,
      actorId: 'f65-test',
      requestId: randomUUID(),
      correlationId: randomUUID(),
    });
    const publish = new KnowledgePublishService(knowledgeStore, policySource);
    await publish.publish({
      sandboxId: F65_SANDBOX_ID,
      documentId: ingested.document.id,
      actorId: 'f65-test',
      requestId: randomUUID(),
      correlationId: randomUUID(),
    });
  } finally {
    await apiPool.end();
  }
}

export interface F65ReplayServices {
  readonly simulatorBaseUrl: string;
  readonly extractorBaseUrl: string;
  stop(): Promise<void>;
}

interface SpawnedProcess {
  readonly child: ChildProcess;
  output(): string;
  stop(): Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitForExit(child: ChildProcess, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
      resolve();
    }, timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function spawnReady(
  label: string,
  entry: string,
  env: Record<string, string | undefined>,
  readyPattern: RegExp,
): Promise<{ process: SpawnedProcess; match: RegExpExecArray }> {
  if (!existsSync(entry)) {
    throw new Error(`${label} is not compiled; run pnpm build first`);
  }
  const child = spawn(process.execPath, [entry], {
    cwd: F65_ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on('data', (chunk: string) => {
    stderr += chunk;
  });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const match = readyPattern.exec(stdout);
    if (match) {
      return {
        process: {
          child,
          output: () => `stdout:\n${stdout.slice(-4000)}\nstderr:\n${stderr.slice(-4000)}`,
          stop: () => waitForExit(child),
        },
        match,
      };
    }
    if (child.exitCode !== null) {
      throw new Error(`${label} exited before ready. stderr: ${stderr.slice(0, 3000)}`);
    }
    await sleep(50);
  }
  child.kill('SIGKILL');
  throw new Error(`${label} did not become ready. stderr: ${stderr.slice(0, 3000)}`);
}

export async function startF65ReplayServices(): Promise<F65ReplayServices> {
  const simulator = await spawnReady(
    'simulator',
    path.join(F65_ROOT, 'apps/enterprise-sim/dist/main.js'),
    {
      PORT: '0',
      ENTERPRISE_DB_HOST: requiredF65Env('NEXUS_TEST_PG_HOST'),
      ENTERPRISE_DB_PORT: requiredF65Env('NEXUS_TEST_PG_PORT'),
      ENTERPRISE_DB_NAME: requiredF65Env('NEXUS_TEST_PG_DATABASE'),
      ENTERPRISE_APP_DB_USER: requiredF65Env('NEXUS_TEST_ENTERPRISE_APP_USER'),
      ENTERPRISE_APP_DB_PASSWORD: requiredF65Env('NEXUS_TEST_ENTERPRISE_APP_PASSWORD'),
      ENTERPRISE_SIM_READ_TOKEN: requiredF65Env('NEXUS_TEST_ENTERPRISE_READ_TOKEN'),
      ENTERPRISE_SIM_COMMAND_TOKEN: requiredF65Env('NEXUS_TEST_ENTERPRISE_COMMAND_TOKEN'),
    },
    /ENTERPRISE_SIM_READY port=(\d+)/,
  );
  const extractor = await spawnReady(
    'extractor',
    path.join(F65_ROOT, 'apps/document-extractor/dist/main.js'),
    { PORT: '0' },
    /NEXUS_EXTRACTOR_READY port=(\d+)/,
  );
  const simulatorBaseUrl = `http://127.0.0.1:${simulator.match[1]}`;
  const extractorBaseUrl = `http://127.0.0.1:${extractor.match[1]}`;
  const worker = await spawnReady(
    'worker',
    path.join(F65_ROOT, 'apps/worker/dist/main.js'),
    {
      NEXUS_DB_HOST: requiredF65Env('NEXUS_TEST_PG_HOST'),
      NEXUS_DB_PORT: requiredF65Env('NEXUS_TEST_PG_PORT'),
      NEXUS_DB_NAME: requiredF65Env('NEXUS_TEST_PG_DATABASE'),
      NEXUS_WORKER_DB_USER: requiredF65Env('NEXUS_TEST_NEXUS_WORKER_USER'),
      NEXUS_WORKER_DB_PASSWORD: requiredF65Env('NEXUS_TEST_NEXUS_WORKER_PASSWORD'),
      NEXUS_RABBIT_HOST: requiredF65Env('NEXUS_TEST_RABBIT_HOST'),
      NEXUS_RABBIT_PORT: requiredF65Env('NEXUS_TEST_RABBIT_PORT'),
      NEXUS_RABBIT_USER: requiredF65Env('NEXUS_TEST_RABBIT_USER'),
      NEXUS_RABBIT_PASSWORD: requiredF65Env('NEXUS_TEST_RABBIT_PASSWORD'),
      NEXUS_RABBIT_VHOST: requiredF65Env('NEXUS_TEST_RABBIT_VHOST'),
      ENTERPRISE_SIM_BASE_URL: simulatorBaseUrl,
      ENTERPRISE_SIM_READ_TOKEN: requiredF65Env('NEXUS_TEST_ENTERPRISE_READ_TOKEN'),
      ENTERPRISE_SIM_COMMAND_TOKEN: requiredF65Env('NEXUS_TEST_ENTERPRISE_COMMAND_TOKEN'),
      NEXUS_EXTRACTOR_URL: extractorBaseUrl,
      NEXUS_BLOB_ROOT: path.resolve('.data/e2e-blobs'),
    },
    /NEXUS_WORKER_READY/,
  );

  return {
    simulatorBaseUrl,
    extractorBaseUrl,
    async stop() {
      await worker.process.stop();
      await extractor.process.stop();
      await simulator.process.stop();
    },
  };
}

export async function signInF65(page: Page, username: string): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(F65_PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(`${F65_WEB_ORIGIN}/`);
  await expect(page.getByTestId('account-name')).toBeVisible();
}

export async function switchF65User(page: Page, username: string): Promise<void> {
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(`${F65_WEB_ORIGIN}/login`);
  await signInF65(page, username);
}

export async function currentCsrfToken(page: Page): Promise<string> {
  const response = await page.evaluate(async () => {
    const result = await fetch('/api/v1/auth/csrf', { cache: 'no-store', credentials: 'same-origin' });
    return (await result.json()) as { csrfToken?: string };
  });
  return response.csrfToken ?? '';
}

export async function createF65Case(page: Page, title: string): Promise<string> {
  const csrfToken = await currentCsrfToken(page);
  const response = await page.evaluate(
    async ({ csrf, titleValue }) => {
      const result = await fetch('/api/v1/cases', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          'idempotency-key': crypto.randomUUID(),
        },
        body: JSON.stringify({
          title: titleValue,
          summary: 'F65 verification case for responsive and accessibility checks.',
          source: { type: 'text', identity: `f65-${crypto.randomUUID()}`, content: 'F65 synthetic source content.' },
        }),
      });
      return {
        status: result.status,
        body: (await result.json()) as { id?: string; case?: { id?: string } },
      };
    },
    { csrf: csrfToken, titleValue: title },
  );
  expect([200, 201, 202], JSON.stringify(response.body)).toContain(response.status);
  const caseId = response.body.id ?? response.body.case?.id;
  expect(typeof caseId).toBe('string');
  return caseId as string;
}
