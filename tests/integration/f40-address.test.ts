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
  EnterpriseCommandReceiptSchema,
  canonicalizeEnterpriseCommandItem,
  type ChangeDeliveryAddressPayload,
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
const OTHER_SANDBOX = '00000000-0000-4000-8000-000000000099';
const CUSTOMER_NORTHWIND = '30000000-0000-4000-8000-000000000001';
const CUSTOMER_BLUEHARBOR = '30000000-0000-4000-8000-000000000002';
const PRODUCT_MONITOR = '20000000-0000-4000-8000-000000000001';
const SO_ELIGIBLE = '60000000-0000-4000-8000-000000000001';
const SO_XSS = '60000000-0000-4000-8000-000000000002';
const SO_INVALID = '60000000-0000-4000-8000-000000000005';
const SO_ALLOCATED = '60000000-0000-4000-8000-000000000006';
const SO_SHIPPED = '60000000-0000-4000-8000-000000000013';
const SO_CHANGED_BODY = '60000000-0000-4000-8000-000000000007';
const SO_SAME_KEY = '60000000-0000-4000-8000-000000000021';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:integration F40`);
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
    application_name: 'f40-address-test',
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

const VALID_ADDRESS = {
  line1: 'Hafenstrasse 12',
  line2: 'Gate 3',
  city: 'Hamburg',
  postalCode: '20457',
  countryCode: 'DE',
} as const;

function addressPayload(
  overrides: Partial<ChangeDeliveryAddressPayload> & { orderId: string },
): ChangeDeliveryAddressPayload {
  return {
    kind: 'enterprise.change_delivery_address',
    orderId: overrides.orderId,
    address: overrides.address ?? { ...VALID_ADDRESS },
  };
}

function commandRequest(
  payload: ChangeDeliveryAddressPayload,
  baseExpectedVersions: readonly EnterpriseBaseExpectedVersion[],
  overrides: { actionRevisionId?: string; itemId?: string; sandboxId?: string } = {},
): EnterpriseCommandRequest {
  return {
    sandboxId: overrides.sandboxId ?? SANDBOX_ID,
    actionRevisionId: overrides.actionRevisionId ?? randomUUID(),
    itemId: overrides.itemId ?? randomUUID(),
    planHash: sha256(`f40-plan-${randomUUID()}`),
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
      'x-correlation-id': `f40-${randomUUID()}`,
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

describe('F40 pre-dispatch delivery address command', () => {
  it('stores exactly one bounded address before dispatch without touching order money/quantity', async () => {
    expect(ACTION_HANDLER_CATALOG['enterprise.change_delivery_address']).toEqual({
      handler: 'delivery_address',
      approvalRoles: ['approver_ops'],
      automaticAllowed: false,
      financeThresholdApplies: false,
    });
    const beforeOrder = await dbOne<{
      status: string;
      version: number;
      quantity: number;
      unit_price_minor: string;
    }>(
      `SELECT o.status, o.version, l.quantity, l.unit_price_minor
       FROM enterprise.sales_orders o
       JOIN enterprise.sales_order_lines l
         ON l.sandbox_id = o.sandbox_id AND l.sales_order_id = o.id
       WHERE o.sandbox_id = $1 AND o.id = $2`,
      [SANDBOX_ID, SO_ELIGIBLE],
    );
    const request = commandRequest(
      addressPayload({ orderId: SO_ELIGIBLE }),
      [await salesOrderBase(SO_ELIGIBLE), await customerBase(CUSTOMER_NORTHWIND)],
    );
    const response = await postCommand(request);
    const text = await response.text();
    expect(response.status, text).toBe(200);
    const receipt = EnterpriseCommandReceiptSchema.parse(JSON.parse(text));
    expect(receipt.commandKind).toBe('enterprise.change_delivery_address');
    expect(receipt.result.entityType).toBe('delivery_address');
    expect(receipt.result.version).toBe(1);

    const stored = await dbOne<{
      sales_order_id: string;
      line1: string;
      line2: string | null;
      city: string;
      postal_code: string;
      country_code: string;
      version: number;
    }>(
      `SELECT sales_order_id, line1, line2, city, postal_code, country_code, version
       FROM enterprise.sales_order_delivery_addresses
       WHERE sandbox_id = $1 AND sales_order_id = $2`,
      [SANDBOX_ID, SO_ELIGIBLE],
    );
    expect(stored).toEqual({
      sales_order_id: SO_ELIGIBLE,
      line1: VALID_ADDRESS.line1,
      line2: VALID_ADDRESS.line2,
      city: VALID_ADDRESS.city,
      postal_code: VALID_ADDRESS.postalCode,
      country_code: VALID_ADDRESS.countryCode,
      version: 1,
    });

    const afterOrder = await dbOne<{
      status: string;
      version: number;
      quantity: number;
      unit_price_minor: string;
    }>(
      `SELECT o.status, o.version, l.quantity, l.unit_price_minor
       FROM enterprise.sales_orders o
       JOIN enterprise.sales_order_lines l
         ON l.sandbox_id = o.sandbox_id AND l.sales_order_id = o.id
       WHERE o.sandbox_id = $1 AND o.id = $2`,
      [SANDBOX_ID, SO_ELIGIBLE],
    );
    expect(afterOrder).toEqual(beforeOrder);

    const outbox = await database().query<{
      event_type: string;
      aggregate_type: string;
      aggregate_id: string;
      payload: Record<string, unknown>;
    }>(
      `SELECT event_type, aggregate_type, aggregate_id, payload
       FROM enterprise.event_outbox
       WHERE sandbox_id = $1 AND origin_action_revision_id = $2`,
      [SANDBOX_ID, request.actionRevisionId],
    );
    expect(outbox.rows).toHaveLength(1);
    expect(outbox.rows[0]?.event_type).toBe('enterprise.order.changed.v1');
    expect(outbox.rows[0]?.aggregate_type).toBe('delivery_address');
    expect(outbox.rows[0]?.aggregate_id).toBe(receipt.result.id);
    expect(JSON.stringify(outbox.rows[0]?.payload)).not.toContain(
      VALID_ADDRESS.line1,
    );

    const replayed = await postCommand(request);
    const replayText = await replayed.text();
    expect(replayed.status, replayText).toBe(200);
    expect(EnterpriseCommandReceiptSchema.parse(JSON.parse(replayText)).id).toBe(receipt.id);
    const count = await dbOne<{ count: string }>(
      `SELECT count(*)::text AS count FROM enterprise.sales_order_delivery_addresses
       WHERE sandbox_id = $1 AND sales_order_id = $2`,
      [SANDBOX_ID, SO_ELIGIBLE],
    );
    expect(count.count).toBe('1');
  });

  it('rejects hostile, control-character and oversized address text without persisting it', async () => {
    const canary = '<script>window.__f40Xss=1</script>';
    const xss = await postCommand(
      commandRequest(
        addressPayload({
          orderId: SO_XSS,
          address: { ...VALID_ADDRESS, line1: canary },
        }),
        [await salesOrderBase(SO_XSS)],
      ),
    );
    expect(xss.status).toBe(400);
    expect(await commandError(xss)).toBe('VALIDATION_FAILED');
    const stored = await dbOne<{ count: string }>(
      `SELECT count(*)::text AS count FROM enterprise.sales_order_delivery_addresses
       WHERE sandbox_id = $1 AND sales_order_id = $2`,
      [SANDBOX_ID, SO_XSS],
    );
    expect(stored.count).toBe('0');
    const leaked = await dbOne<{ count: string }>(
      `SELECT count(*)::text AS count FROM enterprise.event_outbox
       WHERE sandbox_id = $1 AND payload::text LIKE $2`,
      [SANDBOX_ID, `%${canary}%`],
    );
    expect(leaked.count).toBe('0');

    const invalidAddresses = [
      { ...VALID_ADDRESS, postalCode: '!' },
      { ...VALID_ADDRESS, countryCode: 'deu' },
      { ...VALID_ADDRESS, city: '' },
      { ...VALID_ADDRESS, line1: 'x'.repeat(201) },
      { ...VALID_ADDRESS, line1: 'control\u0000character' },
    ];
    for (const address of invalidAddresses) {
      const invalid = await postCommand(
        commandRequest(
          addressPayload({ orderId: SO_INVALID, address }),
          [await salesOrderBase(SO_INVALID)],
        ),
      );
      expect(invalid.status).toBe(400);
      expect(await commandError(invalid)).toBe('VALIDATION_FAILED');
    }
    const count = await dbOne<{ count: string }>(
      `SELECT count(*)::text AS count FROM enterprise.sales_order_delivery_addresses
       WHERE sandbox_id = $1 AND sales_order_id = $2`,
      [SANDBOX_ID, SO_INVALID],
    );
    expect(count.count).toBe('0');
  });

  it('rejects an allocated order, a shipped order, stale versions and a wrong customer', async () => {
    await database().query(
      `INSERT INTO enterprise.inventory_reservations
         (id, sandbox_id, product_id, sales_order_id, status, quantity, version,
          created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'active', 1, 1, clock_timestamp(), clock_timestamp())`,
      [
        '7e000000-0000-4000-8000-000000000001',
        SANDBOX_ID,
        PRODUCT_MONITOR,
        SO_ALLOCATED,
      ],
    );
    const allocated = await postCommand(
      commandRequest(
        addressPayload({ orderId: SO_ALLOCATED }),
        [await salesOrderBase(SO_ALLOCATED)],
      ),
    );
    expect(allocated.status).toBe(409);
    expect(await commandError(allocated)).toBe('CONFLICT');

    const shipped = await postCommand(
      commandRequest(
        addressPayload({ orderId: SO_SHIPPED }),
        [await salesOrderBase(SO_SHIPPED)],
      ),
    );
    expect(shipped.status).toBe(409);
    expect(await commandError(shipped)).toBe('CONFLICT');

    const stale = await postCommand(
      commandRequest(
        addressPayload({ orderId: SO_CHANGED_BODY }),
        [{ ...(await salesOrderBase(SO_CHANGED_BODY)), version: 0 }],
      ),
    );
    expect(stale.status).toBe(409);
    expect(await commandError(stale)).toBe('STALE_STATE');

    const wrongCustomer = await postCommand(
      commandRequest(
        addressPayload({ orderId: SO_CHANGED_BODY }),
        [
          await salesOrderBase(SO_CHANGED_BODY),
          await customerBase(CUSTOMER_BLUEHARBOR),
        ],
      ),
    );
    expect(wrongCustomer.status).toBe(409);
    expect(await commandError(wrongCustomer)).toBe('CONFLICT');

    const wrongSandbox = await postCommand(
      commandRequest(
        addressPayload({ orderId: SO_CHANGED_BODY }),
        [await salesOrderBase(SO_CHANGED_BODY)],
        { sandboxId: OTHER_SANDBOX },
      ),
    );
    expect(wrongSandbox.status).toBe(403);
    expect(await commandError(wrongSandbox)).toBe('FORBIDDEN');
  });

  it('rejects a changed body after approval and a same-key business mismatch', async () => {
    const base = await salesOrderBase(SO_CHANGED_BODY);
    const request = commandRequest(
      addressPayload({ orderId: SO_CHANGED_BODY }),
      [base],
    );
    const tampered = JSON.parse(JSON.stringify(request)) as EnterpriseCommandRequest;
    (tampered.payloadTemplate as ChangeDeliveryAddressPayload).address = {
      ...VALID_ADDRESS,
      city: 'Berlin',
    };
    const changedBody = await postCommand(tampered);
    expect(changedBody.status).toBe(400);
    expect(await commandError(changedBody)).toBe('VALIDATION_FAILED');

    const accepted = commandRequest(
      addressPayload({ orderId: SO_SAME_KEY }),
      [await salesOrderBase(SO_SAME_KEY), await customerBase('30000000-0000-4000-8000-000000000009')],
    );
    const first = await postCommand(accepted);
    const firstText = await first.text();
    expect(first.status, firstText).toBe(200);
    const receipt = EnterpriseCommandReceiptSchema.parse(JSON.parse(firstText));

    const changedPayload = addressPayload({
      orderId: SO_SAME_KEY,
      address: { ...VALID_ADDRESS, city: 'Bremen' },
    });
    const mismatched: EnterpriseCommandRequest = {
      ...accepted,
      planHash: sha256(`f40-other-plan-${randomUUID()}`),
      payloadTemplate: changedPayload,
      itemHash: itemHashFor(changedPayload, accepted.baseExpectedVersions),
    };
    const sameKey = await postCommand(mismatched);
    expect(sameKey.status).toBe(409);
    expect(await commandError(sameKey)).toBe('IDEMPOTENCY_MISMATCH');
    const count = await dbOne<{ count: string }>(
      `SELECT count(*)::text AS count FROM enterprise.command_receipts
       WHERE sandbox_id = $1 AND id = $2`,
      [SANDBOX_ID, receipt.id],
    );
    expect(count.count).toBe('1');
  });
});
