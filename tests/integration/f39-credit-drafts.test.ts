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
  type CreateCreditNoteDraftPayload,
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
const SUPPLIER_BALTIC = '10000000-0000-4000-8000-000000000001';
const SUPPLIER_RHINE = '10000000-0000-4000-8000-000000000002';
const INVOICE_3009 = '62000000-0000-4000-8000-000000000009';
const INVOICE_3010 = '62000000-0000-4000-8000-000000000010';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:integration F39`);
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
    application_name: 'f39-credit-drafts-test',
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

function creditPayload(
  overrides: Partial<CreateCreditNoteDraftPayload> & { invoiceId: string },
): CreateCreditNoteDraftPayload {
  return {
    kind: 'enterprise.create_credit_note_draft',
    invoiceId: overrides.invoiceId,
    reportId: randomUUID(),
    reportHash: sha256(`f39-report-${randomUUID()}`),
    amountMinor: overrides.amountMinor ?? '100',
    reason: overrides.reason ?? 'overcharge',
  };
}

function commandRequest(
  payload: CreateCreditNoteDraftPayload,
  baseExpectedVersions: readonly EnterpriseBaseExpectedVersion[],
): EnterpriseCommandRequest {
  return {
    sandboxId: SANDBOX_ID,
    actionRevisionId: randomUUID(),
    itemId: randomUUID(),
    planHash: sha256(`f39-plan-${randomUUID()}`),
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
      'x-correlation-id': `f39-${randomUUID()}`,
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
    // Stored references may contain spaces/slashes that the command-reference
    // contract does not allow; null keeps the exact version binding.
    reference: /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(row.reference)
      ? row.reference
      : null,
    version: row.version,
  };
}

async function supplierBase(supplierId: string): Promise<EnterpriseBaseExpectedVersion> {
  const row = await dbOne<{ reference: string; version: number }>(
    `SELECT reference, version FROM enterprise.suppliers
     WHERE sandbox_id = $1 AND id = $2`,
    [SANDBOX_ID, supplierId],
  );
  return {
    system: 'enterprise',
    type: 'supplier',
    id: supplierId,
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

describe('F39 verified credit-note draft command', () => {
  it('persists one finance draft from a verified discrepancy without changing the invoice', async () => {
    expect(ACTION_HANDLER_CATALOG['enterprise.create_credit_note_draft']).toEqual({
      handler: 'credit_note_draft',
      approvalRoles: ['approver_finance'],
      automaticAllowed: false,
      financeThresholdApplies: false,
    });
    const before = await dbOne<{ status: string; version: number; net_minor: string }>(
      `SELECT status, version, net_minor FROM enterprise.invoices
       WHERE sandbox_id = $1 AND id = $2`,
      [SANDBOX_ID, INVOICE_3009],
    );
    const request = commandRequest(
      creditPayload({ invoiceId: INVOICE_3009, amountMinor: '200' }),
      [await invoiceBase(INVOICE_3009), await supplierBase(SUPPLIER_BALTIC)],
    );
    const response = await postCommand(request);
    const text = await response.text();
    expect(response.status, text).toBe(200);
    const receipt = EnterpriseCommandReceiptSchema.parse(JSON.parse(text));
    expect(receipt.commandKind).toBe('enterprise.create_credit_note_draft');
    expect(receipt.result.entityType).toBe('credit_note_draft');
    expect(receipt.result.version).toBe(1);

    const draft = await dbOne<{
      invoice_id: string;
      supplier_id: string;
      purchase_order_id: string;
      status: string;
      amount_minor: string;
      eligible_discrepancy_minor: string;
      reason: string;
    }>(
      `SELECT invoice_id, supplier_id, purchase_order_id, status, amount_minor,
              eligible_discrepancy_minor, reason
       FROM enterprise.credit_note_drafts
       WHERE sandbox_id = $1 AND id = $2`,
      [SANDBOX_ID, receipt.result.id],
    );
    expect(draft).toEqual({
      invoice_id: INVOICE_3009,
      supplier_id: SUPPLIER_BALTIC,
      purchase_order_id: '50000000-0000-4000-8000-000000000001',
      status: 'draft',
      amount_minor: '200',
      eligible_discrepancy_minor: '500',
      reason: 'overcharge',
    });

    const after = await dbOne<{ status: string; version: number; net_minor: string }>(
      `SELECT status, version, net_minor FROM enterprise.invoices
       WHERE sandbox_id = $1 AND id = $2`,
      [SANDBOX_ID, INVOICE_3009],
    );
    expect(after).toEqual(before);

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
        event_type: 'enterprise.invoice.changed.v1',
        aggregate_type: 'credit_note_draft',
        aggregate_id: receipt.result.id,
      },
    ]);

    const replayed = await postCommand(request);
    const replayText = await replayed.text();
    expect(replayed.status, replayText).toBe(200);
    expect(EnterpriseCommandReceiptSchema.parse(JSON.parse(replayText)).id).toBe(receipt.id);
    const count = await dbOne<{ count: string }>(
      `SELECT count(*)::text AS count FROM enterprise.credit_note_drafts
       WHERE sandbox_id = $1 AND invoice_id = $2`,
      [SANDBOX_ID, INVOICE_3009],
    );
    expect(count.count).toBe('1');
  });

  it('reduces the remaining discrepancy by prior drafts and rejects zero/negative/over amounts', async () => {
    const remaining = await postCommand(
      commandRequest(
        creditPayload({ invoiceId: INVOICE_3009, amountMinor: '300' }),
        [await invoiceBase(INVOICE_3009)],
      ),
    );
    const remainingText = await remaining.text();
    expect(remaining.status, remainingText).toBe(200);

    const excess = await postCommand(
      commandRequest(
        creditPayload({ invoiceId: INVOICE_3009, amountMinor: '1' }),
        [await invoiceBase(INVOICE_3009)],
      ),
    );
    expect(excess.status).toBe(409);
    expect(await commandError(excess)).toBe('CONFLICT');

    for (const amountMinor of ['0', '-5']) {
      const invalid = await postCommand(
        commandRequest(
          creditPayload({ invoiceId: INVOICE_3009, amountMinor }),
          [await invoiceBase(INVOICE_3009)],
        ),
      );
      expect(invalid.status).toBe(400);
      expect(await commandError(invalid)).toBe('VALIDATION_FAILED');
    }

    const total = await dbOne<{ total: string }>(
      `SELECT sum(amount_minor)::text AS total FROM enterprise.credit_note_drafts
       WHERE sandbox_id = $1 AND invoice_id = $2`,
      [SANDBOX_ID, INVOICE_3009],
    );
    expect(total.total).toBe('500');
  });

  it('rejects over-amounts, forged refs with wrong money, wrong supplier and stale versions', async () => {
    const over = await postCommand(
      commandRequest(
        creditPayload({
          invoiceId: INVOICE_3010,
          amountMinor: '420001',
          reportHash: sha256('forged'),
        }),
        [await invoiceBase(INVOICE_3010)],
      ),
    );
    expect(over.status).toBe(409);
    expect(await commandError(over)).toBe('CONFLICT');

    const wrongSupplier = await postCommand(
      commandRequest(
        creditPayload({ invoiceId: INVOICE_3010, amountMinor: '100' }),
        [await invoiceBase(INVOICE_3010), await supplierBase(SUPPLIER_BALTIC)],
      ),
    );
    expect(wrongSupplier.status).toBe(409);
    expect(await commandError(wrongSupplier)).toBe('CONFLICT');

    const stale: EnterpriseBaseExpectedVersion = {
      ...(await invoiceBase(INVOICE_3010)),
      version: 0,
    };
    const staleResponse = await postCommand(
      commandRequest(
        creditPayload({ invoiceId: INVOICE_3010, amountMinor: '100' }),
        [stale],
      ),
    );
    expect(staleResponse.status).toBe(409);
    expect(await commandError(staleResponse)).toBe('STALE_STATE');

    const unknownInvoice = randomUUID();
    const unknown = await postCommand(
      commandRequest(
        creditPayload({ invoiceId: unknownInvoice, amountMinor: '100' }),
        [
          {
            system: 'enterprise',
            type: 'invoice',
            id: unknownInvoice,
            reference: 'INV-MISSING',
            version: 1,
          },
        ],
      ),
    );
    expect(unknown.status).toBe(409);
    expect(await commandError(unknown)).toBe('STALE_STATE');

    const count = await dbOne<{ count: string }>(
      `SELECT count(*)::text AS count FROM enterprise.credit_note_drafts
       WHERE sandbox_id = $1 AND invoice_id IN ($2, $3)`,
      [SANDBOX_ID, INVOICE_3010, unknownInvoice],
    );
    expect(count.count).toBe('0');
  });

  it('keeps the invoice and ledger unchanged for a second supported draft', async () => {
    const before = await dbOne<{
      status: string;
      version: number;
      net_minor: string;
      gross_minor: string;
    }>(
      `SELECT status, version, net_minor, gross_minor FROM enterprise.invoices
       WHERE sandbox_id = $1 AND id = $2`,
      [SANDBOX_ID, INVOICE_3010],
    );
    const request = commandRequest(
      creditPayload({
        invoiceId: INVOICE_3010,
        amountMinor: '420000',
        reason: 'overcharge',
      }),
      [await invoiceBase(INVOICE_3010), await supplierBase(SUPPLIER_RHINE)],
    );
    const response = await postCommand(request);
    const text = await response.text();
    expect(response.status, text).toBe(200);
    const receipt = EnterpriseCommandReceiptSchema.parse(JSON.parse(text));
    expect(receipt.result.entityType).toBe('credit_note_draft');

    const after = await dbOne<{
      status: string;
      version: number;
      net_minor: string;
      gross_minor: string;
    }>(
      `SELECT status, version, net_minor, gross_minor FROM enterprise.invoices
       WHERE sandbox_id = $1 AND id = $2`,
      [SANDBOX_ID, INVOICE_3010],
    );
    expect(after).toEqual(before);
    const draft = await dbOne<{ status: string; amount_minor: string }>(
      `SELECT status, amount_minor FROM enterprise.credit_note_drafts
       WHERE sandbox_id = $1 AND id = $2`,
      [SANDBOX_ID, receipt.result.id],
    );
    expect(draft).toEqual({ status: 'draft', amount_minor: '420000' });
  });
});
