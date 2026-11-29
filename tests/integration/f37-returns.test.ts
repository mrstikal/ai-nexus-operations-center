import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Client } from 'pg';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CustomerContextResponseSchema,
  EnterpriseCommandReceiptSchema,
  canonicalizeEnterpriseCommandItem,
  type CreateReturnAuthorizationPayload,
  type CustomerContextResponse,
  type EnterpriseBaseExpectedVersion,
  type EnterpriseCommandRequest,
} from '@nexus/contracts';
import { ACTION_HANDLER_CATALOG } from '@nexus/domain/policies/action-validation';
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
const SANDBOX_ID = INITIAL_ENTERPRISE_SANDBOX.id;
const CUSTOMER_NORTHWIND = '30000000-0000-4000-8000-000000000001';
const CUSTOMER_BLUEHARBOR = '30000000-0000-4000-8000-000000000002';
const CUSTOMER_AURORA = '30000000-0000-4000-8000-000000000010';
const PRODUCT_MONITOR = '20000000-0000-4000-8000-000000000001';
const PRODUCT_DOCK = '20000000-0000-4000-8000-000000000003';
const DAY30_ORDER = '6a000000-0000-4000-8000-000000000001';
const DAY31_ORDER = '6a000000-0000-4000-8000-000000000002';
const MISSING_DATE_ORDER = '6a000000-0000-4000-8000-000000000003';
const INACTIVE_ORDER = '6a000000-0000-4000-8000-000000000004';
const DAY30_LINE_MONITOR = '6b000000-0000-4000-8000-000000000001';
const DAY30_LINE_DOCK = '6b000000-0000-4000-8000-000000000002';
const DAY31_LINE = '6b000000-0000-4000-8000-000000000003';
const MISSING_DATE_LINE = '6b000000-0000-4000-8000-000000000004';
const INACTIVE_LINE = '6b000000-0000-4000-8000-000000000005';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:integration F37`);
  }
  return value;
}

function migratorClient(): Client {
  return new PgClient({
    host: requiredEnv('NEXUS_TEST_PG_HOST'),
    port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
    database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    user: requiredEnv('NEXUS_TEST_ENTERPRISE_MIGRATOR_USER'),
    password: requiredEnv('NEXUS_TEST_ENTERPRISE_MIGRATOR_PASSWORD'),
    application_name: 'f37-returns-test',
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

function database(): Client {
  if (!db) {
    throw new Error('Database client is not connected');
  }
  return db;
}

async function dbOne<T>(text: string, values: unknown[] = []): Promise<T> {
  const result = await database().query(text, values);
  const row = result.rows[0] as T | undefined;
  if (!row) {
    throw new Error('Expected one database row');
  }
  return row;
}

function apiUrl(pathname: string): string {
  if (appPort === null) {
    throw new Error('Enterprise simulator is not running');
  }
  return `http://127.0.0.1:${appPort}${pathname}`;
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function itemHashFor(
  payloadTemplate: EnterpriseCommandRequest['payloadTemplate'],
  baseExpectedVersions: readonly EnterpriseBaseExpectedVersion[],
): string {
  return sha256(
    canonicalizeEnterpriseCommandItem({
      payloadTemplate,
      baseExpectedVersions,
    }),
  );
}

function returnPayload(
  overrides: Partial<CreateReturnAuthorizationPayload> & { orderId: string },
): CreateReturnAuthorizationPayload {
  return {
    kind: 'enterprise.create_return_authorization',
    orderId: overrides.orderId,
    deliveryId: overrides.deliveryId ?? overrides.orderId,
    lines: overrides.lines ?? [
      { lineId: DAY30_LINE_MONITOR, quantity: 1, reason: 'damaged' },
    ],
  };
}

function commandRequest(
  payload: CreateReturnAuthorizationPayload,
  baseExpectedVersions: readonly EnterpriseBaseExpectedVersion[],
  overrides: { actionRevisionId?: string; itemId?: string } = {},
): EnterpriseCommandRequest {
  return {
    sandboxId: SANDBOX_ID,
    actionRevisionId: overrides.actionRevisionId ?? randomUUID(),
    itemId: overrides.itemId ?? randomUUID(),
    planHash: sha256(`f37-plan-${randomUUID()}`),
    itemHash: itemHashFor(payload, baseExpectedVersions),
    baseExpectedVersions: [...baseExpectedVersions],
    payloadTemplate: payload,
    priorReceiptKeys: [],
    executeBefore: new Date(Date.now() + 15_000).toISOString(),
    authorizationValidUntil: new Date(Date.now() + 20_000).toISOString(),
  };
}

async function postCommand(request: EnterpriseCommandRequest): Promise<Response> {
  return fetch(apiUrl(`/v1/commands/${request.payloadTemplate.kind}`), {
    method: 'POST',
    headers: {
      authorization: `Bearer ${requiredEnv('NEXUS_TEST_ENTERPRISE_COMMAND_TOKEN')}`,
      'x-nexus-sandbox-id': SANDBOX_ID,
      'x-correlation-id': `f37-${randomUUID()}`,
      'content-type': 'application/json',
      'idempotency-key': request.actionRevisionId,
    },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(10_000),
  });
}

async function commandError(response: Response): Promise<string> {
  const body = (await response.json()) as { code?: string };
  return body.code ?? 'UNKNOWN';
}

async function salesOrderBase(orderId: string): Promise<EnterpriseBaseExpectedVersion> {
  const row = await dbOne<{ reference: string; version: number }>(
    `SELECT reference, version FROM enterprise.sales_orders
     WHERE sandbox_id = $1 AND id = $2`,
    [SANDBOX_ID, orderId],
  );
  return {
    system: 'enterprise',
    type: 'sales_order',
    id: orderId,
    reference: row.reference,
    version: row.version,
  };
}

async function customerBase(customerId: string): Promise<EnterpriseBaseExpectedVersion> {
  const row = await dbOne<{ reference: string; version: number }>(
    `SELECT reference, version FROM enterprise.customers
     WHERE sandbox_id = $1 AND id = $2`,
    [SANDBOX_ID, customerId],
  );
  return {
    system: 'enterprise',
    type: 'customer',
    id: customerId,
    reference: row.reference,
    version: row.version,
  };
}

async function withMigrator<T>(operation: (client: Client) => Promise<T>): Promise<T> {
  const client = migratorClient();
  await client.connect();
  try {
    return await operation(client);
  } finally {
    await client.end();
  }
}

async function getCustomerContext(query: Record<string, string>): Promise<CustomerContextResponse> {
  const params = new URLSearchParams(query);
  const response = await fetch(apiUrl(`/v1/customer-context?${params.toString()}`), {
    headers: {
      authorization: `Bearer ${requiredEnv('NEXUS_TEST_ENTERPRISE_READ_TOKEN')}`,
      'x-nexus-sandbox-id': SANDBOX_ID,
      'x-correlation-id': `f37-${randomUUID()}`,
    },
    signal: AbortSignal.timeout(10_000),
  });
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return CustomerContextResponseSchema.parse(JSON.parse(text));
}

async function insertOrder(input: {
  id: string;
  reference: string;
  customerId: string;
  status: 'delivered' | 'shipped' | 'confirmed';
  deliveredAt: string | null;
  lines: readonly { id: string; productId: string; quantity: number }[];
}): Promise<void> {
  const client = database();
  await client.query(
    `INSERT INTO enterprise.sales_orders
       (id, sandbox_id, reference, customer_id, status, currency, ordered_at,
        promised_delivery_at, shipped_at, delivered_at, contractual_penalty_daily_minor,
        contractual_penalty_cap_minor, version, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, 'EUR', '2026-09-01T09:00:00Z', '2026-10-03T09:00:00Z',
             $6, $7, NULL, NULL, 1, '2026-09-01T09:00:00Z', '2026-09-01T09:00:00Z')`,
    [
      input.id,
      SANDBOX_ID,
      input.reference,
      input.customerId,
      input.status,
      input.deliveredAt === null && input.status !== 'confirmed'
        ? '2026-10-02T08:00:00Z'
        : null,
      input.deliveredAt,
    ],
  );
  for (const [index, line] of input.lines.entries()) {
    await client.query(
      `INSERT INTO enterprise.sales_order_lines
         (id, sandbox_id, sales_order_id, line_number, product_id, quantity,
          unit_price_minor, currency, version, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, '1000', 'EUR', 1,
               '2026-09-01T09:00:00Z', '2026-09-01T09:00:00Z')`,
      [line.id, SANDBOX_ID, input.id, index + 1, line.productId, line.quantity],
    );
  }
}

beforeAll(async () => {
  await withMigrator(async (client) => {
    await applyEnterpriseMigrations(client, {
      schema: 'enterprise',
      migrations: loadEnterpriseMigrations(path.join(root, 'packages/enterprise-db/migrations')),
    });
    await seedEnterpriseSupply(client, { fixturesDirectory });
  });
  db = migratorClient();
  await db.connect();

  await insertOrder({
    id: DAY30_ORDER,
    reference: 'SO-F37-DAY30',
    customerId: CUSTOMER_NORTHWIND,
    status: 'delivered',
    deliveredAt: '2026-10-03T09:00:00Z',
    lines: [
      { id: DAY30_LINE_MONITOR, productId: PRODUCT_MONITOR, quantity: 10 },
      { id: DAY30_LINE_DOCK, productId: PRODUCT_DOCK, quantity: 4 },
    ],
  });
  await insertOrder({
    id: DAY31_ORDER,
    reference: 'SO-F37-DAY31',
    customerId: CUSTOMER_NORTHWIND,
    status: 'delivered',
    deliveredAt: '2026-10-02T09:00:00Z',
    lines: [{ id: DAY31_LINE, productId: PRODUCT_MONITOR, quantity: 5 }],
  });
  await insertOrder({
    id: MISSING_DATE_ORDER,
    reference: 'SO-F37-NODATE',
    customerId: CUSTOMER_NORTHWIND,
    status: 'delivered',
    deliveredAt: null,
    lines: [{ id: MISSING_DATE_LINE, productId: PRODUCT_MONITOR, quantity: 5 }],
  });
  await insertOrder({
    id: INACTIVE_ORDER,
    reference: 'SO-F37-INACTIVE',
    customerId: CUSTOMER_AURORA,
    status: 'delivered',
    deliveredAt: '2026-10-30T09:00:00Z',
    lines: [{ id: INACTIVE_LINE, productId: PRODUCT_MONITOR, quantity: 5 }],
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
});

afterAll(async () => {
  await app?.stop();
  await db?.end();
});

describe('F37 return authorization command', () => {
  it('persists one eligible day-30 RMA and exposes it in the customer context', async () => {
    expect(ACTION_HANDLER_CATALOG['enterprise.create_return_authorization']).toEqual({
      handler: 'return_authorization',
      approvalRoles: ['approver_ops'],
      automaticAllowed: false,
      financeThresholdApplies: false,
    });

    const payload = returnPayload({
      orderId: DAY30_ORDER,
      lines: [
        { lineId: DAY30_LINE_MONITOR, quantity: 6, reason: 'damaged' },
        { lineId: DAY30_LINE_DOCK, quantity: 1, reason: 'wrong_item' },
      ],
    });
    const request = commandRequest(payload, [
      await salesOrderBase(DAY30_ORDER),
      await customerBase(CUSTOMER_NORTHWIND),
    ]);
    const response = await postCommand(request);
    const text = await response.text();
    expect(response.status, text).toBe(200);
    const receipt = EnterpriseCommandReceiptSchema.parse(JSON.parse(text));
    expect(receipt.commandKind).toBe('enterprise.create_return_authorization');
    expect(receipt.result.entityType).toBe('return_authorization');
    expect(receipt.result.version).toBe(1);
    expect(receipt.entityChanges).toHaveLength(1);

    const rma = await dbOne<{ id: string; status: string; customer_id: string }>(
      `SELECT id, status, customer_id FROM enterprise.return_authorizations
       WHERE sandbox_id = $1 AND id = $2`,
      [SANDBOX_ID, receipt.result.id],
    );
    expect(rma.status).toBe('authorized');
    expect(rma.customer_id).toBe(CUSTOMER_NORTHWIND);
    const lines = await database().query<{ quantity: number; reason: string }>(
      `SELECT quantity, reason FROM enterprise.return_authorization_lines
       WHERE sandbox_id = $1 AND return_authorization_id = $2
       ORDER BY sales_order_line_id`,
      [SANDBOX_ID, receipt.result.id],
    );
    expect(lines.rows).toEqual([
      { quantity: 6, reason: 'damaged' },
      { quantity: 1, reason: 'wrong_item' },
    ]);

    const outbox = await database().query<{
      event_type: string;
      aggregate_type: string;
      aggregate_id: string;
    }>(
      `SELECT event_type, aggregate_type, aggregate_id FROM enterprise.event_outbox
       WHERE sandbox_id = $1 AND origin_action_revision_id = $2`,
      [SANDBOX_ID, request.actionRevisionId],
    );
    expect(outbox.rows).toEqual([
      {
        event_type: 'enterprise.order.changed.v1',
        aggregate_type: 'return_authorization',
        aggregate_id: receipt.result.id,
      },
    ]);

    const replayed = await postCommand(request);
    const replayText = await replayed.text();
    expect(replayed.status, replayText).toBe(200);
    expect(EnterpriseCommandReceiptSchema.parse(JSON.parse(replayText)).id).toBe(receipt.id);
    const count = await dbOne<{ count: string }>(
      `SELECT count(*)::text AS count FROM enterprise.return_authorizations
       WHERE sandbox_id = $1 AND sales_order_id = $2`,
      [SANDBOX_ID, DAY30_ORDER],
    );
    expect(count.count).toBe('1');

    const context = await getCustomerContext({
      customerId: CUSTOMER_NORTHWIND,
      salesOrderId: DAY30_ORDER,
    });
    expect(context.returnAuthorizations).toHaveLength(1);
    expect(context.returnAuthorizations[0]?.id).toBe(receipt.result.id);
    expect(context.returnAuthorizations[0]?.deliveryId).toBe(DAY30_ORDER);
    expect(
      context.returnAuthorizations[0]?.lines.reduce(
        (total, line) => total + line.quantity,
        0,
      ),
    ).toBe(7);

    // A return authorization never changes stock, the order or money.
    const orderState = await dbOne<{ status: string; version: number; quantity: number }>(
      `SELECT o.status, o.version, l.quantity
       FROM enterprise.sales_orders o
       JOIN enterprise.sales_order_lines l
         ON l.sandbox_id = o.sandbox_id AND l.sales_order_id = o.id
       WHERE o.sandbox_id = $1 AND o.id = $2 AND l.id = $3`,
      [SANDBOX_ID, DAY30_ORDER, DAY30_LINE_MONITOR],
    );
    expect(orderState).toEqual({ status: 'delivered', version: 1, quantity: 10 });
    const inventory = await dbOne<{ on_hand_quantity: number; version: number }>(
      `SELECT on_hand_quantity, version FROM enterprise.inventory
       WHERE sandbox_id = $1 AND product_id = $2`,
      [SANDBOX_ID, PRODUCT_MONITOR],
    );
    const invoiceCount = await dbOne<{ count: string }>(
      `SELECT count(*)::text AS count FROM enterprise.invoices WHERE sandbox_id = $1`,
      [SANDBOX_ID],
    );
    expect(invoiceCount.count).toBe('10');
    expect(inventory.version).toBe(7);
    expect(inventory.on_hand_quantity).toBe(55);
  });

  it('rejects day 31, missing delivery date and an inactive customer with no writes', async () => {
    const day31 = await postCommand(
      commandRequest(
        returnPayload({ orderId: DAY31_ORDER, lines: [{ lineId: DAY31_LINE, quantity: 1, reason: 'other' }] }),
        [await salesOrderBase(DAY31_ORDER)],
      ),
    );
    expect(day31.status).toBe(409);
    expect(await commandError(day31)).toBe('CONFLICT');

    const missingDate = await postCommand(
      commandRequest(
        returnPayload({
          orderId: MISSING_DATE_ORDER,
          lines: [{ lineId: MISSING_DATE_LINE, quantity: 1, reason: 'other' }],
        }),
        [await salesOrderBase(MISSING_DATE_ORDER)],
      ),
    );
    expect(missingDate.status).toBe(409);
    expect(await commandError(missingDate)).toBe('CONFLICT');

    const inactive = await postCommand(
      commandRequest(
        returnPayload({
          orderId: INACTIVE_ORDER,
          lines: [{ lineId: INACTIVE_LINE, quantity: 1, reason: 'damaged' }],
        }),
        [await salesOrderBase(INACTIVE_ORDER)],
      ),
    );
    expect(inactive.status).toBe(409);
    expect(await commandError(inactive)).toBe('CONFLICT');

    const count = await dbOne<{ count: string }>(
      `SELECT count(*)::text AS count FROM enterprise.return_authorizations
       WHERE sandbox_id = $1 AND sales_order_id IN ($2, $3, $4)`,
      [SANDBOX_ID, DAY31_ORDER, MISSING_DATE_ORDER, INACTIVE_ORDER],
    );
    expect(count.count).toBe('0');
  });

  it('enforces cumulative partial quantities and concurrent requests', async () => {
    const second = commandRequest(
      returnPayload({
        orderId: DAY30_ORDER,
        lines: [{ lineId: DAY30_LINE_MONITOR, quantity: 4, reason: 'not_needed' }],
      }),
      [await salesOrderBase(DAY30_ORDER)],
    );
    const secondResponse = await postCommand(second);
    const secondText = await secondResponse.text();
    expect(secondResponse.status, secondText).toBe(200);

    // 6 + 4 already consumed the delivered quantity of 10.
    const excess = await postCommand(
      commandRequest(
        returnPayload({
          orderId: DAY30_ORDER,
          lines: [{ lineId: DAY30_LINE_MONITOR, quantity: 1, reason: 'damaged' }],
        }),
        [await salesOrderBase(DAY30_ORDER)],
      ),
    );
    expect(excess.status).toBe(409);
    expect(await commandError(excess)).toBe('CONFLICT');

    const concurrentOrder = DAY31_ORDER;
    await database().query(
      `UPDATE enterprise.sales_orders SET status = 'delivered', delivered_at = '2026-10-25T09:00:00Z'
       WHERE sandbox_id = $1 AND id = $2`,
      [SANDBOX_ID, concurrentOrder],
    );
    const concurrentLine = DAY31_LINE;
    await database().query(
      `UPDATE enterprise.sales_order_lines SET quantity = 10
       WHERE sandbox_id = $1 AND id = $2`,
      [SANDBOX_ID, concurrentLine],
    );
    const base = await salesOrderBase(concurrentOrder);
    const [left, right] = await Promise.all([
      postCommand(
        commandRequest(
          returnPayload({
            orderId: concurrentOrder,
            lines: [{ lineId: concurrentLine, quantity: 6, reason: 'damaged' }],
          }),
          [base],
        ),
      ),
      postCommand(
        commandRequest(
          returnPayload({
            orderId: concurrentOrder,
            lines: [{ lineId: concurrentLine, quantity: 6, reason: 'damaged' }],
          }),
          [base],
        ),
      ),
    ]);
    const statuses = [left.status, right.status].sort();
    expect(statuses).toEqual([200, 409]);
    const concurrentCount = await dbOne<{ count: string }>(
      `SELECT count(*)::text AS count FROM enterprise.return_authorizations
       WHERE sandbox_id = $1 AND sales_order_id = $2`,
      [SANDBOX_ID, concurrentOrder],
    );
    expect(concurrentCount.count).toBe('1');
    const authorized = await dbOne<{ quantity: number }>(
      `SELECT amount.quantity FROM (
         SELECT COALESCE(sum(rl.quantity), 0) AS quantity
         FROM enterprise.return_authorization_lines rl
         JOIN enterprise.return_authorizations r
           ON r.sandbox_id = rl.sandbox_id AND r.id = rl.return_authorization_id
         WHERE rl.sandbox_id = $1 AND r.sales_order_id = $2
           AND rl.sales_order_line_id = $3
       ) AS amount`,
      [SANDBOX_ID, concurrentOrder, concurrentLine],
    );
    expect(Number(authorized.quantity)).toBe(6);
  });

  it('rejects wrong-customer identity, stale bases and leaves no partial RMA on rollback', async () => {
    const wrongCustomer = await postCommand(
      commandRequest(
        returnPayload({
          orderId: DAY30_ORDER,
          lines: [{ lineId: DAY30_LINE_DOCK, quantity: 1, reason: 'other' }],
        }),
        [await salesOrderBase(DAY30_ORDER), await customerBase(CUSTOMER_BLUEHARBOR)],
      ),
    );
    expect(wrongCustomer.status).toBe(409);
    expect(await commandError(wrongCustomer)).toBe('CONFLICT');

    const staleBase: EnterpriseBaseExpectedVersion = {
      ...(await salesOrderBase(DAY30_ORDER)),
      version: 0,
    };
    const before = await dbOne<{ count: string }>(
      `SELECT count(*)::text AS count FROM enterprise.return_authorizations
       WHERE sandbox_id = $1 AND sales_order_id = $2`,
      [SANDBOX_ID, DAY30_ORDER],
    );
    const stale = await postCommand(
      commandRequest(
        returnPayload({
          orderId: DAY30_ORDER,
          lines: [{ lineId: DAY30_LINE_DOCK, quantity: 1, reason: 'other' }],
        }),
        [staleBase],
      ),
    );
    expect(stale.status).toBe(409);
    expect(await commandError(stale)).toBe('STALE_STATE');
    const after = await dbOne<{ count: string }>(
      `SELECT count(*)::text AS count FROM enterprise.return_authorizations
       WHERE sandbox_id = $1 AND sales_order_id = $2`,
      [SANDBOX_ID, DAY30_ORDER],
    );
    expect(after.count).toBe(before.count);

    const wrongDelivery = await postCommand(
      commandRequest(
        returnPayload({
          orderId: DAY30_ORDER,
          deliveryId: randomUUID(),
          lines: [{ lineId: DAY30_LINE_DOCK, quantity: 1, reason: 'other' }],
        }),
        [await salesOrderBase(DAY30_ORDER)],
      ),
    );
    expect(wrongDelivery.status).toBe(400);
    expect(await commandError(wrongDelivery)).toBe('VALIDATION_FAILED');

    const unknownLine = await postCommand(
      commandRequest(
        returnPayload({
          orderId: DAY30_ORDER,
          lines: [{ lineId: randomUUID(), quantity: 1, reason: 'other' }],
        }),
        [await salesOrderBase(DAY30_ORDER)],
      ),
    );
    expect(unknownLine.status).toBe(400);
    expect(await commandError(unknownLine)).toBe('VALIDATION_FAILED');
  });
});
