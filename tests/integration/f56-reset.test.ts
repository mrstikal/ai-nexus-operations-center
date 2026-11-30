import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DemoResetRunner,
  DemoResetService,
  SandboxResetConflictError,
  type SandboxLifecyclePort,
  type SandboxResetStore,
} from '@nexus/application/demo/reset';
import { parseHistoricalCases } from '@nexus/application/memory/historical';
import {
  applyMigrations as applyEnterpriseMigrations,
  loadMigrations as loadEnterpriseMigrations,
} from '@nexus/enterprise-db/migrate';
import {
  INITIAL_ENTERPRISE_SANDBOX,
  seedEnterpriseSupply,
} from '@nexus/enterprise-db/seed';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createSandboxResetStore } from '@nexus/db/repositories/sandbox-reset';
import {
  SANDBOX_RESET_STEPS,
  type EnterpriseSandboxLifecycleReceipt,
} from '@nexus/contracts';

const { Client: PgClient } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const fixturesDirectory = path.join(root, 'fixtures/company');
const SANDBOX_ID = INITIAL_ENTERPRISE_SANDBOX.id;
const simulatorEntry = path.join(root, 'apps/enterprise-sim/dist/main.js');

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:integration F56`);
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
    application_name: 'f56-reset-test',
    connectionTimeoutMillis: 5000,
  };
}

function runtimeEnv(role: 'api' | 'worker'): NodeJS.ProcessEnv {
  const prefix = role === 'api' ? 'NEXUS_TEST_NEXUS_API' : 'NEXUS_TEST_NEXUS_WORKER';
  return {
    ...process.env,
    NEXUS_DB_HOST: requiredEnv('NEXUS_TEST_PG_HOST'),
    NEXUS_DB_PORT: requiredEnv('NEXUS_TEST_PG_PORT'),
    NEXUS_DB_NAME: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    [`NEXUS_${role.toUpperCase()}_DB_USER`]: requiredEnv(`${prefix}_USER`),
    [`NEXUS_${role.toUpperCase()}_DB_PASSWORD`]: requiredEnv(`${prefix}_PASSWORD`),
  };
}

interface SpawnedApp {
  child: ChildProcess;
  port: () => number;
  stop: () => Promise<void>;
}

function spawnSimulator(environment: Record<string, string>): Promise<SpawnedApp> {
  if (!existsSync(simulatorEntry)) {
    throw new Error(`Missing compiled entry ${simulatorEntry}; run "pnpm build" first`);
  }
  const child = spawn(process.execPath, [simulatorEntry], {
    cwd: root,
    env: { ...process.env, ...environment },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', () => undefined);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('The enterprise simulator did not start'));
    }, 20_000);
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
      const match = /ENTERPRISE_SIM_READY port=(\d+)/.exec(stdout);
      if (match) {
        clearTimeout(timer);
        resolve({
          child,
          port: () => Number(match[1]),
          stop: async () => {
            child.kill('SIGTERM');
            await new Promise<void>((done) => child.once('exit', () => done()));
          },
        });
      }
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

let superuser: Client;
let enterpriseMigrator: Client;
let workerPool: ReturnType<typeof createNexusPool>;
let store: SandboxResetStore;
let service: DemoResetService;

function historicalCases() {
  return parseHistoricalCases(
    JSON.parse(readFileSync(path.join(fixturesDirectory, 'historical-cases.json'), 'utf8')) as unknown,
  );
}

function lifecyclePort(calls: string[]): SandboxLifecyclePort {
  const receipt = (
    sandboxId: string,
    status: EnterpriseSandboxLifecycleReceipt['status'],
    priorStatus: EnterpriseSandboxLifecycleReceipt['priorStatus'],
    changed: boolean,
  ): EnterpriseSandboxLifecycleReceipt => ({
    sandboxId,
    status,
    priorStatus,
    changed,
  });
  const transition = async (
    sandboxId: string,
    target: EnterpriseSandboxLifecycleReceipt['status'],
  ): Promise<EnterpriseSandboxLifecycleReceipt> => {
    const result = await enterpriseMigrator.query<{ status: string }>(
      'SELECT status FROM enterprise.sandboxes WHERE id = $1',
      [sandboxId],
    );
    const priorStatus = result.rows[0]?.status as
      | EnterpriseSandboxLifecycleReceipt['status']
      | undefined;
    if (!priorStatus) {
      throw new Error('Enterprise sandbox missing');
    }
    if (priorStatus === target) {
      return receipt(sandboxId, target, priorStatus, false);
    }
    await enterpriseMigrator.query(
      `UPDATE enterprise.sandboxes SET status = $2, version = version + 1,
         updated_at = clock_timestamp(),
         retired_at = CASE WHEN $2 = 'retired' THEN clock_timestamp() ELSE retired_at END
       WHERE id = $1`,
      [sandboxId, target],
    );
    return receipt(sandboxId, target, priorStatus, true);
  };
  return {
    async freeze(sandboxId) {
      calls.push('freeze');
      if (sandboxId === SANDBOX_ID) {
        await enterpriseMigrator.query(
          "SELECT pg_advisory_xact_lock(hashtextextended('enterprise-command:' || $1, 0))",
          [sandboxId],
        );
      }
      return transition(sandboxId, 'frozen');
    },
    async seed(input) {
      calls.push('seed');
      const summary = await seedEnterpriseSupply(enterpriseMigrator, {
        fixturesDirectory,
        sandboxId: input.sandboxId,
        name: input.name,
        businessEffectiveAt: input.businessEffectiveAt,
        status: 'inactive',
      });
      return {
        ...receipt(input.sandboxId, 'inactive', null, true),
        entityCounts: { ...summary.inserted },
      };
    },
    async activate(sandboxId) {
      calls.push('activate');
      return transition(sandboxId, 'active');
    },
    async retire(sandboxId) {
      calls.push('retire');
      return transition(sandboxId, 'retired');
    },
  };
}

const runs = {
  async cancelNonTerminal() {
    return { cancelled: 0, remaining: 0 };
  },
};
const reconcile = { async processOnce() {} };

function runner(
  calls: string[],
  stopAfterStep?: (typeof SANDBOX_RESET_STEPS)[number],
) {
  return new DemoResetRunner(store, lifecyclePort(calls), runs, reconcile, {
    ownerId: 'f56-integration',
    leaseMs: 0,
    stopAfterStep,
    loadHistoricalCases: async () => historicalCases(),
  });
}

async function scalar(sql: string, parameters: readonly unknown[] = []): Promise<number> {
  const result = await superuser.query<{ count: string }>(sql, [...parameters]);
  return Number(result.rows[0]?.count ?? '0');
}

beforeAll(async () => {
  superuser = new PgClient(
    pgConfig(requiredEnv('NEXUS_TEST_SUPERUSER_USER'), requiredEnv('NEXUS_TEST_SUPERUSER_PASSWORD')),
  );
  const nexusMigrator = new PgClient(
    pgConfig(
      requiredEnv('NEXUS_TEST_NEXUS_MIGRATOR_USER'),
      requiredEnv('NEXUS_TEST_NEXUS_MIGRATOR_PASSWORD'),
    ),
  );
  enterpriseMigrator = new PgClient(
    pgConfig(
      requiredEnv('NEXUS_TEST_ENTERPRISE_MIGRATOR_USER'),
      requiredEnv('NEXUS_TEST_ENTERPRISE_MIGRATOR_PASSWORD'),
    ),
  );
  await superuser.connect();
  await nexusMigrator.connect();
  await enterpriseMigrator.connect();
  try {
    await applyMigrations(nexusMigrator, {
      schema: 'nexus',
      migrations: loadMigrations(path.join(root, 'packages/db/migrations')),
    });
    await applyEnterpriseMigrations(enterpriseMigrator, {
      schema: 'enterprise',
      migrations: loadEnterpriseMigrations(path.join(root, 'packages/enterprise-db/migrations')),
    });
    await seedEnterpriseSupply(enterpriseMigrator, { fixturesDirectory });
  } finally {
    await nexusMigrator.end();
  }
  workerPool = createNexusPool('worker', runtimeEnv('worker'));
  store = createSandboxResetStore(createNexusDb(workerPool));
  service = new DemoResetService(store);
});

afterAll(async () => {
  await workerPool?.end();
  await enterpriseMigrator?.end();
  await superuser?.end();
});

describe('F56 safe sandbox reset saga', () => {
  it('resumes at every step and switches to a fresh retired-safe generation', async () => {
    const key = randomUUID();
    const requested = await service.request({
      idempotencyKey: key,
      requestedBy: 'f56.admin',
      reason: 'integration reset',
    });
    const repeat = await service.request({
      idempotencyKey: key,
      requestedBy: 'f56.admin',
      reason: 'integration reset',
    });
    expect(repeat.id).toBe(requested.id);

    const calls: string[] = [];
    for (let index = 0; index < SANDBOX_RESET_STEPS.length; index += 1) {
      const step = SANDBOX_RESET_STEPS[index]!;
      const result = await runner(calls, step).processOnce();
      expect(result?.id).toBe(requested.id);
      expect(
        result?.failureCode,
        `${result?.failureCode ?? 'none'}: ${result?.failureDetail ?? ''}`,
      ).toBeNull();
      expect(result?.steps).toHaveLength(index + 1);
      expect(result?.state).toBe(index === SANDBOX_RESET_STEPS.length - 1 ? 'completed' : 'running');
    }

    const completed = await service.get(requested.id);
    expect(completed.state).toBe('completed');
    expect(completed.steps.map((step) => step.step)).toEqual([...SANDBOX_RESET_STEPS]);
    expect(calls).toEqual(['freeze', 'seed', 'activate', 'retire']);

    const newSandboxId = completed.targetSandboxId!;
    const newEnterpriseId = completed.targetEnterpriseSandboxId!;
    expect(newSandboxId).not.toBe(SANDBOX_ID);
    expect(
      await scalar('SELECT count(*)::text FROM nexus.maintenance_state WHERE enabled = true'),
    ).toBe(0);
    expect(
      await scalar('SELECT count(*)::text FROM nexus.active_sandbox WHERE sandbox_id = $1', [
        newSandboxId,
      ]),
    ).toBe(1);
    expect(
      await scalar("SELECT count(*)::text FROM nexus.sandboxes WHERE id = $1 AND status = 'active'", [
        newSandboxId,
      ]),
    ).toBe(1);
    expect(
      await scalar("SELECT count(*)::text FROM nexus.sandboxes WHERE id = $1 AND status = 'retired'", [
        SANDBOX_ID,
      ]),
    ).toBe(1);
    expect(
      await scalar("SELECT count(*)::text FROM enterprise.sandboxes WHERE id = $1 AND status = 'retired'", [
        SANDBOX_ID,
      ]),
    ).toBe(1);
    expect(
      await scalar("SELECT count(*)::text FROM enterprise.sandboxes WHERE id = $1 AND status = 'active'", [
        newEnterpriseId,
      ]),
    ).toBe(1);

    expect(
      await scalar(
        `SELECT count(*)::text FROM enterprise.products WHERE sandbox_id = '${newEnterpriseId}'`,
      ),
    ).toBe(12);
    expect(
      await scalar(
        `SELECT count(*)::text FROM enterprise.sales_orders WHERE sandbox_id = '${newEnterpriseId}'`,
      ),
    ).toBe(24);
    expect(
      await scalar(`SELECT count(*)::text FROM nexus.cases WHERE sandbox_id = '${newSandboxId}'`),
    ).toBe(12);
    expect(
      await scalar(
        `SELECT count(*)::text FROM nexus.workflow_runs WHERE sandbox_id = '${newSandboxId}'`,
      ),
    ).toBe(0);
    expect(
      await scalar(
        `SELECT count(*)::text FROM nexus.action_proposals WHERE sandbox_id = '${newSandboxId}'`,
      ),
    ).toBe(0);
    expect(
      await scalar(
        `SELECT count(*)::text FROM nexus.approval_decisions WHERE sandbox_id = '${newSandboxId}'`,
      ),
    ).toBe(0);
    expect(await scalar('SELECT count(*)::text FROM enterprise.command_receipts')).toBe(0);
  });

  it('deduplicates concurrent requests and rejects a second active saga', async () => {
    const results = await Promise.allSettled([
      service.request({
        idempotencyKey: randomUUID(),
        requestedBy: 'f56.admin',
        reason: 'concurrent one',
      }),
      service.request({
        idempotencyKey: randomUUID(),
        requestedBy: 'f56.admin',
        reason: 'concurrent two',
      }),
    ]);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(
      fulfilled,
      rejected.map((entry) => String((entry as PromiseRejectedResult).reason)).join(' | '),
    ).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const rejection = rejected[0] as PromiseRejectedResult;
    expect(rejection.reason).toBeInstanceOf(SandboxResetConflictError);

    const active = (fulfilled[0] as PromiseFulfilledResult<{ id: string }>).value;
    const completed = await runner([]).processOnce();
    expect(completed?.id).toBe(active.id);
    expect(
      completed?.state,
      `${completed?.failureCode ?? 'none'}: ${completed?.failureDetail ?? ''}`,
    ).toBe('completed');
  });

  it('pauses business mutations while maintenance is enabled and keeps reads/reset control open', async () => {
    const { MaintenanceGuard } = await import(
      '../../apps/api/src/demo/maintenance.guard.js'
    );
    const db = createNexusDb(workerPool);
    const guard = new MaintenanceGuard(db);
    const request = (method: string, url: string) =>
      ({
        switchToHttp: () => ({
          getRequest: () => ({ method, originalUrl: url }),
        }),
      }) as never;
    const requested = await service.request({
      idempotencyKey: randomUUID(),
      requestedBy: 'f56.admin',
      reason: 'maintenance gate',
    });
    await store.enterMaintenance(requested.id);

    await expect(guard.canActivate(request('POST', '/api/v1/cases'))).rejects.toMatchObject({
      code: 'DEPENDENCY_UNAVAILABLE',
    });
    await expect(guard.canActivate(request('POST', '/api/v1/approvals'))).rejects.toMatchObject({
      code: 'DEPENDENCY_UNAVAILABLE',
    });
    await expect(guard.canActivate(request('GET', '/api/v1/cases'))).resolves.toBe(true);
    await expect(guard.canActivate(request('POST', '/api/v1/demo/reset'))).resolves.toBe(true);

    await superuser.query(
      "UPDATE nexus.maintenance_state SET enabled = false, reset_id = NULL WHERE singleton = true",
    );
    await superuser.query(
      "UPDATE nexus.sandbox_resets SET state = 'completed', failure_code = NULL WHERE id = $1",
      [requested.id],
    );
  });

  it('exposes freeze, seed, activate and retire through the private lifecycle endpoints', async () => {
    const lifecycleToken = requiredEnv('NEXUS_TEST_ENTERPRISE_LIFECYCLE_TOKEN');
    const simulator = await spawnSimulator({
      PORT: '0',
      ENTERPRISE_DB_HOST: requiredEnv('NEXUS_TEST_PG_HOST'),
      ENTERPRISE_DB_PORT: requiredEnv('NEXUS_TEST_PG_PORT'),
      ENTERPRISE_DB_NAME: requiredEnv('NEXUS_TEST_PG_DATABASE'),
      ENTERPRISE_APP_DB_USER: requiredEnv('NEXUS_TEST_ENTERPRISE_APP_USER'),
      ENTERPRISE_APP_DB_PASSWORD: requiredEnv('NEXUS_TEST_ENTERPRISE_APP_PASSWORD'),
      ENTERPRISE_SIM_READ_TOKEN: requiredEnv('NEXUS_TEST_ENTERPRISE_READ_TOKEN'),
      ENTERPRISE_SIM_COMMAND_TOKEN: requiredEnv('NEXUS_TEST_ENTERPRISE_COMMAND_TOKEN'),
      ENTERPRISE_SIM_LIFECYCLE_TOKEN: lifecycleToken,
    });
    try {
      const origin = `http://127.0.0.1:${simulator.port()}`;
      const post = (route: string, body: unknown, token?: string) =>
        fetch(`${origin}/${route}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify(body),
        });
      const sandboxId = randomUUID();
      const seed = await post(
        'internal/sandboxes/seed',
        {
          sandboxId,
          name: 'F56 HTTP generation',
          businessEffectiveAt: INITIAL_ENTERPRISE_SANDBOX.businessEffectiveAt,
        },
        lifecycleToken,
      );
      const seedBody = (await seed.json()) as { status?: string; message?: string };
      expect(seed.status, seedBody.message ?? 'seed failed').toBe(201);
      expect(seedBody.status).toBe('inactive');

      const unauthorized = await post('internal/sandboxes/seed', {
        sandboxId: randomUUID(),
        name: 'denied',
        businessEffectiveAt: INITIAL_ENTERPRISE_SANDBOX.businessEffectiveAt,
      });
      expect(unauthorized.status).toBe(401);

      expect(
        (await post(`internal/sandboxes/${sandboxId}/activate`, { sandboxId }, lifecycleToken)).status,
      ).toBe(201);
      expect(
        (await post(`internal/sandboxes/${sandboxId}/freeze`, { sandboxId }, lifecycleToken)).status,
      ).toBe(201);
      const frozenAgain = await post(
        `internal/sandboxes/${sandboxId}/freeze`,
        { sandboxId },
        lifecycleToken,
      );
      expect(frozenAgain.status).toBe(201);
      expect((await frozenAgain.json() as { changed: boolean }).changed).toBe(false);
      expect(
        (await post(`internal/sandboxes/${sandboxId}/retire`, { sandboxId }, lifecycleToken)).status,
      ).toBe(201);
      expect(
        (await post(`internal/sandboxes/${sandboxId}/freeze`, { sandboxId }, lifecycleToken)).status,
      ).toBe(409);
    } finally {
      await simulator.stop();
    }
  });
});
