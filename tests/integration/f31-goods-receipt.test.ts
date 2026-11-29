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
  EnterpriseCommandReceiptSchema,
  canonicalizeEnterpriseCommandItem,
  receiptKeyFor,
  type ActionPlanItem,
  type EnterpriseBaseExpectedVersion,
  type EnterpriseCommandRequest,
  type PostGoodsReceiptPayload,
} from '@nexus/contracts';
import type { PolicyBundle } from '@nexus/contracts';
import { evaluateExecutionPreflight } from '@nexus/application/actions/preflight';
import { advanceBaseVersions } from '@nexus/domain/actions/bindings';
import { ACTION_HANDLER_CATALOG } from '@nexus/domain/policies/action-validation';
import {
  computeRequiredApprovalRoles,
  isProcurementPlan,
} from '@nexus/domain/policies/approvals';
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
const PO_1001 = '50000000-0000-4000-8000-000000000001';
const PO_1002 = '50000000-0000-4000-8000-000000000002';
const PO_1003 = '50000000-0000-4000-8000-000000000003';
const PO_1004 = '50000000-0000-4000-8000-000000000004';
const PO_1006 = '50000000-0000-4000-8000-000000000006';
const PO_1001_DOCK_LINE = '51000000-0000-4000-8000-000000000002';
const PO_1002_MONITOR_LINE = '51000000-0000-4000-8000-000000000003';
const PO_1002_DESK_LINE = '51000000-0000-4000-8000-000000000004';
const PO_1003_MONITOR_LINE = '51000000-0000-4000-8000-000000000005';
const PO_1004_MONITOR_LINE = '51000000-0000-4000-8000-000000000006';
const PO_1006_CHAIR_LINE = '51000000-0000-4000-8000-000000000010';
const PRODUCT_MONITOR_27 = '20000000-0000-4000-8000-000000000001';
const PRODUCT_MONITOR_32 = '20000000-0000-4000-8000-000000000002';
const PRODUCT_DOCK = '20000000-0000-4000-8000-000000000003';
const PRODUCT_CHAIR = '20000000-0000-4000-8000-000000000007';
const DOCUMENT_VERSION = '7a000000-0000-4000-8000-000000000001';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:integration F31`);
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
    application_name: 'f31-goods-receipt-test',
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
  payloadTemplate: PostGoodsReceiptPayload,
  baseExpectedVersions: readonly EnterpriseBaseExpectedVersion[],
): string {
  return sha256(
    canonicalizeEnterpriseCommandItem({
      payloadTemplate,
      baseExpectedVersions,
    }),
  );
}

async function purchaseOrderBase(poId: string): Promise<EnterpriseBaseExpectedVersion> {
  const row = await dbOne<{ reference: string; version: number }>(
    `SELECT reference, version FROM enterprise.purchase_orders
     WHERE sandbox_id = $1 AND id = $2`,
    [SANDBOX_ID, poId],
  );
  return {
    system: 'enterprise',
    type: 'purchase_order',
    id: poId,
    reference: row.reference,
    version: row.version,
  };
}

function receiptPayload(
  purchaseOrderId: string,
  deliveryReference: string,
  lineId: string,
  quantity: number,
): PostGoodsReceiptPayload {
  return {
    kind: 'enterprise.post_goods_receipt',
    purchaseOrderId,
    deliveryReference,
    documentVersionId: DOCUMENT_VERSION,
    lines: [{ lineId, quantity }],
  };
}

interface CommandSpec {
  readonly payload: PostGoodsReceiptPayload;
  readonly base: EnterpriseBaseExpectedVersion;
  readonly actionRevisionId?: string;
  readonly itemId?: string;
}

function commandRequest(spec: CommandSpec): EnterpriseCommandRequest {
  const baseExpectedVersions = [spec.base];
  const executeBefore = new Date(Date.now() + 15_000).toISOString();
  return {
    sandboxId: SANDBOX_ID,
    actionRevisionId: spec.actionRevisionId ?? randomUUID(),
    itemId: spec.itemId ?? randomUUID(),
    planHash: sha256(`f31-plan-${randomUUID()}`),
    itemHash: itemHashFor(spec.payload, baseExpectedVersions),
    baseExpectedVersions,
    payloadTemplate: spec.payload,
    priorReceiptKeys: [],
    executeBefore,
    authorizationValidUntil: new Date(Date.now() + 20_000).toISOString(),
  };
}

async function postReceipt(request: EnterpriseCommandRequest): Promise<Response> {
  const response = await fetch(apiUrl('/v1/commands/enterprise.post_goods_receipt'), {
    method: 'POST',
    headers: {
      authorization: `Bearer ${requiredEnv('NEXUS_TEST_ENTERPRISE_COMMAND_TOKEN')}`,
      'x-nexus-sandbox-id': SANDBOX_ID,
      'x-correlation-id': `f31-${randomUUID()}`,
      'content-type': 'application/json',
      'idempotency-key': request.actionRevisionId,
    },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(10_000),
  });
  return response;
}

async function commandError(response: Response): Promise<string> {
  const body = (await response.json()) as { code?: string };
  return body.code ?? 'UNKNOWN';
}

async function postReceiptAndDisconnect(
  request: EnterpriseCommandRequest,
): Promise<void> {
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
    'POST /v1/commands/enterprise.post_goods_receipt HTTP/1.1',
    `Host: 127.0.0.1:${appPort}`,
    `Authorization: Bearer ${requiredEnv('NEXUS_TEST_ENTERPRISE_COMMAND_TOKEN')}`,
    `X-Nexus-Sandbox-Id: ${SANDBOX_ID}`,
    `X-Correlation-Id: f31-disconnect-${randomUUID()}`,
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

async function withMigrator<T>(operation: (client: Client) => Promise<T>): Promise<T> {
  const client = migratorClient();
  await client.connect();
  try {
    return await operation(client);
  } finally {
    await client.end();
  }
}

describe('F31 verified goods receipt command', () => {
  it('keeps the receipt idempotency constraint and widens the kind pairing for receipts', async () => {
    const constraints = await database().query<{ conname: string; def: string }>(
      `SELECT conname, pg_get_constraintdef(oid) AS def
       FROM pg_constraint
       WHERE conrelid = 'enterprise.command_receipts'::regclass AND contype = 'c'`,
    );
    expect(
      constraints.rows.some(
        (row) =>
          row.def.includes('idempotency_key') && row.def.includes('command_kind'),
      ),
    ).toBe(true);
    expect(
      constraints.rows.some(
        (row) =>
          row.def.includes('enterprise.post_goods_receipt') &&
          row.def.includes('delivery'),
      ),
    ).toBe(true);
  });

  it('posts a partial receipt once, creates the delivery identity and replays the same receipt', async () => {
    const inventoryBefore = await dbOne<{ on_hand_quantity: number }>(
      `SELECT on_hand_quantity FROM enterprise.inventory
       WHERE sandbox_id = $1 AND product_id = $2`,
      [SANDBOX_ID, PRODUCT_DOCK],
    );
    const request = commandRequest({
      payload: receiptPayload(PO_1001, 'DLV 2026/3001', PO_1001_DOCK_LINE, 10),
      base: await purchaseOrderBase(PO_1001),
    });

    const response = await postReceipt(request);
    const text = await response.text();
    expect(response.status, text).toBe(200);
    const receipt = EnterpriseCommandReceiptSchema.parse(JSON.parse(text));
    expect(receipt.commandKind).toBe('enterprise.post_goods_receipt');
    expect(receipt.idempotencyKey).toContain(
      ':enterprise.post_goods_receipt',
    );
    expect(receipt.result.entityType).toBe('delivery');
    expect(receipt.result.version).toBe(1);
    expect(
      receipt.entityChanges.map((change) => change.entityType).sort(),
    ).toEqual(['delivery', 'delivery_line', 'inventory', 'purchase_order', 'purchase_order_line']);

    const inventoryChange = receipt.entityChanges.find(
      (change) => change.entityType === 'inventory',
    );
    expect(inventoryChange?.id).toBe(PRODUCT_DOCK);
    const advanced = advanceBaseVersions(
      [
        {
          system: 'enterprise',
          type: 'inventory',
          id: PRODUCT_DOCK,
          version: inventoryChange?.beforeVersion ?? 0,
        },
      ],
      receipt.entityChanges.map((change) => ({
        entityType: change.entityType,
        entityId: change.id,
        beforeVersion: change.beforeVersion,
        afterVersion: change.afterVersion,
      })),
    );
    expect(advanced[0]?.version).toBe(inventoryChange?.afterVersion);

    const line = await dbOne<{ received_quantity: number; version: number }>(
      `SELECT received_quantity, version FROM enterprise.purchase_order_lines
       WHERE sandbox_id = $1 AND id = $2`,
      [SANDBOX_ID, PO_1001_DOCK_LINE],
    );
    expect(line.received_quantity).toBe(20);

    const inventoryAfter = await dbOne<{ on_hand_quantity: number }>(
      `SELECT on_hand_quantity FROM enterprise.inventory
       WHERE sandbox_id = $1 AND product_id = $2`,
      [SANDBOX_ID, PRODUCT_DOCK],
    );
    expect(inventoryAfter.on_hand_quantity).toBe(inventoryBefore.on_hand_quantity + 10);

    const delivery = await dbOne<{
      reference: string;
      normalized_reference: string;
      status: string;
      purchase_order_id: string;
      version: number;
    }>(
      `SELECT reference, normalized_reference, status, purchase_order_id, version
       FROM enterprise.deliveries
       WHERE sandbox_id = $1 AND id = $2`,
      [SANDBOX_ID, receipt.result.id],
    );
    expect(delivery.reference).toBe('DLV 2026/3001');
    expect(delivery.normalized_reference).toBe('DLV20263001');
    expect(delivery.status).toBe('registered');
    expect(delivery.purchase_order_id).toBe(PO_1001);
    expect(delivery.version).toBe(1);

    const events = await database().query<{
      event_type: string;
      aggregate_type: string;
      aggregate_id: string;
      origin_receipt_id: string;
    }>(
      `SELECT event_type, aggregate_type, aggregate_id, origin_receipt_id
       FROM enterprise.event_outbox
       WHERE sandbox_id = $1 AND origin_action_revision_id = $2
       ORDER BY event_type`,
      [SANDBOX_ID, request.actionRevisionId],
    );
    expect(events.rows.map((row) => row.event_type)).toEqual([
      'enterprise.inventory.changed.v1',
      'enterprise.order.changed.v1',
    ]);
    expect(events.rows.every((row) => row.origin_receipt_id === receipt.id)).toBe(true);
    expect(events.rows.map((row) => row.aggregate_type).sort()).toEqual([
      'inventory',
      'purchase_order',
    ]);

    const replayed = await postReceipt(request);
    const replayText = await replayed.text();
    expect(replayed.status, replayText).toBe(200);
    expect(EnterpriseCommandReceiptSchema.parse(JSON.parse(replayText)).id).toBe(
      receipt.id,
    );
    const deliveryCount = await dbOne<{ count: string }>(
      `SELECT count(*)::text AS count FROM enterprise.deliveries
       WHERE sandbox_id = $1 AND normalized_reference = 'DLV20263001'`,
      [SANDBOX_ID],
    );
    expect(deliveryCount.count).toBe('1');
    const lineAfterReplay = await dbOne<{ received_quantity: number }>(
      `SELECT received_quantity FROM enterprise.purchase_order_lines
       WHERE sandbox_id = $1 AND id = $2`,
      [SANDBOX_ID, PO_1001_DOCK_LINE],
    );
    expect(lineAfterReplay.received_quantity).toBe(20);
  });

  it('is cumulative per purchase-order line and rejects duplicate normalized delivery identities', async () => {
    const inventoryBefore = await dbOne<{ on_hand_quantity: number }>(
      `SELECT on_hand_quantity FROM enterprise.inventory
       WHERE sandbox_id = $1 AND product_id = $2`,
      [SANDBOX_ID, PRODUCT_DOCK],
    );
    const duplicate = await postReceipt(
      commandRequest({
        payload: receiptPayload(PO_1001, 'dlv-2026-3001', PO_1001_DOCK_LINE, 5),
        base: await purchaseOrderBase(PO_1001),
      }),
    );
    expect(duplicate.status).toBe(409);
    expect(await commandError(duplicate)).toBe('CONFLICT');

    const cumulative = await postReceipt(
      commandRequest({
        payload: receiptPayload(PO_1001, 'DLV-2026-3002', PO_1001_DOCK_LINE, 20),
        base: await purchaseOrderBase(PO_1001),
      }),
    );
    const text = await cumulative.text();
    expect(cumulative.status, text).toBe(200);
    EnterpriseCommandReceiptSchema.parse(JSON.parse(text));

    const line = await dbOne<{ received_quantity: number }>(
      `SELECT received_quantity FROM enterprise.purchase_order_lines
       WHERE sandbox_id = $1 AND id = $2`,
      [SANDBOX_ID, PO_1001_DOCK_LINE],
    );
    expect(line.received_quantity).toBe(40);
    const inventoryAfter = await dbOne<{ on_hand_quantity: number }>(
      `SELECT on_hand_quantity FROM enterprise.inventory
       WHERE sandbox_id = $1 AND product_id = $2`,
      [SANDBOX_ID, PRODUCT_DOCK],
    );
    expect(inventoryAfter.on_hand_quantity).toBe(inventoryBefore.on_hand_quantity + 20);
  });

  it('registers a staged delivery, then completes the purchase order with a second receipt', async () => {
    const inventoryBefore = await dbOne<{ on_hand_quantity: number }>(
      `SELECT on_hand_quantity FROM enterprise.inventory
       WHERE sandbox_id = $1 AND product_id = $2`,
      [SANDBOX_ID, PRODUCT_MONITOR_27],
    );
    const staged = await postReceipt(
      commandRequest({
        payload: receiptPayload(PO_1002, 'DLV 2026/2007', PO_1002_MONITOR_LINE, 80),
        base: await purchaseOrderBase(PO_1002),
      }),
    );
    const stagedText = await staged.text();
    expect(staged.status, stagedText).toBe(200);
    const stagedReceipt = EnterpriseCommandReceiptSchema.parse(JSON.parse(stagedText));
    const delivery = await dbOne<{ status: string; version: number }>(
      `SELECT status, version FROM enterprise.deliveries
       WHERE sandbox_id = $1 AND id = $2`,
      [SANDBOX_ID, stagedReceipt.result.id],
    );
    expect(delivery.status).toBe('registered');
    expect(delivery.version).toBe(2);
    const firstLine = await dbOne<{ received_quantity: number }>(
      `SELECT received_quantity FROM enterprise.purchase_order_lines
       WHERE sandbox_id = $1 AND id = $2`,
      [SANDBOX_ID, PO_1002_MONITOR_LINE],
    );
    expect(firstLine.received_quantity).toBe(80);

    const completion = await postReceipt(
      commandRequest({
        payload: receiptPayload(PO_1002, 'DLV-2026-3003', PO_1002_DESK_LINE, 60),
        base: await purchaseOrderBase(PO_1002),
      }),
    );
    const completionText = await completion.text();
    expect(completion.status, completionText).toBe(200);
    const order = await dbOne<{ status: string }>(
      `SELECT status FROM enterprise.purchase_orders
       WHERE sandbox_id = $1 AND id = $2`,
      [SANDBOX_ID, PO_1002],
    );
    expect(order.status).toBe('received');
    const inventoryAfter = await dbOne<{ on_hand_quantity: number }>(
      `SELECT on_hand_quantity FROM enterprise.inventory
       WHERE sandbox_id = $1 AND product_id = $2`,
      [SANDBOX_ID, PRODUCT_MONITOR_27],
    );
    expect(inventoryAfter.on_hand_quantity).toBe(inventoryBefore.on_hand_quantity + 80);

    const late = await postReceipt(
      commandRequest({
        payload: receiptPayload(PO_1002, 'DLV-2026-3004', PO_1002_MONITOR_LINE, 1),
        base: await purchaseOrderBase(PO_1002),
      }),
    );
    expect(late.status).toBe(409);
    expect(await commandError(late)).toBe('CONFLICT');
  });

  it('rejects over-receipt, stale base versions, foreign lines and malformed references', async () => {
    const base = await purchaseOrderBase(PO_1006);
    const over = await postReceipt(
      commandRequest({
        payload: receiptPayload(PO_1006, 'DLV-2026-4001', PO_1006_CHAIR_LINE, 21),
        base,
      }),
    );
    expect(over.status).toBe(409);
    expect(await commandError(over)).toBe('CONFLICT');

    const stale = await postReceipt(
      commandRequest({
        payload: receiptPayload(PO_1006, 'DLV-2026-4002', PO_1006_CHAIR_LINE, 1),
        base: { ...base, version: base.version - 1 },
      }),
    );
    expect(stale.status).toBe(409);
    expect(await commandError(stale)).toBe('STALE_STATE');

    const foreign = await postReceipt(
      commandRequest({
        payload: receiptPayload(PO_1006, 'DLV-2026-4003', PO_1001_DOCK_LINE, 1),
        base,
      }),
    );
    expect(foreign.status).toBe(409);
    expect(await commandError(foreign)).toBe('CONFLICT');

    const malformed = await postReceipt(
      commandRequest({
        payload: receiptPayload(PO_1006, 'DLV#4004', PO_1006_CHAIR_LINE, 1),
        base,
      }),
    );
    expect(malformed.status).toBe(400);
    expect(await commandError(malformed)).toBe('VALIDATION_FAILED');

    const tooManyLines = await postReceipt(
      commandRequest({
        payload: {
          ...receiptPayload(PO_1006, 'DLV-2026-4005', PO_1006_CHAIR_LINE, 1),
          lines: Array.from({ length: 33 }, () => ({
            lineId: PO_1006_CHAIR_LINE,
            quantity: 1,
          })),
        },
        base,
      }),
    );
    expect(tooManyLines.status).toBe(400);
    expect(await commandError(tooManyLines)).toBe('VALIDATION_FAILED');

    const line = await dbOne<{ received_quantity: number }>(
      `SELECT received_quantity FROM enterprise.purchase_order_lines
       WHERE sandbox_id = $1 AND id = $2`,
      [SANDBOX_ID, PO_1006_CHAIR_LINE],
    );
    expect(line.received_quantity).toBe(0);
    const deliveries = await dbOne<{ count: string }>(
      `SELECT count(*)::text AS count FROM enterprise.deliveries
       WHERE sandbox_id = $1 AND normalized_reference LIKE 'DLV202640%'`,
      [SANDBOX_ID],
    );
    expect(deliveries.count).toBe('0');
  });

  it('serializes two concurrent receipts so an order can never be over-received', async () => {
    const inventoryBefore = await dbOne<{ on_hand_quantity: number }>(
      `SELECT on_hand_quantity FROM enterprise.inventory
       WHERE sandbox_id = $1 AND product_id = $2`,
      [SANDBOX_ID, PRODUCT_MONITOR_27],
    );
    const base = await purchaseOrderBase(PO_1003);
    const first = commandRequest({
      payload: receiptPayload(PO_1003, 'DLV-2026-5001', PO_1003_MONITOR_LINE, 30),
      base,
    });
    const second = commandRequest({
      payload: receiptPayload(PO_1003, 'DLV-2026-5002', PO_1003_MONITOR_LINE, 30),
      base,
    });
    const responses = await Promise.all([postReceipt(first), postReceipt(second)]);
    const statuses = responses.map((response) => response.status).sort();
    expect(statuses).toEqual([200, 409]);
    const failure = responses.find((response) => response.status === 409);
    expect(await commandError(failure as Response)).toBe('STALE_STATE');

    const line = await dbOne<{ received_quantity: number }>(
      `SELECT received_quantity FROM enterprise.purchase_order_lines
       WHERE sandbox_id = $1 AND id = $2`,
      [SANDBOX_ID, PO_1003_MONITOR_LINE],
    );
    expect(line.received_quantity).toBe(30);
    const inventoryAfter = await dbOne<{ on_hand_quantity: number }>(
      `SELECT on_hand_quantity FROM enterprise.inventory
       WHERE sandbox_id = $1 AND product_id = $2`,
      [SANDBOX_ID, PRODUCT_MONITOR_27],
    );
    expect(inventoryAfter.on_hand_quantity).toBe(inventoryBefore.on_hand_quantity + 30);
    const deliveries = await dbOne<{ count: string }>(
      `SELECT count(*)::text AS count FROM enterprise.deliveries
       WHERE sandbox_id = $1 AND status = 'registered'
         AND normalized_reference IN ('DLV20265001', 'DLV20265002')`,
      [SANDBOX_ID],
    );
    expect(deliveries.count).toBe('1');
  });

  it('survives a client disconnect after the request and a same-key retry does not repeat effects', async () => {
    const inventoryBefore = await dbOne<{ on_hand_quantity: number }>(
      `SELECT on_hand_quantity FROM enterprise.inventory
       WHERE sandbox_id = $1 AND product_id = $2`,
      [SANDBOX_ID, PRODUCT_MONITOR_32],
    );
    const request = commandRequest({
      payload: receiptPayload(PO_1004, 'DLV-2026-6001', PO_1004_MONITOR_LINE, 5),
      base: await purchaseOrderBase(PO_1004),
    });
    const receiptKey = receiptKeyFor(
      SANDBOX_ID,
      request.actionRevisionId,
      request.itemId,
      'enterprise.post_goods_receipt',
    );

    await postReceiptAndDisconnect(request);
    const committed = await waitForReceiptByKey(receiptKey);
    let receiptId: string;
    if (committed) {
      receiptId = committed.id;
    } else {
      const fallback = await postReceipt(request);
      const fallbackText = await fallback.text();
      expect(fallback.status, fallbackText).toBe(200);
      receiptId = EnterpriseCommandReceiptSchema.parse(
        JSON.parse(fallbackText),
      ).id;
    }

    const retry = await postReceipt(request);
    const retryText = await retry.text();
    expect(retry.status, retryText).toBe(200);
    expect(EnterpriseCommandReceiptSchema.parse(JSON.parse(retryText)).id).toBe(
      receiptId,
    );
    const stored = await dbOne<{ id: string }>(
      `SELECT id FROM enterprise.command_receipts
       WHERE sandbox_id = $1 AND idempotency_key = $2`,
      [SANDBOX_ID, receiptKey],
    );
    expect(stored.id).toBe(receiptId);

    const line = await dbOne<{ received_quantity: number }>(
      `SELECT received_quantity FROM enterprise.purchase_order_lines
       WHERE sandbox_id = $1 AND id = $2`,
      [SANDBOX_ID, PO_1004_MONITOR_LINE],
    );
    expect(line.received_quantity).toBe(35);
    const inventoryAfter = await dbOne<{ on_hand_quantity: number }>(
      `SELECT on_hand_quantity FROM enterprise.inventory
       WHERE sandbox_id = $1 AND product_id = $2`,
      [SANDBOX_ID, PRODUCT_MONITOR_32],
    );
    expect(inventoryAfter.on_hand_quantity).toBe(inventoryBefore.on_hand_quantity + 5);
    const deliveries = await dbOne<{ count: string }>(
      `SELECT count(*)::text AS count FROM enterprise.deliveries
       WHERE sandbox_id = $1 AND normalized_reference = 'DLV20266001'`,
      [SANDBOX_ID],
    );
    expect(deliveries.count).toBe('1');
  });

  it('rejects a receipt that would exceed the on-hand inventory bound', async () => {
    const original = await dbOne<{ on_hand_quantity: number }>(
      `SELECT on_hand_quantity FROM enterprise.inventory
       WHERE sandbox_id = $1 AND product_id = $2`,
      [SANDBOX_ID, PRODUCT_CHAIR],
    );
    await database().query(
      `UPDATE enterprise.inventory SET on_hand_quantity = 999999
       WHERE sandbox_id = $1 AND product_id = $2`,
      [SANDBOX_ID, PRODUCT_CHAIR],
    );
    try {
      const response = await postReceipt(
        commandRequest({
          payload: receiptPayload(PO_1006, 'DLV-2026-7001', PO_1006_CHAIR_LINE, 2),
          base: await purchaseOrderBase(PO_1006),
        }),
      );
      expect(response.status).toBe(409);
      expect(await commandError(response)).toBe('CONFLICT');
      const line = await dbOne<{ received_quantity: number }>(
        `SELECT received_quantity FROM enterprise.purchase_order_lines
         WHERE sandbox_id = $1 AND id = $2`,
        [SANDBOX_ID, PO_1006_CHAIR_LINE],
      );
      expect(line.received_quantity).toBe(0);
    } finally {
      await database().query(
        `UPDATE enterprise.inventory SET on_hand_quantity = $3
         WHERE sandbox_id = $1 AND product_id = $2`,
        [SANDBOX_ID, PRODUCT_CHAIR, original.on_hand_quantity],
      );
    }
  });

  it('accepts uppercase purchase-order and line UUIDs', async () => {
    const purchaseOrderId = '7d000000-0000-4000-8000-00000000000a';
    const lineId = '7e000000-0000-4000-8000-00000000000b';
    await database().query(
      `INSERT INTO enterprise.purchase_orders
         (id, sandbox_id, reference, supplier_id, status, payment_terms,
          delivery_terms, ordered_at, expected_at, version, created_at, updated_at)
       VALUES ($1, $2, 'PO-2026-9002', $3, 'open', 'Net 30', 'DAP Rotterdam',
               now(), now(), 1, now(), now())`,
      [purchaseOrderId, SANDBOX_ID, '10000000-0000-4000-8000-000000000001'],
    );
    await database().query(
      `INSERT INTO enterprise.purchase_order_lines
         (id, sandbox_id, purchase_order_id, line_number, product_id,
          ordered_quantity, received_quantity, unit_price_minor, currency,
          confirmed_arrival_at, version, created_at, updated_at)
       VALUES ($1, $2, $3, 1, $4, 5, 0, 9200, 'EUR', now(), 1, now(), now())`,
      [lineId, SANDBOX_ID, purchaseOrderId, PRODUCT_DOCK],
    );
    const base = await purchaseOrderBase(purchaseOrderId);
    const response = await postReceipt(
      commandRequest({
        payload: receiptPayload(
          purchaseOrderId.toUpperCase(),
          'DLV-2026-8001',
          lineId.toUpperCase(),
          5,
        ),
        base: { ...base, id: base.id.toUpperCase() },
      }),
    );
    const text = await response.text();
    expect(response.status, text).toBe(200);
    EnterpriseCommandReceiptSchema.parse(JSON.parse(text));
    const line = await dbOne<{ received_quantity: number }>(
      `SELECT received_quantity FROM enterprise.purchase_order_lines
       WHERE sandbox_id = $1 AND id = $2`,
      [SANDBOX_ID, lineId],
    );
    expect(line.received_quantity).toBe(5);
  });

  it('requires a finance approval and never becomes automatic in the application', async () => {
    expect(ACTION_HANDLER_CATALOG['enterprise.post_goods_receipt']).toEqual({
      handler: 'goods_receipt',
      approvalRoles: ['approver_finance'],
      automaticAllowed: false,
      financeThresholdApplies: false,
    });
    const item: ActionPlanItem = {
      itemId: randomUUID(),
      target: {
        system: 'enterprise',
        type: 'purchase_order',
        id: PO_1001,
        version: 5,
      },
      dependsOnItemIds: [],
      baseExpectedVersions: [
        { system: 'enterprise', type: 'purchase_order', id: PO_1001, version: 5 },
      ],
      evidenceIds: ['evidence'],
      payload: receiptPayload(PO_1001, 'DLV-2026-9001', PO_1001_DOCK_LINE, 1),
    };
    const approval = computeRequiredApprovalRoles({
      items: [item],
      priorProcurementMinor: 0n,
      financeThresholdMinor: 50_000n,
    });
    expect(approval.requiredRoles).toEqual(['approver_finance']);
    expect(isProcurementPlan([item])).toBe(false);

    const bundle = {
      revision: 'northstar-v1',
      enabledActionKinds: ['enterprise.post_goods_receipt'],
      lowRiskAutomation: { enabled: false, actionKinds: [] },
    } as unknown as PolicyBundle;
    const snapshot = {
      sandboxId: SANDBOX_ID,
      caseId: randomUUID(),
      proposalId: randomUUID(),
      proposalStatus: 'approved',
      revisionId: randomUUID(),
      revisionState: 'approved',
      revisionNumber: 1,
      items: [item],
      planHash: sha256('plan'),
      requiredRoles: ['approver_finance'],
      filledRoles: [],
      policyRevision: 'northstar-v1',
      policyContentHash: sha256('policy'),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      now: new Date().toISOString(),
      executions: [],
      references: {},
      caseStatus: 'open',
      evidenceAvailable: true,
    } as const;
    expect(
      evaluateExecutionPreflight(snapshot, {
        bundle,
        contentHash: sha256('policy'),
      }).reason,
    ).toBe('MISSING_DECISIONS');
    expect(
      evaluateExecutionPreflight(
        { ...snapshot, filledRoles: ['approver_finance'] },
        { bundle, contentHash: sha256('policy') },
      ).reason,
    ).toBe('OK');
  });
});
