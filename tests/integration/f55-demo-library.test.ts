import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { blobAdmissionBytesFromEnv } from '@nexus/application/documents/admission';
import { FileBlobStore } from '@nexus/application/documents/blob-store';
import { DocumentIntakeService } from '@nexus/application/documents/upload';
import {
  DemoCatalog,
  DemoFixtureUnavailableError,
  REQUIRED_DEMO_GUIDED_PATH_IDS,
  REQUIRED_DEMO_VARIANT_IDS,
} from '@nexus/application/demo/catalog';
import {
  DemoLaunchConflictError,
  DemoLauncher,
  type DemoStore,
} from '@nexus/application/demo/launcher';
import { IngressService } from '@nexus/application/ingress/service';
import { HistoricalCaseImportService } from '@nexus/application/memory/historical';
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
import { createDemoStore } from '@nexus/db/repositories/demo';
import { createDocumentStore } from '@nexus/db/repositories/documents';
import { createIngressStore } from '@nexus/db/repositories/ingress';
import { createMemoryStore } from '@nexus/db/repositories/memory';

const { Client: PgClient } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SANDBOX_ID = INITIAL_ENTERPRISE_SANDBOX.id;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:integration F55`);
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

let superuser: Client;
let apiPool: ReturnType<typeof createNexusPool>;
let blobRoot = '';
let catalog: DemoCatalog;
let launcher: DemoLauncher;
let demoStatusStore: DemoStore;

async function scalar(sql: string, parameters: readonly unknown[] = []): Promise<number> {
  const result = await superuser.query<{ count: string }>(sql, [...parameters]);
  return Number(result.rows[0]?.count ?? '0');
}

async function counts(entries: Record<string, string>): Promise<Record<string, number>> {
  const result: Record<string, number> = {};
  for (const [name, sql] of Object.entries(entries)) {
    result[name] = await scalar(sql);
  }
  return result;
}

beforeAll(async () => {
  superuser = new PgClient(
    pgConfig(requiredEnv('NEXUS_TEST_SUPERUSER_USER'), requiredEnv('NEXUS_TEST_SUPERUSER_PASSWORD')),
  );
  await superuser.connect();
  const migrator = new PgClient(
    pgConfig(
      requiredEnv('NEXUS_TEST_NEXUS_MIGRATOR_USER'),
      requiredEnv('NEXUS_TEST_NEXUS_MIGRATOR_PASSWORD'),
    ),
  );
  const enterpriseMigrator = new PgClient(
    pgConfig(
      requiredEnv('NEXUS_TEST_ENTERPRISE_MIGRATOR_USER'),
      requiredEnv('NEXUS_TEST_ENTERPRISE_MIGRATOR_PASSWORD'),
    ),
  );
  await migrator.connect();
  await enterpriseMigrator.connect();
  try {
    await applyMigrations(migrator, {
      schema: 'nexus',
      migrations: loadMigrations(path.join(root, 'packages/db/migrations')),
    });
    await applyEnterpriseMigrations(enterpriseMigrator, {
      schema: 'enterprise',
      migrations: loadEnterpriseMigrations(path.join(root, 'packages/enterprise-db/migrations')),
    });
    await seedEnterpriseSupply(enterpriseMigrator, {
      fixturesDirectory: path.join(root, 'fixtures/company'),
    });
  } finally {
    await enterpriseMigrator.end();
    await migrator.end();
  }

  apiPool = createNexusPool('api', runtimeEnv('api'));
  const apiDb = createNexusDb(apiPool);
  const historical = new HistoricalCaseImportService(createMemoryStore(apiDb));
  const raw = JSON.parse(
    readFileSync(path.join(root, 'fixtures/company/historical-cases.json'), 'utf8'),
  ) as unknown;
  const imported = await historical.import(raw);
  expect(imported.inserted).toBe(12);

  blobRoot = mkdtempSync(path.join(tmpdir(), 'nexus-f55-blobs-'));
  const blobs = new FileBlobStore({ root: blobRoot });
  catalog = await DemoCatalog.load(root);
  demoStatusStore = createDemoStore(apiDb);
  launcher = new DemoLauncher({
    catalog,
    store: demoStatusStore,
    documents: new DocumentIntakeService(createDocumentStore(apiDb), blobs, {
      blobAdmissionBytes: blobAdmissionBytesFromEnv(),
    }),
    ingress: new IngressService(createIngressStore(apiDb)),
    blobs,
  });
});

afterAll(async () => {
  await apiPool?.end();
  await superuser?.end();
  if (blobRoot !== '') {
    rmSync(blobRoot, { recursive: true, force: true });
  }
});

describe('F55 complete demo catalog', () => {
  it('lists every section 8.2 variant and guided path with existing sources', () => {
    expect(catalog.variants().map((variant) => variant.id).sort()).toEqual(
      [...REQUIRED_DEMO_VARIANT_IDS].sort(),
    );
    expect(catalog.guidedPaths().map((guided) => guided.id)).toEqual(
      expect.arrayContaining([...REQUIRED_DEMO_GUIDED_PATH_IDS]),
    );
    expect(
      catalog
        .list()
        .flatMap((scenario) => scenario.variantIds)
        .every((variantId) => catalog.variants().some((variant) => variant.id === variantId)),
    ).toBe(true);
    expect(() => catalog.find('b-scan-invoice-reconciliation')).toThrow(
      DemoFixtureUnavailableError,
    );
  });

  it('keeps the fresh seed baseline exact and separate from runtime effects', async () => {
    expect(
      await counts({
        products: 'SELECT count(*)::text FROM enterprise.products',
        suppliers: 'SELECT count(*)::text FROM enterprise.suppliers',
        customers: 'SELECT count(*)::text FROM enterprise.customers',
        purchaseOrders: 'SELECT count(*)::text FROM enterprise.purchase_orders',
        salesOrders: 'SELECT count(*)::text FROM enterprise.sales_orders',
        deliveries: 'SELECT count(*)::text FROM enterprise.deliveries',
        invoices: 'SELECT count(*)::text FROM enterprise.invoices',
        communications:
          "SELECT count(*)::text FROM enterprise.customer_communications WHERE seed_tag = 'f36-prior-communications'",
      }),
    ).toEqual({
      products: 12,
      suppliers: 6,
      customers: 12,
      purchaseOrders: 12,
      salesOrders: 24,
      deliveries: 8,
      invoices: 10,
      communications: 30,
    });

    expect(
      await counts({
        orphanSalesOrders:
          'SELECT count(*)::text FROM enterprise.sales_orders so LEFT JOIN enterprise.customers c ON c.sandbox_id = so.sandbox_id AND c.id = so.customer_id WHERE c.id IS NULL',
        orphanPurchaseOrders:
          'SELECT count(*)::text FROM enterprise.purchase_orders po LEFT JOIN enterprise.suppliers s ON s.sandbox_id = po.sandbox_id AND s.id = po.supplier_id WHERE s.id IS NULL',
        orphanDeliveries:
          'SELECT count(*)::text FROM enterprise.deliveries d LEFT JOIN enterprise.purchase_orders po ON po.sandbox_id = d.sandbox_id AND po.id = d.purchase_order_id WHERE po.id IS NULL',
        orphanInvoices:
          'SELECT count(*)::text FROM enterprise.invoices i LEFT JOIN enterprise.purchase_orders po ON po.sandbox_id = i.sandbox_id AND po.id = i.purchase_order_id WHERE i.purchase_order_id IS NOT NULL AND po.id IS NULL',
        orphanCommunications:
          'SELECT count(*)::text FROM enterprise.customer_communications cc LEFT JOIN enterprise.customers c ON c.sandbox_id = cc.sandbox_id AND c.id = cc.customer_id WHERE c.id IS NULL',
      }),
    ).toEqual({
      orphanSalesOrders: 0,
      orphanPurchaseOrders: 0,
      orphanDeliveries: 0,
      orphanInvoices: 0,
      orphanCommunications: 0,
    });

    expect(
      await counts({
        historicalCases: "SELECT count(*)::text FROM nexus.cases WHERE id::text LIKE '70000000-%'",
        historicalRuns:
          "SELECT count(*)::text FROM nexus.workflow_runs WHERE case_id::text LIKE '70000000-%'",
        historicalProposals:
          "SELECT count(*)::text FROM nexus.action_proposals WHERE case_id::text LIKE '70000000-%'",
        demoLaunches: `SELECT count(*)::text FROM nexus.demo_launches WHERE sandbox_id = '${SANDBOX_ID}'`,
        executions: 'SELECT count(*)::text FROM nexus.action_executions',
        modelCalls: 'SELECT count(*)::text FROM nexus.model_calls',
      }),
    ).toEqual({
      historicalCases: 12,
      historicalRuns: 0,
      historicalProposals: 0,
      demoLaunches: 0,
      executions: 0,
      modelCalls: 0,
    });
  });

  it('launches one complete A path and reports the used sandbox honestly', async () => {
    const actor = {
      kind: 'human' as const,
      id: randomUUID(),
      roles: ['operator' as const],
    };
    const launch = await launcher.launch({
      scenarioId: 'a-supplier-delay',
      idempotencyKey: randomUUID(),
      actor,
      requestId: randomUUID(),
      correlationId: randomUUID(),
    });
    expect(launch.deduplicated).toBe(false);
    expect(launch.caseStatus).toBe('new');

    const sandbox = await demoStatusStore.resolveActiveSandbox();
    expect('id' in sandbox && sandbox.id).toBe(SANDBOX_ID);
    const launches = await demoStatusStore.latestLaunches(
      SANDBOX_ID,
      catalog.list().map((scenario) => scenario.id),
    );
    const response = catalog.toResponse({
      sandbox: 'id' in sandbox ? sandbox : null,
      launches,
    });
    const launched = response.scenarios.find((scenario) => scenario.id === 'a-supplier-delay');
    expect(launched?.launchState).toBe('launched');
    expect(launched?.launchMessage).toContain('F56 safe reset');
    const untouched = response.scenarios.find(
      (scenario) => scenario.id === 'b-invoice-reconciliation',
    );
    expect(untouched?.launchState).toBe('fresh');

    await expect(
      launcher.launch({
        scenarioId: 'a-supplier-delay',
        idempotencyKey: randomUUID(),
        actor,
        requestId: randomUUID(),
        correlationId: randomUUID(),
      }),
    ).rejects.toBeInstanceOf(DemoLaunchConflictError);

    expect(
      await counts({
        products: 'SELECT count(*)::text FROM enterprise.products',
        purchaseOrders: 'SELECT count(*)::text FROM enterprise.purchase_orders',
        salesOrders: 'SELECT count(*)::text FROM enterprise.sales_orders',
        runtimeCases:
          "SELECT count(*)::text FROM nexus.cases WHERE id::text NOT LIKE '70000000-%'",
        demoLaunches: `SELECT count(*)::text FROM nexus.demo_launches WHERE sandbox_id = '${SANDBOX_ID}'`,
        executions: 'SELECT count(*)::text FROM nexus.action_executions',
        modelCalls: 'SELECT count(*)::text FROM nexus.model_calls',
      }),
    ).toEqual({
      products: 12,
      purchaseOrders: 12,
      salesOrders: 24,
      runtimeCases: 1,
      demoLaunches: 1,
      executions: 0,
      modelCalls: 0,
    });
  });
});
