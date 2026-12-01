import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Client } from 'pg';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CustomerContextResponseSchema,
  type CustomerContextResponse,
  type ToolInvocationContext,
} from '@nexus/contracts';
import type { ToolRegistryPort } from '@nexus/application/ports/tools';
import {
  applyMigrations as applyEnterpriseMigrations,
  loadMigrations as loadEnterpriseMigrations,
} from '@nexus/enterprise-db/migrate';
import {
  INITIAL_ENTERPRISE_SANDBOX,
  seedEnterpriseSupply,
} from '@nexus/enterprise-db/seed';
import { EnterpriseReadHttpClient } from '@nexus/integrations/enterprise/client';
import { createCustomerContextToolDefinitions } from '@nexus/integrations/tools/customer-context';
import { createToolRegistry } from '@nexus/integrations/tools/registry';

const { Client: PgClient } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const simulatorEntry = path.join(root, 'apps/enterprise-sim/dist/main.js');
const fixturesDirectory = path.join(root, 'fixtures/company');
const SANDBOX_ID = INITIAL_ENTERPRISE_SANDBOX.id;
const CUSTOMER_NORTHWIND = '30000000-0000-4000-8000-000000000001';
const CUSTOMER_HARBORVIEW = '30000000-0000-4000-8000-000000000008';
const ORDER_NORTHWIND_1 = '60000000-0000-4000-8000-000000000001';
const ORDER_BLUEHARBOR_1 = '60000000-0000-4000-8000-000000000002';
const ORDER_HARBORVIEW_DELIVERED = '60000000-0000-4000-8000-000000000008';
const OTHER_SANDBOX = '00000000-0000-4000-8000-000000000009';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:integration F36`);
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
    application_name: 'f36-customer-context-test',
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
  return fetch(apiUrl(`/v1/customer-context?${params.toString()}`), {
    headers: {
      authorization: `Bearer ${requiredEnv('NEXUS_TEST_ENTERPRISE_READ_TOKEN')}`,
      'x-nexus-sandbox-id': sandbox,
      'x-correlation-id': `f36-${randomUUID()}`,
    },
    signal: AbortSignal.timeout(10_000),
  });
}

async function contextBody(
  query: Record<string, string>,
  sandbox: string = SANDBOX_ID,
): Promise<CustomerContextResponse> {
  const response = await getContext(query, sandbox);
  const text = await response.text();
  expect(response.status, text).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  return CustomerContextResponseSchema.parse(JSON.parse(text));
}

function invocation(overrides: Partial<ToolInvocationContext> = {}): ToolInvocationContext {
  return {
    requestId: 'f36-request',
    correlationId: 'f36-correlation',
    sandboxId: SANDBOX_ID,
    actor: { kind: 'human', id: 'local-operator', roles: ['operator'] },
    scenario: 'C',
    workflowStep: 'customer.context',
    allowedToolNames: ['enterprise.get_customer_context'],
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
  registry = createToolRegistry(createCustomerContextToolDefinitions(readClient));
});

afterAll(async () => {
  await app?.stop();
});

describe('F36 customer read context', () => {
  it('returns the exact customer, current terms and ordered candidate history', async () => {
    const context = await contextBody({ customerId: CUSTOMER_NORTHWIND });
    expect(context.sandboxId).toBe(SANDBOX_ID);
    expect(context.businessEffectiveAt).toBe('2026-11-02T09:00:00.000Z');
    expect(context.customer.reference).toBe('CUS-NORTHWIND');
    expect(context.customer.name).toBe('Northwind Retail GmbH');
    expect(context.customer.status).toBe('active');
    expect(context.customer.version).toBe(3);
    expect(context.terms.returnWindowDays).toBe(30);
    expect(context.terms.replacementWindowDays).toBe(30);
    expect(context.terms.addressChangeAllowedBeforeDispatch).toBe(true);
    expect(context.terms.paymentTerms).toBe('Net 30 invoice terms');
    expect(context.terms.currency).toBe('EUR');

    // No order identifier was supplied and the customer has two orders.
    expect(context.orderMatch).toBe('ambiguous');
    expect(context.salesOrder).toBeNull();
    expect(context.delivery).toBeNull();
    expect(context.candidateOrders.map((order) => order.reference)).toEqual([
      'SO-2026-2001',
      'SO-2026-2013',
    ]);
    expect(context.candidateOrdersTruncated).toBe(false);
    expect(context.priorCommunicationCount).toBe(8);
    expect(context.communications).toHaveLength(8);
    expect(context.communications[0]?.subject).toBe('Re: Shipment tracking question');
    expect(context.communications[0]?.origin).toBe('seed_prior');
    expect(context.communications[0]?.seedTag).toBe('f36-prior-communications');
    expect(context.communicationNextCursor).toBeNull();

    const byReference = await contextBody({ customerReference: 'CUS-NORTHWIND' });
    expect(byReference.customer.id).toBe(CUSTOMER_NORTHWIND);
    expect(byReference.terms.id).toBe(context.terms.id);
  });

  it('selects one exact order with delivery facts and rejects an unknown order', async () => {
    const context = await contextBody({
      customerReference: 'CUS-HARBORVIEW',
      salesOrderReference: 'SO-2026-2008',
    });
    expect(context.customer.id).toBe(CUSTOMER_HARBORVIEW);
    expect(context.orderMatch).toBe('exact');
    expect(context.salesOrder?.id).toBe(ORDER_HARBORVIEW_DELIVERED);
    expect(context.salesOrder?.status).toBe('delivered');
    expect(context.salesOrder?.deliveredAt).toBe('2026-11-02T09:00:00.000Z');
    expect(context.salesOrder?.lines).toHaveLength(1);
    expect(context.delivery?.status).toBe('delivered');
    expect(context.delivery?.lines[0]?.quantity).toBe(context.salesOrder?.lines[0]?.quantity);
    expect(context.terms.returnWindowDays).toBe(30);

    const missing = await getContext({
      customerId: CUSTOMER_HARBORVIEW,
      salesOrderReference: 'SO-2026-9999',
    });
    expect(missing.status).toBe(404);
  });

  it('paginates prior communications newest-first without overlap', async () => {
    const first = await contextBody({
      customerId: CUSTOMER_NORTHWIND,
      communicationLimit: '5',
    });
    expect(first.communications).toHaveLength(5);
    expect(first.communicationNextCursor).not.toBeNull();
    expect(first.communications.map((item) => item.occurredAt)).toEqual([
      '2026-10-21T09:10:00.000Z',
      '2026-10-21T07:55:00.000Z',
      '2026-10-09T08:45:00.000Z',
      '2026-10-02T15:30:00.000Z',
      '2026-09-22T11:20:00.000Z',
    ]);

    const second = await contextBody({
      customerId: CUSTOMER_NORTHWIND,
      communicationLimit: '5',
      communicationCursor: first.communicationNextCursor ?? '',
    });
    expect(second.communications).toHaveLength(3);
    expect(second.communicationNextCursor).toBeNull();
    expect(second.communications[0]?.id).not.toBe(first.communications.at(-1)?.id);
    expect(
      second.communications.map((item) => item.occurredAt),
    ).toEqual([
      '2026-09-22T10:05:00.000Z',
      '2026-09-14T13:40:00.000Z',
      '2026-09-14T09:15:00.000Z',
    ]);
    const allIds = [
      ...first.communications.map((item) => item.id),
      ...second.communications.map((item) => item.id),
    ];
    expect(new Set(allIds).size).toBe(8);

    const invalid = await getContext({
      customerId: CUSTOMER_NORTHWIND,
      communicationCursor: 'not-a-cursor',
    });
    expect(invalid.status).toBe(400);
  });

  it('rejects stale versions, wrong-customer orders and conflicting identifiers', async () => {
    const staleCustomer = await getContext({
      customerId: CUSTOMER_NORTHWIND,
      customerVersion: '2',
    });
    expect(staleCustomer.status).toBe(409);

    const staleOrder = await getContext({
      customerId: CUSTOMER_NORTHWIND,
      salesOrderId: ORDER_NORTHWIND_1,
      salesOrderVersion: '1',
    });
    expect(staleOrder.status).toBe(409);

    const wrongCustomerOrder = await getContext({
      customerId: CUSTOMER_NORTHWIND,
      salesOrderId: ORDER_BLUEHARBOR_1,
    });
    expect(wrongCustomerOrder.status).toBe(409);

    const conflictingCustomers = await getContext({
      customerId: CUSTOMER_NORTHWIND,
      customerReference: 'CUS-BLUEHARBOR',
    });
    expect(conflictingCustomers.status).toBe(409);

    const conflictingOrders = await getContext({
      customerId: CUSTOMER_NORTHWIND,
      salesOrderId: ORDER_NORTHWIND_1,
      salesOrderReference: 'SO-2026-2013',
    });
    expect(conflictingOrders.status).toBe(409);

    const exact = await contextBody({
      customerId: CUSTOMER_NORTHWIND,
      salesOrderId: ORDER_NORTHWIND_1,
      salesOrderReference: 'SO-2026-2001',
      customerVersion: '3',
      salesOrderVersion: '2',
    });
    expect(exact.orderMatch).toBe('exact');
    expect(exact.salesOrder?.id).toBe(ORDER_NORTHWIND_1);
  });

  it('never returns another sandbox customer and exposes no write tool', async () => {
    await withClient(migratorClient(), async (client) => {
      await client.query(
        `INSERT INTO enterprise.sandboxes
           (id, name, status, business_effective_at, version, created_at, updated_at)
         VALUES ($1, 'F36 other sandbox', 'active', '2026-11-02T09:00:00Z', 0, now(), now())
         ON CONFLICT (id) DO NOTHING`,
        [OTHER_SANDBOX],
      );
      await client.query(
        `INSERT INTO enterprise.customers
           (id, sandbox_id, reference, name, status, version, created_at, updated_at)
         VALUES ('30000000-0000-4000-8000-000000000099', $1, 'CUS-OTHER', 'Other sandbox customer',
                 'active', 1, now(), now())
         ON CONFLICT (sandbox_id, id) DO NOTHING`,
        [OTHER_SANDBOX],
      );
    });

    const foreign = await getContext({
      customerId: '30000000-0000-4000-8000-000000000099',
    });
    expect(foreign.status).toBe(404);

    const tools = registry!.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(['enterprise.get_customer_context']);
    expect(tools[0]?.toolClass).toBe('read');
    expect(tools[0]?.supportedScenarios).toEqual(['C']);
    expect(tools[0]?.permission).toContain('operator');

    const outcome = await registry!.executeTool(
      'enterprise.get_customer_context',
      { customerId: CUSTOMER_NORTHWIND, salesOrderId: ORDER_NORTHWIND_1 },
      invocation(),
    );
    const parsed = CustomerContextResponseSchema.parse(outcome.output);
    expect(parsed.customer.id).toBe(CUSTOMER_NORTHWIND);
    expect(parsed.orderMatch).toBe('exact');
    await expect(
      registry!.executeTool(
        'enterprise.create_return_authorization',
        { salesOrderId: ORDER_NORTHWIND_1 },
        invocation(),
      ),
    ).rejects.toMatchObject({ code: 'TOOL_NOT_FOUND' });
  });

  it('is idempotent and keeps exactly 30 tagged prior communications', async () => {
    const repeated = await withClient(migratorClient(), (client) =>
      seedEnterpriseSupply(client, { fixturesDirectory }),
    );
    expect(repeated.inserted['customerTerms']).toBe(0);
    expect(repeated.inserted['customerCommunications']).toBe(0);

    await withClient(migratorClient(), async (client) => {
      const communicationCount = await client.query<{ count: string }>(
        `SELECT count(*) FROM enterprise.customer_communications
         WHERE sandbox_id = $1 AND record_origin = 'seed_prior'
           AND seed_tag = 'f36-prior-communications'`,
        [SANDBOX_ID],
      );
      expect(Number(communicationCount.rows[0]?.count)).toBe(30);

      const termsCount = await client.query<{ count: string }>(
        `SELECT count(*) FROM enterprise.customer_terms WHERE sandbox_id = $1`,
        [SANDBOX_ID],
      );
      expect(Number(termsCount.rows[0]?.count)).toBe(12);

      const wrongCustomer = await client.query<{ count: string }>(
        `SELECT count(*) FROM enterprise.customer_communications c
         JOIN enterprise.sales_orders o
           ON o.sandbox_id = c.sandbox_id AND o.id = c.sales_order_id
         WHERE c.sandbox_id = $1 AND o.customer_id <> c.customer_id`,
        [SANDBOX_ID],
      );
      expect(Number(wrongCustomer.rows[0]?.count)).toBe(0);
    });
  });
});
