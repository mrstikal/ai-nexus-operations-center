import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Client } from 'pg';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  EnterpriseInvoiceContextResponseSchema,
  type EnterpriseInvoiceContextResponse,
  type ToolInvocationContext,
} from '@nexus/contracts';
import type { ToolRegistryPort } from '@nexus/application/ports/tools';
import {
  applyMigrations as applyEnterpriseMigrations,
  loadMigrations as loadEnterpriseMigrations,
} from '@nexus/enterprise-db/migrate';
import {
  INITIAL_ENTERPRISE_SANDBOX,
  loadSupplyFixtures,
  seedEnterpriseSupply,
} from '@nexus/enterprise-db/seed';
import { EnterpriseReadHttpClient } from '@nexus/integrations/enterprise/client';
import { createFinanceReadToolDefinitions } from '@nexus/integrations/tools/finance-reads';
import { createToolRegistry } from '@nexus/integrations/tools/registry';

const { Client: PgClient } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const simulatorEntry = path.join(root, 'apps/enterprise-sim/dist/main.js');
const fixturesDirectory = path.join(root, 'fixtures/company');
const fixtureFiles = [
  'products.json',
  'suppliers.json',
  'customers.json',
  'agreements.json',
  'purchase-orders.json',
  'sales-orders.json',
  'inventory.json',
  'deliveries.json',
  'invoices.json',
  'customer-terms.json',
  'communications.json',
] as const;
const SANDBOX_ID = INITIAL_ENTERPRISE_SANDBOX.id;
const SUPPLIER_BALTIC = '10000000-0000-4000-8000-000000000001';
const SUPPLIER_RHINE = '10000000-0000-4000-8000-000000000002';
const PO_1001 = '50000000-0000-4000-8000-000000000001';
const PO_1002 = '50000000-0000-4000-8000-000000000002';
const PRODUCT_DOCK = '20000000-0000-4000-8000-000000000003';
const PRODUCT_MONITOR_27 = '20000000-0000-4000-8000-000000000001';
const INVOICE_3001 = '62000000-0000-4000-8000-000000000001';
const INVOICE_3005 = '62000000-0000-4000-8000-000000000005';
const INVOICE_3010 = '62000000-0000-4000-8000-000000000010';
const INVOICE_3001_HASH = createHash('sha256')
  .update('F30-INVOICE-1', 'utf8')
  .digest('hex');

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:integration F30`);
  }
  return value;
}

function databaseClient(user: string, password: string): Client {
  return new PgClient({
    host: requiredEnv('NEXUS_TEST_PG_HOST'),
    port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
    database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    user,
    password,
    application_name: 'f30-finance-reads-test',
    connectionTimeoutMillis: 5000,
  });
}

function migratorClient(): Client {
  return databaseClient(
    requiredEnv('NEXUS_TEST_ENTERPRISE_MIGRATOR_USER'),
    requiredEnv('NEXUS_TEST_ENTERPRISE_MIGRATOR_PASSWORD'),
  );
}

async function withClient<T>(
  client: Client,
  operation: (value: Client) => Promise<T>,
): Promise<T> {
  await client.connect();
  try {
    return await operation(client);
  } finally {
    await client.end();
  }
}

interface SpawnedApp {
  child: ChildProcess;
  stdout: () => string;
  stderr: () => string;
  waitForOutput: (pattern: RegExp, timeoutMs?: number) => Promise<RegExpMatchArray>;
  stop: () => Promise<void>;
}

function spawnApp(entry: string, environment: Record<string, string>): SpawnedApp {
  if (!existsSync(entry)) {
    throw new Error(`Missing compiled entry ${entry}; run "pnpm build" before integration tests`);
  }
  const child = spawn(process.execPath, [entry], {
    cwd: root,
    env: { ...process.env, ...environment },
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
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
  });
  return {
    child,
    stdout: () => stdout,
    stderr: () => stderr,
    waitForOutput: (pattern, timeoutMs = 20_000) =>
      new Promise((resolve, reject) => {
        const started = Date.now();
        const timer = setInterval(() => {
          const match = pattern.exec(stdout);
          if (match) {
            clearInterval(timer);
            resolve(match);
            return;
          }
          if (Date.now() - started > timeoutMs) {
            clearInterval(timer);
            reject(new Error(`Timed out waiting for ${pattern}: ${stderr}`));
          }
        }, 25);
        void exited.then(() => {
          clearInterval(timer);
          if (!pattern.test(stdout)) {
            reject(new Error(`Process exited before ${pattern}: ${stderr}`));
          }
        });
      }),
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
      }
      await exited;
    },
  };
}

let app: SpawnedApp | null = null;
let appPort: number | null = null;
let readClient: EnterpriseReadHttpClient | null = null;
let registry: ToolRegistryPort | null = null;

function apiUrl(pathname: string): string {
  if (appPort === null) {
    throw new Error('Enterprise simulator is not running');
  }
  return `http://127.0.0.1:${appPort}${pathname}`;
}

async function getContext(
  query: Record<string, string>,
  sandbox: string = SANDBOX_ID,
): Promise<Response> {
  const params = new URLSearchParams(query);
  return fetch(apiUrl(`/v1/invoice-context?${params.toString()}`), {
    headers: {
      authorization: `Bearer ${requiredEnv('NEXUS_TEST_ENTERPRISE_READ_TOKEN')}`,
      'x-nexus-sandbox-id': sandbox,
      'x-correlation-id': `f30-${crypto.randomUUID()}`,
    },
    signal: AbortSignal.timeout(10_000),
  });
}

async function contextBody(
  query: Record<string, string>,
  sandbox: string = SANDBOX_ID,
): Promise<EnterpriseInvoiceContextResponse> {
  const response = await getContext(query, sandbox);
  const text = await response.text();
  expect(response.status, text).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  return EnterpriseInvoiceContextResponseSchema.parse(JSON.parse(text));
}

function invocation(overrides: Partial<ToolInvocationContext> = {}): ToolInvocationContext {
  return {
    requestId: 'f30-request',
    correlationId: 'f30-correlation',
    sandboxId: SANDBOX_ID,
    actor: { kind: 'human', id: 'local-operator', roles: ['operator'] },
    scenario: 'B',
    workflowStep: 'reconciliation.invoice',
    allowedToolNames: ['enterprise.get_invoice_context'],
    ...overrides,
  };
}

beforeAll(async () => {
  await withClient(migratorClient(), (client) =>
    applyEnterpriseMigrations(client, {
      schema: 'enterprise',
      migrations: loadEnterpriseMigrations(path.join(root, 'packages/enterprise-db/migrations')),
    }),
  );
  await withClient(migratorClient(), (client) =>
    seedEnterpriseSupply(client, { fixturesDirectory }),
  );

  const spawned = spawnApp(simulatorEntry, {
    PORT: '0',
    ENTERPRISE_DB_HOST: requiredEnv('NEXUS_TEST_PG_HOST'),
    ENTERPRISE_DB_PORT: requiredEnv('NEXUS_TEST_PG_PORT'),
    ENTERPRISE_DB_NAME: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    ENTERPRISE_APP_DB_USER: requiredEnv('NEXUS_TEST_ENTERPRISE_APP_USER'),
    ENTERPRISE_APP_DB_PASSWORD: requiredEnv('NEXUS_TEST_ENTERPRISE_APP_PASSWORD'),
    ENTERPRISE_SIM_READ_TOKEN: requiredEnv('NEXUS_TEST_ENTERPRISE_READ_TOKEN'),
    ENTERPRISE_SIM_COMMAND_TOKEN: requiredEnv('NEXUS_TEST_ENTERPRISE_COMMAND_TOKEN'),
  });
  app = spawned;
  const ready = await spawned.waitForOutput(/ENTERPRISE_SIM_READY port=(\d+)/);
  appPort = Number(ready[1]);
  readClient = new EnterpriseReadHttpClient({
    baseUrl: `http://127.0.0.1:${appPort}`,
    token: requiredEnv('NEXUS_TEST_ENTERPRISE_READ_TOKEN'),
    timeoutMs: 5_000,
  });
  registry = createToolRegistry(createFinanceReadToolDefinitions(readClient));
});

afterAll(async () => {
  await app?.stop();
});

describe('F30 finance read context', () => {
  it('returns the stored invoice, PO facts and registered deliveries for a known identity', async () => {
    const context = await contextBody({
      supplierId: SUPPLIER_BALTIC,
      invoiceNumber: 'INV-2026-3001',
    });
    expect(context.sandboxId).toBe(SANDBOX_ID);
    expect(context.businessEffectiveAt).toBe('2026-11-02T09:00:00.000Z');
    expect(context.supplier.reference).toBe('SUP-BALTIC');
    expect(context.invoice?.id).toBe(INVOICE_3001);
    expect(context.invoice?.status).toBe('staged');
    expect(context.invoice?.netMinor).toBe('92000');
    expect(context.invoice?.grossMinor).toBe('110400');
    expect(context.invoice?.lines).toHaveLength(1);
    expect(context.invoice?.documentKeys).toHaveLength(1);

    expect(context.purchaseOrder?.id).toBe(PO_1001);
    expect(context.purchaseOrder?.reference).toBe('PO-2026-1001');
    const dockLine = context.purchaseOrder?.lines.find(
      (line) => line.product.id === PRODUCT_DOCK,
    );
    expect(dockLine?.orderedQuantity).toBe(40);
    expect(dockLine?.receivedQuantity).toBe(10);
    expect(dockLine?.unreceivedQuantity).toBe(30);
    // The other non-void invoice on this PO (INV-2026-3009) supplies the prior total.
    expect(dockLine?.candidateInvoicedQuantity).toBe(10);
    expect(dockLine?.priorInvoicedQuantity).toBe(10);
    expect(dockLine?.totalInvoicedQuantity).toBe(20);
    expect(context.priorInvoicedTotalMinor).toBe('92500');

    expect(context.deliveries).toHaveLength(1);
    expect(context.deliveries[0]?.reference).toBe('DLV-2026-2001');
    expect(context.deliveries[0]?.status).toBe('registered');
    expect(context.deliveries[0]?.lines[0]?.product.id).toBe(PRODUCT_DOCK);
    expect(context.deliveries[0]?.lines[0]?.quantity).toBe(10);
  });

  it('separates prior non-void cumulative quantities from the current candidate', async () => {
    const context = await contextBody({
      supplierId: SUPPLIER_RHINE,
      invoiceNumber: 'INV-2026-3010',
    });
    expect(context.invoice?.id).toBe(INVOICE_3010);
    // The stored reference is "INV 2026/3010"; exact normalized lookup must find it.
    expect(context.invoice?.normalizedNumber).toBe('INV20263010');
    expect(context.invoice?.netMinor).toBe('1494000');
    const line = context.purchaseOrder?.lines.find(
      (candidate) => candidate.product.id === PRODUCT_MONITOR_27,
    );
    expect(line?.candidateInvoicedQuantity).toBe(60);
    expect(line?.priorInvoicedQuantity).toBe(80);
    expect(line?.totalInvoicedQuantity).toBe(140);
    expect(context.priorInvoicedTotalMinor).toBe('1432000');
    // The other invoice on PO-2026-1002 is staged and staged deliveries stay visible.
    expect(context.deliveries.map((delivery) => delivery.reference)).toEqual([
      'DLV-2026-2007',
    ]);
    expect(context.deliveries[0]?.status).toBe('staged');
  });

  it('detects duplicate normalized identity and identical document bytes without fuzzy matching', async () => {
    const byFormatting = await contextBody({
      supplierId: SUPPLIER_RHINE,
      invoiceNumber: 'inv 2026 / 3005',
    });
    expect(byFormatting.invoice?.id).toBe(INVOICE_3005);
    expect(byFormatting.identityMatches).toEqual([]);

    const byHash = await contextBody({
      supplierId: SUPPLIER_BALTIC,
      invoiceNumber: 'INV-2026-3011',
      documentContentSha256: INVOICE_3001_HASH,
    });
    expect(byHash.invoice).toBeNull();
    expect(byHash.identityMatches).toEqual([]);
    expect(byHash.contentHashMatches.map((invoice) => invoice.id)).toEqual([INVOICE_3001]);

    const unknown = await contextBody({
      supplierId: SUPPLIER_BALTIC,
      invoiceNumber: 'INV-2026-9999',
    });
    expect(unknown.invoice).toBeNull();
    expect(unknown.identityMatches).toEqual([]);
    expect(unknown.contentHashMatches).toEqual([]);

    const wrongSupplier = await getContext({
      supplierId: SUPPLIER_BALTIC,
      invoiceNumber: 'INV-2026-3005',
      invoiceId: INVOICE_3005,
    });
    expect(wrongSupplier.status).toBe(409);

    const wrongOrder = await getContext({
      supplierId: SUPPLIER_BALTIC,
      invoiceNumber: 'INV-2026-3001',
      purchaseOrderId: PO_1002,
    });
    expect(wrongOrder.status).toBe(409);
  });

  it('never returns another sandbox invoice', async () => {
    const otherSandbox = '00000000-0000-4000-8000-000000000002';
    const otherSupplier = '71000000-0000-4000-8000-000000000001';
    const otherInvoice = '72000000-0000-4000-8000-000000000001';
    await withClient(migratorClient(), async (client) => {
      await client.query(
        `INSERT INTO enterprise.sandboxes
           (id, name, status, business_effective_at, version, created_at, updated_at)
         VALUES ($1, 'F30 other sandbox', 'active', '2026-11-02T09:00:00Z', 0, now(), now())`,
        [otherSandbox],
      );
      await client.query(
        `INSERT INTO enterprise.suppliers
           (id, sandbox_id, reference, name, status, currency, version, created_at, updated_at)
         VALUES ($1, $2, 'SUP-OTHER', 'Other sandbox supplier', 'active', 'EUR', 1, now(), now())`,
        [otherSupplier, otherSandbox],
      );
      await client.query(
        `INSERT INTO enterprise.invoices
           (id, sandbox_id, reference, normalized_number, supplier_id, purchase_order_id,
            status, currency, invoice_date, net_minor, tax_minor, gross_minor, version,
            created_at, updated_at)
         VALUES ($1, $2, 'INV-2026-3001', 'INV20263001', $3, NULL, 'staged', 'EUR',
                 '2026-11-01T09:00:00Z', 99900, 19980, 119880, 1, now(), now())`,
        [otherInvoice, otherSandbox, otherSupplier],
      );
    });

    const other = await contextBody(
      { supplierId: otherSupplier, invoiceNumber: 'INV-2026-3001' },
      otherSandbox,
    );
    expect(other.invoice?.id).toBe(otherInvoice);
    expect(other.invoice?.netMinor).toBe('99900');

    const mine = await contextBody({
      supplierId: SUPPLIER_BALTIC,
      invoiceNumber: 'INV-2026-3001',
    });
    expect(mine.invoice?.id).toBe(INVOICE_3001);
    expect(mine.invoice?.netMinor).toBe('92000');

    const crossRead = await getContext({
      supplierId: otherSupplier,
      invoiceNumber: 'INV-2026-3001',
    });
    expect(crossRead.status).toBe(404);
    expect(((await crossRead.json()) as { code: string }).code).toBe('NOT_FOUND');
  });

  it('rejects malformed finance fixtures for currency, tax and overflow before writing', () => {
    const targets: Array<[string, (document: MutableInvoiceFile) => void]> = [
      ['currency', (document) => { document.items[0]!.currency = 'USD'; }],
      ['tax', (document) => { document.items[0]!.lines[0]!.taxMinor = '1'; }],
      ['overflow', (document) => { document.items[0]!.netMinor = '9999999999999'; }],
    ];
    for (const [label, mutate] of targets) {
      const directory = mkdtempSync(path.join(tmpdir(), 'f30-fixtures-'));
      try {
        for (const file of fixtureFiles) {
          cpSync(path.join(fixturesDirectory, file), path.join(directory, file));
        }
        const filePath = path.join(directory, 'invoices.json');
        const document = JSON.parse(readFileSync(filePath, 'utf8')) as MutableInvoiceFile;
        mutate(document);
        writeFileSync(filePath, JSON.stringify(document));
        expect(() => loadSupplyFixtures(directory), label).toThrow(
          'Invalid company fixture invoices.json',
        );
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  });

  it('exposes the exact finance read tool schema and no invoice write handler', async () => {
    expect(registry).not.toBeNull();
    const tools = registry!.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(['enterprise.get_invoice_context']);
    expect(tools[0]?.toolClass).toBe('read');
    expect(tools[0]?.supportedScenarios).toEqual(['B']);
    expect(tools[0]?.argumentSchemaId).toBe('enterprise.get_invoice_context.arguments.v1');

    const outcome = await registry!.executeTool(
      'enterprise.get_invoice_context',
      { supplierId: SUPPLIER_BALTIC, invoiceNumber: 'INV-2026-3001' },
      invocation(),
    );
    const parsed = EnterpriseInvoiceContextResponseSchema.parse(outcome.output);
    expect(parsed.invoice?.id).toBe(INVOICE_3001);

    const response = await fetch(apiUrl('/v1/commands/enterprise.mark_invoice_reconciled'), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${requiredEnv('NEXUS_TEST_ENTERPRISE_COMMAND_TOKEN')}`,
        'x-nexus-sandbox-id': SANDBOX_ID,
        'x-correlation-id': `f30-${crypto.randomUUID()}`,
        'content-type': 'application/json',
        'idempotency-key': crypto.randomUUID(),
      },
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(10_000),
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
  });
});

interface MutableInvoiceFile {
  items: Array<{
    currency: string;
    netMinor: string;
    lines: Array<{ taxMinor: string }>;
  }>;
}
