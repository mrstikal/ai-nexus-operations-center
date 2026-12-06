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
  type ActionPlanItem,
  type EnterpriseBaseExpectedVersion,
  type EnterpriseCommandRequest,
  type HoldInvoicePayload,
  type MarkInvoiceReconciledPayload,
} from '@nexus/contracts';
import type { PolicyBundle } from '@nexus/contracts';
import { evaluateExecutionPreflight } from '@nexus/application/actions/preflight';
import { ACTION_HANDLER_CATALOG } from '@nexus/domain/policies/action-validation';
import { computeRequiredApprovalRoles } from '@nexus/domain/policies/approvals';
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
const SUPPLIER_BALTIC = '10000000-0000-4000-8000-000000000001';
const SUPPLIER_RHINE = '10000000-0000-4000-8000-000000000002';
const SUPPLIER_IB = '10000000-0000-4000-8000-000000000003';
const PO_1001 = '50000000-0000-4000-8000-000000000001';
const PO_1002 = '50000000-0000-4000-8000-000000000002';
const PO_1003 = '50000000-0000-4000-8000-000000000003';
const INVOICE_3001 = '62000000-0000-4000-8000-000000000001';
const INVOICE_3005 = '62000000-0000-4000-8000-000000000005';
const INVOICE_3006 = '62000000-0000-4000-8000-000000000006';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:integration F32`);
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
    application_name: 'f32-invoice-status-test',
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

async function invoiceBase(invoiceId: string): Promise<EnterpriseBaseExpectedVersion> {
  const row = await dbOne<{ reference: string; version: number }>(
    `SELECT reference, version FROM enterprise.invoices
     WHERE sandbox_id = $1 AND id = $2`,
    [SANDBOX_ID, invoiceId],
  );
  return {
    system: 'enterprise',
    type: 'invoice',
    id: invoiceId,
    reference: row.reference,
    version: row.version,
  };
}

function markPayload(
  overrides: Partial<MarkInvoiceReconciledPayload> & {
    invoiceId: string;
  },
): MarkInvoiceReconciledPayload {
  return {
    kind: 'enterprise.mark_invoice_reconciled',
    reportId: randomUUID(),
    reportHash: sha256(`report-${randomUUID()}`),
    report: {
      supplierId: SUPPLIER_BALTIC,
      purchaseOrderId: PO_1001,
      invoiceVersion: 1,
      currency: 'EUR',
      netMinor: '92000',
      taxMinor: '18400',
      grossMinor: '110400',
      lineCount: 1,
    },
    ...overrides,
  };
}

function holdPayload(
  overrides: Partial<HoldInvoicePayload> & { invoiceId: string },
): HoldInvoicePayload {
  return {
    kind: 'enterprise.hold_invoice',
    reason: 'price_mismatch',
    reportId: randomUUID(),
    reportHash: sha256(`report-${randomUUID()}`),
    report: {
      supplierId: SUPPLIER_RHINE,
      purchaseOrderId: PO_1002,
      invoiceVersion: 1,
      currency: 'EUR',
      netMinor: '1432000',
      taxMinor: '286400',
      grossMinor: '1718400',
      lineCount: 1,
    },
    ...overrides,
  };
}

interface CommandSpec {
  readonly payload: EnterpriseCommandRequest['payloadTemplate'];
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
    planHash: sha256(`f32-plan-${randomUUID()}`),
    itemHash: itemHashFor(spec.payload, baseExpectedVersions),
    baseExpectedVersions,
    payloadTemplate: spec.payload,
    priorReceiptKeys: [],
    executeBefore,
    authorizationValidUntil: new Date(Date.now() + 20_000).toISOString(),
  };
}

async function postCommand(
  request: EnterpriseCommandRequest,
  token: string = requiredEnv('NEXUS_TEST_ENTERPRISE_COMMAND_TOKEN'),
): Promise<Response> {
  const kind = request.payloadTemplate.kind;
  return fetch(apiUrl(`/v1/commands/${kind}`), {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'x-nexus-sandbox-id': SANDBOX_ID,
      'x-correlation-id': `f32-${randomUUID()}`,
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
  await withMigrator(async (client) => {
    await applyEnterpriseMigrations(client, {
      schema: 'enterprise',
      migrations: loadEnterpriseMigrations(path.join(root, 'packages/enterprise-db/migrations')),
    });
    await seedEnterpriseSupply(client, { fixturesDirectory });
  });
  db = migratorClient();
  await db.connect();
  // INV-2026-3009 is a second staged invoice on PO-1001. Leaving it non-void
  // would make the cumulative received-quantity rule reject INV-2026-3001 in
  // this command-focused suite even though the receipt is correct.
  await db.query(
    `UPDATE enterprise.invoices SET status = 'void'
     WHERE sandbox_id = $1 AND id = $2`,
    [SANDBOX_ID, '62000000-0000-4000-8000-000000000009'],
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
});

afterAll(async () => {
  await app?.stop();
  await db?.end();
});

describe('F32 invoice reconciled and hold commands', () => {
  it('marks a staged invoice reconciled once and replays the same receipt', async () => {
    const request = commandRequest({
      payload: markPayload({ invoiceId: INVOICE_3001 }),
      base: await invoiceBase(INVOICE_3001),
    });
    const response = await postCommand(request);
    const text = await response.text();
    expect(response.status, text).toBe(200);
    const receipt = EnterpriseCommandReceiptSchema.parse(JSON.parse(text));
    expect(receipt.commandKind).toBe('enterprise.mark_invoice_reconciled');
    expect(receipt.result.entityType).toBe('invoice');
    expect(receipt.result.id).toBe(INVOICE_3001);
    expect(receipt.result.version).toBe(2);
    expect(receipt.entityChanges).toEqual([
      {
        entityType: 'invoice',
        id: INVOICE_3001,
        beforeVersion: 1,
        afterVersion: 2,
      },
    ]);

    const invoice = await dbOne<{
      status: string;
      hold_reason: string | null;
      net_minor: string;
      gross_minor: string;
      version: number;
    }>(
      `SELECT status, hold_reason, net_minor, gross_minor, version
       FROM enterprise.invoices WHERE sandbox_id = $1 AND id = $2`,
      [SANDBOX_ID, INVOICE_3001],
    );
    expect(invoice.status).toBe('reconciled');
    expect(invoice.hold_reason).toBeNull();
    expect(invoice.net_minor).toBe('92000');
    expect(invoice.gross_minor).toBe('110400');
    expect(invoice.version).toBe(2);

    const events = await database().query<{
      event_type: string;
      aggregate_type: string;
      aggregate_id: string;
      aggregate_version: number;
      origin_receipt_id: string;
    }>(
      `SELECT event_type, aggregate_type, aggregate_id, aggregate_version, origin_receipt_id
       FROM enterprise.event_outbox
       WHERE sandbox_id = $1 AND origin_action_revision_id = $2`,
      [SANDBOX_ID, request.actionRevisionId],
    );
    expect(events.rows).toHaveLength(1);
    expect(events.rows[0]?.event_type).toBe('enterprise.invoice.changed.v1');
    expect(events.rows[0]?.aggregate_type).toBe('invoice');
    expect(events.rows[0]?.aggregate_id).toBe(INVOICE_3001);
    expect(events.rows[0]?.aggregate_version).toBe(2);
    expect(events.rows[0]?.origin_receipt_id).toBe(receipt.id);

    const replayed = await postCommand(request);
    const replayText = await replayed.text();
    expect(replayed.status, replayText).toBe(200);
    expect(EnterpriseCommandReceiptSchema.parse(JSON.parse(replayText)).id).toBe(
      receipt.id,
    );
    const afterReplay = await dbOne<{ version: number }>(
      `SELECT version FROM enterprise.invoices
       WHERE sandbox_id = $1 AND id = $2`,
      [SANDBOX_ID, INVOICE_3001],
    );
    expect(afterReplay.version).toBe(2);

    const lateBase = await invoiceBase(INVOICE_3001);
    const late = await postCommand(
      commandRequest({
        payload: markPayload({
          invoiceId: INVOICE_3001,
          report: {
            supplierId: SUPPLIER_BALTIC,
            purchaseOrderId: PO_1001,
            invoiceVersion: lateBase.version,
            currency: 'EUR',
            netMinor: '92000',
            taxMinor: '18400',
            grossMinor: '110400',
            lineCount: 1,
          },
        }),
        base: lateBase,
      }),
    );
    expect(late.status).toBe(409);
    expect(await commandError(late)).toBe('CONFLICT');
  });

  it('holds a staged invoice with a persisted reason and refuses a second disposition', async () => {
    const request = commandRequest({
      payload: holdPayload({ invoiceId: INVOICE_3005 }),
      base: await invoiceBase(INVOICE_3005),
    });
    const response = await postCommand(request);
    const text = await response.text();
    expect(response.status, text).toBe(200);
    const receipt = EnterpriseCommandReceiptSchema.parse(JSON.parse(text));
    expect(receipt.commandKind).toBe('enterprise.hold_invoice');
    expect(receipt.result.entityType).toBe('invoice');
    expect(receipt.result.version).toBe(2);

    const invoice = await dbOne<{ status: string; hold_reason: string | null }>(
      `SELECT status, hold_reason FROM enterprise.invoices
       WHERE sandbox_id = $1 AND id = $2`,
      [SANDBOX_ID, INVOICE_3005],
    );
    expect(invoice.status).toBe('on_hold');
    expect(invoice.hold_reason).toBe('price_mismatch');

    const event = await dbOne<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM enterprise.event_outbox
       WHERE sandbox_id = $1 AND origin_action_revision_id = $2`,
      [SANDBOX_ID, request.actionRevisionId],
    );
    expect(event.payload['changedFields']).toEqual(['status', 'hold_reason']);
    expect(event.payload['holdReason']).toBe('price_mismatch');

    const second = await postCommand(
      commandRequest({
        payload: markPayload({
          invoiceId: INVOICE_3005,
          report: {
            supplierId: SUPPLIER_RHINE,
            purchaseOrderId: PO_1002,
            invoiceVersion: 2,
            currency: 'EUR',
            netMinor: '1432000',
            taxMinor: '286400',
            grossMinor: '1718400',
            lineCount: 1,
          },
        }),
        base: await invoiceBase(INVOICE_3005),
      }),
    );
    expect(second.status).toBe(409);
    expect(await commandError(second)).toBe('CONFLICT');
    const stillHeld = await dbOne<{ status: string; hold_reason: string | null }>(
      `SELECT status, hold_reason FROM enterprise.invoices
       WHERE sandbox_id = $1 AND id = $2`,
      [SANDBOX_ID, INVOICE_3005],
    );
    expect(stillHeld.status).toBe('on_hold');
    expect(stillHeld.hold_reason).toBe('price_mismatch');
  });

  it('accepts uppercase request UUIDs for the invoice, supplier and purchase order', async () => {
    const supplierId = '7b000000-0000-4000-8000-00000000000a';
    const purchaseOrderId = '7d000000-0000-4000-8000-00000000000c';
    const purchaseOrderLineId = '7e000000-0000-4000-8000-00000000000d';
    const invoiceId = '7c000000-0000-4000-8000-00000000000b';
    const invoiceLineId = '7f000000-0000-4000-8000-00000000000e';
    const productId = '20000000-0000-4000-8000-000000000001';
    await database().query(
      `INSERT INTO enterprise.suppliers
         (id, sandbox_id, reference, name, status, currency, version, created_at, updated_at)
       VALUES ($1, $2, 'SUP-UPPER', 'Uppercase supplier', 'active', 'EUR', 1,
               now(), now())`,
      [supplierId, SANDBOX_ID],
    );
    await database().query(
      `INSERT INTO enterprise.purchase_orders
         (id, sandbox_id, reference, supplier_id, status, payment_terms,
          delivery_terms, ordered_at, expected_at, version, created_at, updated_at)
       VALUES ($1, $2, 'PO-2026-9001', $3, 'open', 'Net 30', 'DAP Rotterdam',
               now(), now(), 1, now(), now())`,
      [purchaseOrderId, SANDBOX_ID, supplierId],
    );
    await database().query(
      `INSERT INTO enterprise.purchase_order_lines
         (id, sandbox_id, purchase_order_id, line_number, product_id,
          ordered_quantity, received_quantity, unit_price_minor, currency,
          confirmed_arrival_at, version, created_at, updated_at)
       VALUES ($1, $2, $3, 1, $4, 5, 5, 1000, 'EUR', now(), 1, now(), now())`,
      [purchaseOrderLineId, SANDBOX_ID, purchaseOrderId, productId],
    );
    await database().query(
      `INSERT INTO enterprise.invoices
         (id, sandbox_id, reference, normalized_number, supplier_id,
          purchase_order_id, status, currency, invoice_date, net_minor,
          tax_minor, gross_minor, version, created_at, updated_at)
       VALUES ($1, $2, 'INV-2026-9001', 'INV20269001', $3, $4, 'staged', 'EUR',
               now(), 1000, 200, 1200, 1, now(), now())`,
      [invoiceId, SANDBOX_ID, supplierId, purchaseOrderId],
    );
    await database().query(
      `INSERT INTO enterprise.invoice_lines
         (id, sandbox_id, invoice_id, line_number, product_id, quantity,
          unit_price_minor, net_minor, tax_rate_bp, tax_minor, gross_minor,
          currency, version, created_at, updated_at)
       VALUES ($1, $2, $3, 1, $4, 1, 1000, 1000, 2000, 200, 1200, 'EUR', 1,
               now(), now())`,
      [invoiceLineId, SANDBOX_ID, invoiceId, productId],
    );

    const base = await invoiceBase(invoiceId);
    const response = await postCommand(
      commandRequest({
        payload: markPayload({
          invoiceId: invoiceId.toUpperCase(),
          report: {
            supplierId: supplierId.toUpperCase(),
            purchaseOrderId: purchaseOrderId.toUpperCase(),
            invoiceVersion: 1,
            currency: 'EUR',
            netMinor: '1000',
            taxMinor: '200',
            grossMinor: '1200',
            lineCount: 1,
          },
        }),
        base: { ...base, id: base.id.toUpperCase() },
      }),
    );
    const text = await response.text();
    expect(response.status, text).toBe(200);
    EnterpriseCommandReceiptSchema.parse(JSON.parse(text));
    const invoice = await dbOne<{ status: string; version: number }>(
      `SELECT status, version FROM enterprise.invoices
       WHERE sandbox_id = $1 AND id = $2`,
      [SANDBOX_ID, invoiceId],
    );
    expect(invoice.status).toBe('reconciled');
    expect(invoice.version).toBe(2);
  });

  it('rejects wrong supplier/purchase order/money, stale versions and report claims that disagree with storage', async () => {
    const base = await invoiceBase(INVOICE_3006);
    const snapshot = {
      supplierId: SUPPLIER_IB,
      purchaseOrderId: PO_1003,
      invoiceVersion: base.version,
      currency: 'EUR' as const,
      netMinor: '690000',
      taxMinor: '138000',
      grossMinor: '828000',
      lineCount: 1,
    };

    const wrongSupplier = await postCommand(
      commandRequest({
        payload: markPayload({
          invoiceId: INVOICE_3006,
          report: { ...snapshot, supplierId: SUPPLIER_BALTIC },
        }),
        base,
      }),
    );
    expect(wrongSupplier.status).toBe(409);
    expect(await commandError(wrongSupplier)).toBe('CONFLICT');

    const wrongOrder = await postCommand(
      commandRequest({
        payload: markPayload({
          invoiceId: INVOICE_3006,
          report: { ...snapshot, purchaseOrderId: PO_1001 },
        }),
        base,
      }),
    );
    expect(wrongOrder.status).toBe(409);
    expect(await commandError(wrongOrder)).toBe('CONFLICT');

    const forgedMoney = await postCommand(
      commandRequest({
        payload: markPayload({
          invoiceId: INVOICE_3006,
          report: { ...snapshot, netMinor: '690001' },
        }),
        base,
      }),
    );
    expect(forgedMoney.status).toBe(409);
    expect(await commandError(forgedMoney)).toBe('CONFLICT');

    const wrongLineCount = await postCommand(
      commandRequest({
        payload: markPayload({
          invoiceId: INVOICE_3006,
          report: { ...snapshot, lineCount: 2 },
        }),
        base,
      }),
    );
    expect(wrongLineCount.status).toBe(409);
    expect(await commandError(wrongLineCount)).toBe('CONFLICT');

    const wrongSnapshotVersion = await postCommand(
      commandRequest({
        payload: markPayload({
          invoiceId: INVOICE_3006,
          report: { ...snapshot, invoiceVersion: base.version + 1 },
        }),
        base,
      }),
    );
    expect(wrongSnapshotVersion.status).toBe(409);
    expect(await commandError(wrongSnapshotVersion)).toBe('STALE_STATE');

    const stale = await postCommand(
      commandRequest({
        payload: markPayload({ invoiceId: INVOICE_3006, report: snapshot }),
        base: { ...base, version: base.version - 1 },
      }),
    );
    expect(stale.status).toBe(409);
    expect(await commandError(stale)).toBe('STALE_STATE');

    const unknown = await postCommand(
      commandRequest({
        payload: markPayload({
          invoiceId: '62000000-0000-4000-8000-000000000999',
          report: { ...snapshot, supplierId: SUPPLIER_IB, purchaseOrderId: PO_1003 },
        }),
        base,
      }),
    );
    expect(unknown.status).toBe(409);
    expect(await commandError(unknown)).toBe('STALE_STATE');

    const invalidReason = commandRequest({
      payload: holdPayload({
        invoiceId: INVOICE_3006,
        report: snapshot,
        reason: 'not-a-reason' as HoldInvoicePayload['reason'],
      }),
      base,
    });
    const invalidReasonResponse = await postCommand(invalidReason);
    expect(invalidReasonResponse.status).toBe(400);
    expect(await commandError(invalidReasonResponse)).toBe('VALIDATION_FAILED');

    const wrongCurrency = commandRequest({
      payload: markPayload({ invoiceId: INVOICE_3006, report: snapshot }),
      base,
    });
    const wrongCurrencyResponse = await postCommand({
      ...wrongCurrency,
      payloadTemplate: {
        ...wrongCurrency.payloadTemplate,
        report: { ...snapshot, currency: 'USD' },
      } as unknown as EnterpriseCommandRequest['payloadTemplate'],
    });
    expect(wrongCurrencyResponse.status).toBe(400);
    expect(await commandError(wrongCurrencyResponse)).toBe('VALIDATION_FAILED');

    const invoice = await dbOne<{
      status: string;
      net_minor: string;
      version: number;
    }>(
      `SELECT status, net_minor, version FROM enterprise.invoices
       WHERE sandbox_id = $1 AND id = $2`,
      [SANDBOX_ID, INVOICE_3006],
    );
    expect(invoice.status).toBe('staged');
    expect(invoice.net_minor).toBe('690000');
    expect(invoice.version).toBe(1);
    const invoices = await dbOne<{ count: string }>(
      `SELECT count(*)::text AS count FROM enterprise.invoices
       WHERE sandbox_id = $1 AND id::text LIKE '62%'`,
      [SANDBOX_ID],
    );
    expect(invoices.count).toBe('10');
  });

  it('keeps the read and command credential boundary', async () => {
    const request = commandRequest({
      payload: markPayload({ invoiceId: INVOICE_3006 }),
      base: await invoiceBase(INVOICE_3006),
    });
    const readToken = requiredEnv('NEXUS_TEST_ENTERPRISE_READ_TOKEN');
    const commandToken = requiredEnv('NEXUS_TEST_ENTERPRISE_COMMAND_TOKEN');

    const commandWithReadToken = await postCommand(request, readToken);
    expect(commandWithReadToken.status).toBe(401);

    const readWithCommandToken = await fetch(
      apiUrl(`/v1/invoice-context?supplierId=${SUPPLIER_IB}&invoiceNumber=INV-2026-3006`),
      {
        headers: {
          authorization: `Bearer ${commandToken}`,
          'x-nexus-sandbox-id': SANDBOX_ID,
          'x-correlation-id': `f32-${randomUUID()}`,
        },
        signal: AbortSignal.timeout(10_000),
      },
    );
    expect(readWithCommandToken.status).toBe(401);

    const readWithReadToken = await fetch(
      apiUrl(`/v1/invoice-context?supplierId=${SUPPLIER_IB}&invoiceNumber=INV-2026-3006`),
      {
        headers: {
          authorization: `Bearer ${readToken}`,
          'x-nexus-sandbox-id': SANDBOX_ID,
          'x-correlation-id': `f32-${randomUUID()}`,
        },
        signal: AbortSignal.timeout(10_000),
      },
    );
    expect(readWithReadToken.status).toBe(200);
  });

  it('registers finance-only invoice dispositions and blocks execution without the finance decision', async () => {
    for (const kind of [
      'enterprise.mark_invoice_reconciled',
      'enterprise.hold_invoice',
    ] as const) {
      expect(ACTION_HANDLER_CATALOG[kind]).toEqual({
        handler: 'invoice_status',
        approvalRoles: ['approver_finance'],
        automaticAllowed: false,
        financeThresholdApplies: false,
      });
    }
    const item: ActionPlanItem = {
      itemId: randomUUID(),
      target: {
        system: 'enterprise',
        type: 'invoice',
        id: INVOICE_3006,
        version: 1,
      },
      dependsOnItemIds: [],
      baseExpectedVersions: [
        { system: 'enterprise', type: 'invoice', id: INVOICE_3006, version: 1 },
      ],
      evidenceIds: ['evidence'],
      payload: markPayload({ invoiceId: INVOICE_3006 }),
    };
    const approval = computeRequiredApprovalRoles({
      items: [item],
      priorProcurementMinor: 0n,
      financeThresholdMinor: 50_000n,
    });
    expect(approval.requiredRoles).toEqual(['approver_finance']);

    const bundle = {
      revision: 'northstar-v1',
      enabledActionKinds: ['enterprise.mark_invoice_reconciled'],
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
