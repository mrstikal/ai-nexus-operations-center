import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { connect } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Client } from 'pg';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CustomerContextResponseSchema,
  EnterpriseCommandReceiptSchema,
  canonicalizeEnterpriseCommandItem,
  type ActionPlanItem,
  type CreateReplacementShipmentPayload,
  type CustomerContextResponse,
  type EnterpriseBaseExpectedVersion,
  type EnterpriseCommandRequest,
} from '@nexus/contracts';
import { resolveMessagePayload } from '@nexus/domain/actions/bindings';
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
const CUSTOMER_HARBORVIEW = '30000000-0000-4000-8000-000000000008';
const HARBORVIEW_ORDER = '60000000-0000-4000-8000-000000000008';
const HARBORVIEW_LINE = '61000000-0000-4000-8000-000000000009';
const PRODUCT_MONITOR_24 = '20000000-0000-4000-8000-000000000002';
const PRODUCT_DOCK = '20000000-0000-4000-8000-000000000003';
const SHORTAGE_ORDER = '6c000000-0000-4000-8000-000000000001';
const SHORTAGE_LINE = '6d000000-0000-4000-8000-000000000001';
const NO_DAMAGE_ORDER = '60000000-0000-4000-8000-000000000016';
const NO_DAMAGE_LINE = '61000000-0000-4000-8000-000000000017';
const DAMAGE_RMA_1 = '7c000000-0000-4000-8000-000000000001';
const DAMAGE_LINE_1 = '7d000000-0000-4000-8000-000000000001';
const DAMAGE_RMA_2 = '7c000000-0000-4000-8000-000000000002';
const DAMAGE_LINE_2 = '7d000000-0000-4000-8000-000000000002';
const DAMAGE_RMA_3 = '7c000000-0000-4000-8000-000000000003';
const DAMAGE_LINE_3 = '7d000000-0000-4000-8000-000000000003';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:integration F38`);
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
    application_name: 'f38-replacements-test',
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

function replacementPayload(
  overrides: Partial<CreateReplacementShipmentPayload> & { orderId: string },
): CreateReplacementShipmentPayload {
  return {
    kind: 'enterprise.create_replacement_shipment',
    orderId: overrides.orderId,
    deliveryId: overrides.deliveryId ?? overrides.orderId,
    verifiedAddressRef: overrides.verifiedAddressRef ?? overrides.orderId,
    lines: overrides.lines ?? [
      { lineId: HARBORVIEW_LINE, quantity: 1 },
    ],
  };
}

function commandRequest(
  payload: CreateReplacementShipmentPayload,
  baseExpectedVersions: readonly EnterpriseBaseExpectedVersion[],
  overrides: { actionRevisionId?: string; itemId?: string } = {},
): EnterpriseCommandRequest {
  return {
    sandboxId: SANDBOX_ID,
    actionRevisionId: overrides.actionRevisionId ?? randomUUID(),
    itemId: overrides.itemId ?? randomUUID(),
    planHash: sha256(`f38-plan-${randomUUID()}`),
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
      'x-correlation-id': `f38-${randomUUID()}`,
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
      'x-correlation-id': `f38-${randomUUID()}`,
    },
    signal: AbortSignal.timeout(10_000),
  });
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return CustomerContextResponseSchema.parse(JSON.parse(text));
}

async function insertDamagedReturn(input: {
  rmaId: string;
  lineId: string;
  orderId: string;
  salesOrderLineId: string;
  productId: string;
  quantity: number;
}): Promise<void> {
  const order = await dbOne<{ customer_id: string }>(
    `SELECT customer_id FROM enterprise.sales_orders
     WHERE sandbox_id = $1 AND id = $2`,
    [SANDBOX_ID, input.orderId],
  );
  await database().query(
    `INSERT INTO enterprise.return_authorizations
       (id, sandbox_id, customer_id, sales_order_id, delivery_id, status, version,
        created_at, updated_at)
     VALUES ($1, $2, $3, $4, $4, 'authorized', 1, clock_timestamp(), clock_timestamp())`,
    [input.rmaId, SANDBOX_ID, order.customer_id, input.orderId],
  );
  await database().query(
    `INSERT INTO enterprise.return_authorization_lines
       (id, sandbox_id, return_authorization_id, sales_order_line_id, product_id,
        quantity, reason, version, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'damaged', 1, clock_timestamp(), clock_timestamp())`,
    [
      input.lineId,
      SANDBOX_ID,
      input.rmaId,
      input.salesOrderLineId,
      input.productId,
      input.quantity,
    ],
  );
}

async function postAndDisconnect(request: EnterpriseCommandRequest): Promise<void> {
  if (appPort === null) {
    throw new Error('Enterprise simulator is not running');
  }
  const body = JSON.stringify(request);
  const socket = connect({ host: '127.0.0.1', port: appPort });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  const head = [
    'POST /v1/commands/enterprise.create_replacement_shipment HTTP/1.1',
    `Host: 127.0.0.1:${appPort}`,
    `Authorization: Bearer ${requiredEnv('NEXUS_TEST_ENTERPRISE_COMMAND_TOKEN')}`,
    `X-Nexus-Sandbox-Id: ${SANDBOX_ID}`,
    `X-Correlation-Id: f38-disconnect-${randomUUID()}`,
    'Content-Type: application/json',
    `Content-Length: ${Buffer.byteLength(body)}`,
    'Connection: close',
    '',
    body,
  ].join('\r\n');
  await new Promise<void>((resolve) => {
    socket.end(head, 'utf8', () => resolve());
  });
  socket.destroy();
}

async function waitForReceiptByKey(
  idempotencyKey: string,
  timeoutMs = 5_000,
): Promise<{ id: string } | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await database().query<{ id: string }>(
      `SELECT id FROM enterprise.command_receipts
       WHERE sandbox_id = $1 AND idempotency_key = $2`,
      [SANDBOX_ID, idempotencyKey],
    );
    const row = result.rows[0];
    if (row) {
      return row;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return null;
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

  await insertDamagedReturn({
    rmaId: DAMAGE_RMA_1,
    lineId: DAMAGE_LINE_1,
    orderId: HARBORVIEW_ORDER,
    salesOrderLineId: HARBORVIEW_LINE,
    productId: PRODUCT_MONITOR_24,
    quantity: 6,
  });

  await database().query(
    `INSERT INTO enterprise.sales_orders
       (id, sandbox_id, reference, customer_id, status, currency, ordered_at,
        promised_delivery_at, shipped_at, delivered_at, contractual_penalty_daily_minor,
        contractual_penalty_cap_minor, version, created_at, updated_at)
     VALUES ($1, $2, 'SO-F38-SHORTAGE', $3, 'delivered', 'EUR',
             '2026-09-01T09:00:00Z', '2026-10-03T09:00:00Z',
             '2026-10-29T08:00:00Z', '2026-10-30T09:00:00Z', NULL, NULL, 1,
             '2026-09-01T09:00:00Z', '2026-10-30T09:00:00Z')`,
    [SHORTAGE_ORDER, SANDBOX_ID, CUSTOMER_NORTHWIND],
  );
  await database().query(
    `INSERT INTO enterprise.sales_order_lines
       (id, sandbox_id, sales_order_id, line_number, product_id, quantity,
        unit_price_minor, currency, version, created_at, updated_at)
     VALUES ($1, $2, $3, 1, $4, 5, '1000', 'EUR', 1,
             '2026-09-01T09:00:00Z', '2026-10-30T09:00:00Z')`,
    [SHORTAGE_LINE, SANDBOX_ID, SHORTAGE_ORDER, PRODUCT_DOCK],
  );
  await insertDamagedReturn({
    rmaId: DAMAGE_RMA_2,
    lineId: DAMAGE_LINE_2,
    orderId: SHORTAGE_ORDER,
    salesOrderLineId: SHORTAGE_LINE,
    productId: PRODUCT_DOCK,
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
});

afterAll(async () => {
  await app?.stop();
  await db?.end();
});

describe('F38 replacement shipment command', () => {
  it('allocates one replacement with an active reservation and exposes it in the context', async () => {
    const beforeInventory = await dbOne<{ on_hand_quantity: number; version: number }>(
      `SELECT on_hand_quantity, version FROM enterprise.inventory
       WHERE sandbox_id = $1 AND product_id = $2`,
      [SANDBOX_ID, PRODUCT_MONITOR_24],
    );
    const request = commandRequest(
      replacementPayload({
        orderId: HARBORVIEW_ORDER,
        lines: [{ lineId: HARBORVIEW_LINE, quantity: 4 }],
      }),
      [await salesOrderBase(HARBORVIEW_ORDER)],
    );
    const response = await postCommand(request);
    const text = await response.text();
    expect(response.status, text).toBe(200);
    const receipt = EnterpriseCommandReceiptSchema.parse(JSON.parse(text));
    expect(receipt.commandKind).toBe('enterprise.create_replacement_shipment');
    expect(receipt.result.entityType).toBe('replacement_shipment');
    expect(receipt.result.version).toBe(1);

    const shipment = await dbOne<{ status: string; customer_id: string; version: number }>(
      `SELECT status, customer_id, version FROM enterprise.replacement_shipments
       WHERE sandbox_id = $1 AND id = $2`,
      [SANDBOX_ID, receipt.result.id],
    );
    expect(shipment).toEqual({
      status: 'allocated',
      customer_id: CUSTOMER_HARBORVIEW,
      version: 1,
    });
    const lines = await database().query<{ quantity: number }>(
      `SELECT quantity FROM enterprise.replacement_shipment_lines
       WHERE sandbox_id = $1 AND replacement_shipment_id = $2`,
      [SANDBOX_ID, receipt.result.id],
    );
    expect(lines.rows).toEqual([{ quantity: 4 }]);

    const reservations = await database().query<{
      quantity: number;
      status: string;
      replacement_shipment_id: string;
    }>(
      `SELECT quantity, status, replacement_shipment_id
       FROM enterprise.inventory_reservations
       WHERE sandbox_id = $1 AND replacement_shipment_id = $2`,
      [SANDBOX_ID, receipt.result.id],
    );
    expect(reservations.rows).toEqual([
      {
        quantity: 4,
        status: 'active',
        replacement_shipment_id: receipt.result.id,
      },
    ]);
    const afterInventory = await dbOne<{ on_hand_quantity: number; version: number }>(
      `SELECT on_hand_quantity, version FROM enterprise.inventory
       WHERE sandbox_id = $1 AND product_id = $2`,
      [SANDBOX_ID, PRODUCT_MONITOR_24],
    );
    expect(afterInventory).toEqual(beforeInventory);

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
        aggregate_type: 'replacement_shipment',
        aggregate_id: receipt.result.id,
      },
    ]);

    const context = await getCustomerContext({
      customerId: CUSTOMER_HARBORVIEW,
      salesOrderId: HARBORVIEW_ORDER,
    });
    expect(context.replacementShipments).toHaveLength(1);
    expect(context.replacementShipments[0]?.id).toBe(receipt.result.id);
    expect(context.replacementShipments[0]?.status).toBe('allocated');
    expect(context.replacementShipments[0]?.lines[0]?.quantity).toBe(4);
  });

  it('enforces the confirmed-damage cumulative limit and competing reservations', async () => {
    const excess = await postCommand(
      commandRequest(
        replacementPayload({
          orderId: HARBORVIEW_ORDER,
          lines: [{ lineId: HARBORVIEW_LINE, quantity: 3 }],
        }),
        [await salesOrderBase(HARBORVIEW_ORDER)],
      ),
    );
    expect(excess.status).toBe(409);
    expect(await commandError(excess)).toBe('CONFLICT');

    const base = await salesOrderBase(HARBORVIEW_ORDER);
    const [left, right] = await Promise.all([
      postCommand(
        commandRequest(
          replacementPayload({
            orderId: HARBORVIEW_ORDER,
            lines: [{ lineId: HARBORVIEW_LINE, quantity: 2 }],
          }),
          [base],
        ),
      ),
      postCommand(
        commandRequest(
          replacementPayload({
            orderId: HARBORVIEW_ORDER,
            lines: [{ lineId: HARBORVIEW_LINE, quantity: 2 }],
          }),
          [base],
        ),
      ),
    ]);
    expect([left.status, right.status].sort()).toEqual([200, 409]);

    const total = await dbOne<{ quantity: string }>(
      `SELECT COALESCE(sum(rl.quantity), 0)::text AS quantity
       FROM enterprise.replacement_shipment_lines rl
       JOIN enterprise.replacement_shipments rs
         ON rs.sandbox_id = rl.sandbox_id AND rs.id = rl.replacement_shipment_id
       WHERE rl.sandbox_id = $1 AND rs.sales_order_id = $2
         AND rl.sales_order_line_id = $3 AND rs.status = 'allocated'`,
      [SANDBOX_ID, HARBORVIEW_ORDER, HARBORVIEW_LINE],
    );
    expect(total.quantity).toBe('6');

    const shipments = await dbOne<{ count: string }>(
      `SELECT count(*)::text AS count FROM enterprise.replacement_shipments
       WHERE sandbox_id = $1 AND sales_order_id = $2`,
      [SANDBOX_ID, HARBORVIEW_ORDER],
    );
    expect(shipments.count).toBe('2');
  });

  it('rejects insufficient stock and missing damage without phantom reservations', async () => {
    const shortage = await postCommand(
      commandRequest(
        replacementPayload({
          orderId: SHORTAGE_ORDER,
          lines: [{ lineId: SHORTAGE_LINE, quantity: 1 }],
        }),
        [await salesOrderBase(SHORTAGE_ORDER)],
      ),
    );
    expect(shortage.status).toBe(409);
    expect(await commandError(shortage)).toBe('CONFLICT');

    const noDamage = await postCommand(
      commandRequest(
        replacementPayload({
          orderId: NO_DAMAGE_ORDER,
          lines: [{ lineId: NO_DAMAGE_LINE, quantity: 1 }],
        }),
        [await salesOrderBase(NO_DAMAGE_ORDER)],
      ),
    );
    expect(noDamage.status).toBe(409);
    expect(await commandError(noDamage)).toBe('CONFLICT');

    const written = await dbOne<{ shipments: string; reservations: string }>(
      `SELECT
         (SELECT count(*) FROM enterprise.replacement_shipments
          WHERE sandbox_id = $1 AND sales_order_id IN ($2, $3))::text AS shipments,
         (SELECT count(*) FROM enterprise.inventory_reservations
          WHERE sandbox_id = $1 AND replacement_shipment_id IS NOT NULL)::text AS reservations`,
      [SANDBOX_ID, SHORTAGE_ORDER, NO_DAMAGE_ORDER],
    );
    expect(written).toEqual({ shipments: '0', reservations: '2' });
  });

  it('commits a disconnected request once and replays the same receipt unchanged', async () => {
    await insertDamagedReturn({
      rmaId: DAMAGE_RMA_3,
      lineId: DAMAGE_LINE_3,
      orderId: HARBORVIEW_ORDER,
      salesOrderLineId: HARBORVIEW_LINE,
      productId: PRODUCT_MONITOR_24,
      quantity: 2,
    });
    const request = commandRequest(
      replacementPayload({
        orderId: HARBORVIEW_ORDER,
        lines: [{ lineId: HARBORVIEW_LINE, quantity: 2 }],
      }),
      [await salesOrderBase(HARBORVIEW_ORDER)],
    );
    const receiptKey = `${SANDBOX_ID}:${request.actionRevisionId}:${request.itemId}:${request.payloadTemplate.kind}`;
    await postAndDisconnect(request);
    const stored = await waitForReceiptByKey(receiptKey);
    expect(stored).not.toBeNull();

    const replay = await postCommand(request);
    const replayText = await replay.text();
    expect(replay.status, replayText).toBe(200);
    expect(EnterpriseCommandReceiptSchema.parse(JSON.parse(replayText)).id).toBe(
      stored?.id,
    );
    const total = await dbOne<{ quantity: string }>(
      `SELECT COALESCE(sum(rl.quantity), 0)::text AS quantity
       FROM enterprise.replacement_shipment_lines rl
       JOIN enterprise.replacement_shipments rs
         ON rs.sandbox_id = rl.sandbox_id AND rs.id = rl.replacement_shipment_id
       WHERE rl.sandbox_id = $1 AND rs.sales_order_id = $2
         AND rs.status = 'allocated'`,
      [SANDBOX_ID, HARBORVIEW_ORDER],
    );
    expect(total.quantity).toBe('8');

    const wrongDelivery = await postCommand(
      commandRequest(
        replacementPayload({
          orderId: HARBORVIEW_ORDER,
          deliveryId: randomUUID(),
          lines: [{ lineId: HARBORVIEW_LINE, quantity: 1 }],
        }),
        [await salesOrderBase(HARBORVIEW_ORDER)],
      ),
    );
    expect(wrongDelivery.status).toBe(400);
    expect(await commandError(wrongDelivery)).toBe('VALIDATION_FAILED');

    const wrongAddress = await postCommand(
      commandRequest(
        replacementPayload({
          orderId: HARBORVIEW_ORDER,
          verifiedAddressRef: randomUUID(),
          lines: [{ lineId: HARBORVIEW_LINE, quantity: 1 }],
        }),
        [await salesOrderBase(HARBORVIEW_ORDER)],
      ),
    );
    expect(wrongAddress.status).toBe(400);
    expect(await commandError(wrongAddress)).toBe('VALIDATION_FAILED');
  });

  it('registers the ops policy rule and accepts a replacement receipt binding', () => {
    expect(ACTION_HANDLER_CATALOG['enterprise.create_replacement_shipment']).toEqual({
      handler: 'replacement_shipment',
      approvalRoles: ['approver_ops'],
      automaticAllowed: false,
      financeThresholdApplies: false,
    });

    const sourceItemId = randomUUID();
    const message: ActionPlanItem = {
      itemId: randomUUID(),
      target: {
        system: 'enterprise',
        type: 'customer',
        id: CUSTOMER_HARBORVIEW,
        version: 3,
      },
      evidenceIds: [],
      dependsOnItemIds: [sourceItemId],
      baseExpectedVersions: [],
      payload: {
        kind: 'enterprise.send_message',
        recipient: {
          system: 'enterprise',
          type: 'customer',
          id: CUSTOMER_HARBORVIEW,
          version: 3,
        },
        subject: 'Replacement shipment',
        parts: [
          {
            kind: 'receipt_fact',
            binding: { fromItemId: sourceItemId, output: 'shipmentId' },
            label: 'Replacement shipment',
          },
        ],
      },
    };
    const resolved = resolveMessagePayload(message, [
      {
        itemId: sourceItemId,
        commandKind: 'enterprise.create_replacement_shipment',
        resultEntityType: 'replacement_shipment',
        resultEntityId: '60000000-0000-4000-8000-000000000099',
        resultEntityVersion: 1,
      },
    ]);
    expect(resolved.usedItemIds).toEqual([sourceItemId]);
    expect(resolved.payload.parts[0]).toEqual({
      kind: 'text',
      text: 'Replacement shipment: 60000000-0000-4000-8000-000000000099',
    });
  });
});
