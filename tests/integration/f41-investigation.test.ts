import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Client } from 'pg';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CustomerClaimSchema,
  CustomerInvestigationSchema,
  type CustomerClaim,
} from '@nexus/contracts';
import {
  investigateCustomerClaim,
  type CustomerBillingEvidence,
  type CustomerLinkedEvidencePort,
} from '@nexus/application/scenarios/customer/investigation';
import { EnterpriseReadHttpClient } from '@nexus/integrations/enterprise/client';
import {
  applyMigrations as applyEnterpriseMigrations,
  loadMigrations as loadEnterpriseMigrations,
} from '@nexus/enterprise-db/migrate';
import {
  INITIAL_ENTERPRISE_SANDBOX,
  seedEnterpriseSupply,
} from '@nexus/enterprise-db/seed';

const { Client: PgClient } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const simulatorEntry = path.join(root, 'apps/enterprise-sim/dist/main.js');
const fixturesDirectory = path.join(root, 'fixtures/company');
const scenariosDirectory = path.join(root, 'fixtures/scenarios');
const SANDBOX_ID = INITIAL_ENTERPRISE_SANDBOX.id;
const HARBORVIEW_ORDER = '60000000-0000-4000-8000-000000000008';
const HARBORVIEW_LINE = '61000000-0000-4000-8000-000000000009';
const PRODUCT_MONITOR_24 = '20000000-0000-4000-8000-000000000002';
const CEDARPINE_ORDER = '60000000-0000-4000-8000-000000000016';
const CEDARPINE_LINE = '61000000-0000-4000-8000-000000000017';
const PRODUCT_SMALL = '20000000-0000-4000-8000-000000000009';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:integration F41`);
  }
  return value;
}

function pgClient(user: string, password: string): Client {
  return new PgClient({
    host: requiredEnv('NEXUS_TEST_PG_HOST'),
    port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
    database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    user,
    password,
    application_name: 'f41-investigation-test',
    connectionTimeoutMillis: 5000,
  });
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
let db: Client | null = null;
let readClient: EnterpriseReadHttpClient | null = null;
let billingEvidence: CustomerBillingEvidence | null = null;

function database(): Client {
  if (!db) {
    throw new Error('Database client is not connected');
  }
  return db;
}

function fixture(id: string): CustomerClaim {
  const document = JSON.parse(
    readFileSync(path.join(scenariosDirectory, `${id}.json`), 'utf8'),
  ) as { claim: unknown };
  return CustomerClaimSchema.parse(document.claim);
}

async function investigate(claim: CustomerClaim) {
  if (!readClient) {
    throw new Error('Read client is not ready');
  }
  const linkedEvidence: CustomerLinkedEvidencePort = {
    async findBillingEvidence() {
      return billingEvidence;
    },
  };
  return CustomerInvestigationSchema.parse(
    await investigateCustomerClaim(
      claim,
      {
        sandboxId: SANDBOX_ID,
        correlationId: `f41-${randomUUID()}`,
        timeoutMs: 5_000,
      },
      { enterprise: readClient, linkedEvidence },
    ),
  );
}

async function insertDamagedReturn(input: {
  orderId: string;
  lineId: string;
  productId: string;
  quantity: number;
}): Promise<void> {
  const order = await database().query<{ customer_id: string }>(
    `SELECT customer_id FROM enterprise.sales_orders
     WHERE sandbox_id = $1 AND id = $2`,
    [SANDBOX_ID, input.orderId],
  );
  const customerId = order.rows[0]?.customer_id;
  if (!customerId) {
    throw new Error('Order customer is missing');
  }
  const rmaId = randomUUID();
  await database().query(
    `INSERT INTO enterprise.return_authorizations
       (id, sandbox_id, customer_id, sales_order_id, delivery_id, status, version,
        created_at, updated_at)
     VALUES ($1, $2, $3, $4, $4, 'authorized', 1, clock_timestamp(), clock_timestamp())`,
    [rmaId, SANDBOX_ID, customerId, input.orderId],
  );
  await database().query(
    `INSERT INTO enterprise.return_authorization_lines
       (id, sandbox_id, return_authorization_id, sales_order_line_id, product_id,
        quantity, reason, version, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'damaged', 1, clock_timestamp(), clock_timestamp())`,
    [randomUUID(), SANDBOX_ID, rmaId, input.lineId, input.productId, input.quantity],
  );
}

async function insertPriorReplacement(input: {
  orderId: string;
  lineId: string;
  productId: string;
  quantity: number;
}): Promise<void> {
  const order = await database().query<{ customer_id: string }>(
    `SELECT customer_id FROM enterprise.sales_orders
     WHERE sandbox_id = $1 AND id = $2`,
    [SANDBOX_ID, input.orderId],
  );
  const customerId = order.rows[0]?.customer_id;
  if (!customerId) {
    throw new Error('Order customer is missing');
  }
  const shipmentId = randomUUID();
  await database().query(
    `INSERT INTO enterprise.replacement_shipments
       (id, sandbox_id, customer_id, sales_order_id, delivery_id, verified_address_ref,
        status, version, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $4, $4, 'allocated', 1, clock_timestamp(), clock_timestamp())`,
    [shipmentId, SANDBOX_ID, customerId, input.orderId],
  );
  await database().query(
    `INSERT INTO enterprise.replacement_shipment_lines
       (id, sandbox_id, replacement_shipment_id, sales_order_line_id, product_id,
        quantity, version, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, 1, clock_timestamp(), clock_timestamp())`,
    [randomUUID(), SANDBOX_ID, shipmentId, input.lineId, input.productId, input.quantity],
  );
}

async function withMigrator<T>(operation: (client: Client) => Promise<T>): Promise<T> {
  const client = pgClient(
    requiredEnv('NEXUS_TEST_ENTERPRISE_MIGRATOR_USER'),
    requiredEnv('NEXUS_TEST_ENTERPRISE_MIGRATOR_PASSWORD'),
  );
  await client.connect();
  try {
    return await operation(client);
  } finally {
    await client.end();
  }
}

beforeAll(async () => {
  await withMigrator((client) =>
    applyEnterpriseMigrations(client, {
      schema: 'enterprise',
      migrations: loadEnterpriseMigrations(path.join(root, 'packages/enterprise-db/migrations')),
    }),
  );
  await withMigrator((client) =>
    seedEnterpriseSupply(client, { fixturesDirectory }),
  );
  db = pgClient(
    requiredEnv('NEXUS_TEST_ENTERPRISE_MIGRATOR_USER'),
    requiredEnv('NEXUS_TEST_ENTERPRISE_MIGRATOR_PASSWORD'),
  );
  await db.connect();
  await insertDamagedReturn({
    orderId: HARBORVIEW_ORDER,
    lineId: HARBORVIEW_LINE,
    productId: PRODUCT_MONITOR_24,
    quantity: 4,
  });
  await insertDamagedReturn({
    orderId: CEDARPINE_ORDER,
    lineId: CEDARPINE_LINE,
    productId: PRODUCT_SMALL,
    quantity: 5,
  });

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
});

afterAll(async () => {
  await app?.stop();
  await db?.end();
});

describe('F41 customer investigation', () => {
  it('resolves an exact order and composes return/damage options from authoritative facts', async () => {
    const returnClaim = fixture('c-return');
    const returned = await investigate(returnClaim);
    expect(returned.status).toBe('ready');
    expect(returned.identityMatch).toBe('exact');
    expect(returned.customerId).not.toBeNull();
    expect(returned.salesOrderId).toBe(HARBORVIEW_ORDER);
    expect(returned.resolutions[0]).toMatchObject({
      kind: 'return_authorization',
      eligible: true,
      allowedActionKind: 'enterprise.create_return_authorization',
      quantity: 6,
    });
    expect(returned.impacts.returnQuantity).toBe(6);

    const damaged = await investigate(fixture('c-damage'));
    expect(damaged.status).toBe('ready');
    expect(damaged.resolutions[0]).toMatchObject({
      kind: 'replacement_shipment',
      allowedActionKind: 'enterprise.create_replacement_shipment',
      quantity: 2,
    });
    expect(damaged.impacts.replacementQuantity).toBe(2);
    expect(damaged.impacts.availableStock).toBe(15);

    await insertPriorReplacement({
      orderId: HARBORVIEW_ORDER,
      lineId: HARBORVIEW_LINE,
      productId: PRODUCT_MONITOR_24,
      quantity: 3,
    });
    const afterPrior = await investigate(fixture('c-damage'));
    expect(afterPrior.resolutions[0]?.quantity).toBe(1);
  });

  it('requires linked B evidence and produces the exact draft or dependency', async () => {
    billingEvidence = null;
    const missing = await investigate(fixture('c-billing'));
    expect(missing.status).toBe('dependency_required');
    expect(missing.dependency?.caseType).toBe('B');
    expect(missing.resolutions[0]?.reason).toBe('billing_evidence_required');

    billingEvidence = {
      reportId: randomUUID(),
      reportHash: 'a'.repeat(64),
      invoiceId: '62000000-0000-4000-8000-000000000009',
      invoiceVersion: 1,
      amountMinor: '500',
    };
    const supported = await investigate(fixture('c-billing'));
    expect(supported.status).toBe('ready');
    expect(supported.resolutions[0]).toMatchObject({
      kind: 'credit_note_draft',
      amountMinor: '500',
      allowedActionKind: 'enterprise.create_credit_note_draft',
    });
    expect(supported.linkedEvidenceIds).toEqual([billingEvidence.reportId]);
  });

  it('gates the address change on a complete structured address', async () => {
    const withAddress = await investigate(fixture('c-address'));
    expect(withAddress.status).toBe('ready');
    expect(withAddress.resolutions[0]?.allowedActionKind).toBe(
      'enterprise.change_delivery_address',
    );

    const addressFixture = fixture('c-address');
    const withoutAddress = await investigate({
      requestId: addressFixture.requestId,
      intent: addressFixture.intent,
      message: addressFixture.message,
      customerReference: addressFixture.customerReference,
      orderReference: addressFixture.orderReference,
    });
    expect(withoutAddress.status).toBe('needs_input');
    expect(withoutAddress.missingFields).toEqual(['address']);
  });

  it('returns explicit clarification or dependency instead of guessing', async () => {
    const unknown = await investigate(fixture('c-unknown-customer'));
    expect(unknown.identityMatch).toBe('unknown');
    expect(unknown.status).toBe('needs_input');
    expect(unknown.reason).toBe('customer_not_found');

    const ambiguous = await investigate({
      requestId: 'f41-ambiguous',
      intent: 'delivery_status',
      message: 'Where is the order?',
      customerReference: 'CUS-HARBORVIEW',
    });
    expect(ambiguous.identityMatch).toBe('exact');
    expect(ambiguous.status).toBe('needs_input');
    expect(ambiguous.candidateOrderIds).toHaveLength(2);
    expect(ambiguous.missingFields).toContain('orderReference');

    const shortage = await investigate(fixture('c-insufficient-stock'));
    expect(shortage.status).toBe('escalate');
    expect(shortage.dependency).toMatchObject({
      caseType: 'A',
      reason: 'insufficient_stock',
    });
    expect(shortage.resolutions[0]?.eligible).toBe(false);
  });

  it('reports a delivery status with exact late days and caps', async () => {
    const status = await investigate(fixture('c-delay'));
    expect(status.status).toBe('ready');
    expect(status.impacts.lateCalendarDays).toBe(0);
    expect(status.resolutions[0]?.kind).toBe('status_response');
  });
});
