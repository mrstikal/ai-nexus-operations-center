import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Client, Pool as PgPoolType } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { GatewayRequest } from '@nexus/contracts';
import { createNexusDb } from '@nexus/db/connection';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createModelCallLedger } from '@nexus/db/repositories/model-calls';
import { SharedModelGateway, type GatewayProvider } from '@nexus/ai/gateway';
import { RunModelCaps, type GatewayLimits } from '@nexus/ai/budgets';
import { loadGatewayLimits } from '@nexus/ai/router';
import { loadPricingSnapshot, OpenRouterClient } from '@nexus/ai/openrouter';
import { parseModelConfig } from '@nexus/ai/router';
import { buildModelRevision } from '@nexus/application/admin/model-config';
import { createRegistryNativeToolDispatcher } from '@nexus/integrations/tools/native-dispatcher';
import {
  createToolRegistry,
  type ToolDefinition,
} from '@nexus/integrations/tools/registry';

const { Client: PgClient, Pool: PgPool } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const TOOL_NAME = 'enterprise.get_purchase_order' as const;
const OUTPUT_SCHEMA = 'evaluation.communication_draft.v1';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run through pnpm test:integration F88`);
  }
  return value;
}

let superuser: Client;
let workerPool: PgPoolType;
let workerDb: ReturnType<typeof createNexusDb>;
let ledger: ReturnType<typeof createModelCallLedger>;
let limits: GatewayLimits;
let server: ReturnType<typeof createServer>;
let baseUrl = '';
let providerRequests: Array<Record<string, unknown>> = [];
let providerPlan: 'content' | 'tool' | 'mismatch' | 'anonymous' = 'content';

function json(response: ServerResponse, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(200, {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(body)),
  });
  response.end(body);
}

function finalContent() {
  return {
    recipientKind: 'supplier',
    subject: 'Delivery update',
    body: 'Please confirm the revised delivery date.',
    evidenceIds: [],
  };
}

function fakeProvider(request: IncomingMessage, response: ServerResponse): void {
  let raw = '';
  request.on('data', (chunk: Buffer) => {
    raw += chunk.toString('utf8');
  });
  request.on('end', () => {
    const body = JSON.parse(raw) as Record<string, unknown>;
    providerRequests.push(body);
    const providerFields =
      providerPlan === 'mismatch'
        ? { provider: 'OpenAI', model: 'anthropic/claude-haiku-5.5' }
        : providerPlan === 'anonymous'
          ? {}
          : { provider: 'Anthropic', model: 'anthropic/claude-haiku-5.5' };
    const wantsTool =
      providerPlan === 'tool' && !JSON.stringify(body['messages'] ?? '').includes('NATIVE_TOOL_RESULTS_JSON');
    json(response, {
      id: `req-f88-${providerRequests.length}`,
      ...providerFields,
      choices: [
        {
          message: wantsTool
            ? {
                tool_calls: [
                  {
                    id: 'call-1',
                    function: {
                      name: TOOL_NAME,
                      arguments: JSON.stringify({ identifier: 'PO-2026-1001' }),
                    },
                  },
                ],
              }
            : { content: JSON.stringify(finalContent()) },
        },
      ],
      usage: { prompt_tokens: 20, completion_tokens: 10, cost: 0.000003 },
    });
  });
}

function liveConfig() {
  const content = buildModelRevision(
    {
      configRevision: 'models-live-f88',
      mode: 'live',
      chatModel: 'anthropic/claude-haiku-5.5',
      verifyModel: 'anthropic/claude-sonnet-5.5',
      embedModel: 'openai/text-embedding-3-small',
      fallbackModel: null,
    },
    JSON.parse(
      JSON.stringify(loadPricingSnapshot(path.join(root, 'config/pricing.snapshot.json'))),
    ) as ReturnType<typeof loadPricingSnapshot>,
  ) as unknown as Record<string, unknown>;
  const roles = content['roles'] as Record<string, Record<string, unknown>>;
  roles['write'] = {
    ...roles['write'],
    upstreamProvider: 'Anthropic',
    capabilities: ['structured_json', 'tool'],
  };
  return parseModelConfig(content);
}

async function createAccount(cap = '100000'): Promise<string> {
  const account = await ledger.createAccount({
    sandboxId: SANDBOX_ID,
    ownerKind: 'run',
    ownerId: randomUUID(),
    parentAccountId: null,
    capMicrousd: cap,
    maxDepth: limits.maxAccountDepth,
  });
  return account.id;
}

function request(accountId: string, extra: Partial<GatewayRequest> = {}): GatewayRequest {
  return {
    role: 'write',
    capabilities: ['structured_json'],
    messages: [{ role: 'user', content: [{ kind: 'text', text: 'Write an update.' }] }],
    outputSchemaId: OUTPUT_SCHEMA,
    allowedToolNames: [],
    workflowRunId: null,
    budgetAccountId: accountId,
    maxOutputTokens: 1200,
    stream: false,
    ...extra,
  };
}

function gateway(input: {
  readonly accountId: string;
  readonly dispatcher?: ReturnType<typeof createRegistryNativeToolDispatcher>;
  readonly caps?: RunModelCaps;
}): SharedModelGateway {
  const provider: GatewayProvider = new OpenRouterClient({
    baseUrl,
    apiKey: 'f88-integration-key',
    providerConstraint: 'Anthropic',
    maxPromptPriceUsdPerMillion: '100',
    maxCompletionPriceUsdPerMillion: '100',
  });
  return new SharedModelGateway({
    config: liveConfig(),
    limits,
    ledger,
    replay: null,
    provider,
    caps:
      input.caps ??
      new RunModelCaps({
        maxPhysicalAttempts: 2,
        maxToolRounds: 1,
        maxToolCalls: 2,
      }),
    toolDispatcher: input.dispatcher ?? null,
  });
}

function customTool(execute: (args: unknown) => Promise<unknown>): {
  definition: ToolDefinition;
  dispatcher: ReturnType<typeof createRegistryNativeToolDispatcher>;
} {
  const definition: ToolDefinition = {
    descriptor: {
      name: TOOL_NAME,
      schemaVersion: 1,
      permission: ['admin', 'operator'],
      toolClass: 'read',
      supportedScenarios: ['A'],
      maxResults: 5,
      timeoutMs: 1000,
      retryable: false,
      redaction: { mode: 'none', allowedFields: [] },
      budgetWeight: 1,
      argumentSchemaId: 'enterprise.get_purchase_order.arguments.v1',
      resultSchemaId: 'enterprise.get_purchase_order.result.v1',
      maxArgumentBytes: 1024,
      maxResultBytes: 4096,
    },
    argumentSchema: z.object({ identifier: z.string().min(1).max(64) }).strict(),
    resultSchema: z
      .object({ sandboxId: z.uuid(), value: z.string().min(1).max(100) })
      .strict(),
    countResults: () => 1,
    execute: async (args) => execute(args),
  };
  return {
    definition,
    dispatcher: createRegistryNativeToolDispatcher({
      definitions: [definition],
      registry: createToolRegistry([definition]),
    }),
  };
}

describe('F88 provider attribution and native tool protocol', () => {
  beforeAll(async () => {
    superuser = new PgClient({
      host: requiredEnv('NEXUS_TEST_PG_HOST'),
      port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
      database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
      user: requiredEnv('NEXUS_TEST_SUPERUSER_USER'),
      password: requiredEnv('NEXUS_TEST_SUPERUSER_PASSWORD'),
      connectionTimeoutMillis: 5000,
    });
    const migrator = new PgClient({
      host: requiredEnv('NEXUS_TEST_PG_HOST'),
      port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
      database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
      user: requiredEnv('NEXUS_TEST_NEXUS_MIGRATOR_USER'),
      password: requiredEnv('NEXUS_TEST_NEXUS_MIGRATOR_PASSWORD'),
      connectionTimeoutMillis: 5000,
    });
    await superuser.connect();
    await migrator.connect();
    try {
      await applyMigrations(migrator, {
        schema: 'nexus',
        migrations: loadMigrations(path.join(root, 'packages/db/migrations')),
      });
    } finally {
      await migrator.end();
    }
    workerPool = new PgPool({
      host: requiredEnv('NEXUS_TEST_PG_HOST'),
      port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
      database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
      user: requiredEnv('NEXUS_TEST_NEXUS_WORKER_USER'),
      password: requiredEnv('NEXUS_TEST_NEXUS_WORKER_PASSWORD'),
      max: 2,
    });
    workerDb = createNexusDb(workerPool);
    ledger = createModelCallLedger(workerDb);
    limits = loadGatewayLimits(path.resolve('config/limits.json'));
    server = createServer(fakeProvider);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve()),
    );
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}/api/v1`;
  }, 180_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await workerPool?.end();
    await superuser?.end();
  });

  beforeEach(async () => {
    providerRequests = [];
    providerPlan = 'content';
    await superuser.query(
      `TRUNCATE TABLE
         nexus.model_calls, nexus.budget_accounts, nexus.operation_admissions,
         nexus.model_config_validations, nexus.model_runtime_signals
       CASCADE`,
    );
  }, 120_000);

  it('records requested and reported identity and distinguishes a missing report', async () => {
    const accountId = await createAccount();
    const result = await gateway({ accountId }).invoke(request(accountId));
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.attribution).toMatchObject({
      requestedTransport: 'openrouter',
      requestedModel: 'anthropic/claude-haiku-5.5',
      upstreamConstraint: 'Anthropic',
      reportedProvider: 'Anthropic',
      reportedModel: 'anthropic/claude-haiku-5.5',
      providerRequestId: 'req-f88-1',
      metadataIdentity: 'models-live-f88',
    });
    const rows = await superuser.query<{
      requested_model: string;
      requested_transport: string;
      upstream_constraint: string;
      reported_provider: string;
      reported_model: string;
      provider_request_id: string;
      model_metadata_identity: string;
    }>(
      `SELECT requested_model, requested_transport, upstream_constraint,
              reported_provider, reported_model, provider_request_id,
              model_metadata_identity
       FROM nexus.model_calls`,
    );
    expect(rows.rows[0]).toMatchObject({
      requested_model: 'anthropic/claude-haiku-5.5',
      requested_transport: 'openrouter',
      upstream_constraint: 'Anthropic',
      reported_provider: 'Anthropic',
      reported_model: 'anthropic/claude-haiku-5.5',
      provider_request_id: 'req-f88-1',
      model_metadata_identity: 'models-live-f88',
    });

    providerPlan = 'anonymous';
    const anonymousAccount = await createAccount();
    const anonymous = await gateway({ accountId: anonymousAccount }).invoke(
      request(anonymousAccount),
    );
    expect(anonymous.ok).toBe(true);
    if (anonymous.ok) {
      expect(anonymous.attribution?.reportedProvider).toBeNull();
      expect(anonymous.attribution?.reportedModel).toBeNull();
      expect(anonymous.attribution?.providerRequestId).toBe('req-f88-2');
    }
  }, 120_000);

  it('fails a reported identity outside the selected constraint', async () => {
    providerPlan = 'mismatch';
    const accountId = await createAccount();
    const result = await gateway({ accountId }).invoke(request(accountId));
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.code).toBe('UNAVAILABLE');
    expect(result.diagnostics).toContain('provider_identity_mismatch');
    expect(result.attribution?.reportedProvider).toBe('OpenAI');
    expect(result.attribution?.upstreamConstraint).toBe('Anthropic');
  }, 120_000);

  it('dispatches a registered read tool and resumes the same pinned call', async () => {
    providerPlan = 'tool';
    const accountId = await createAccount();
    const tool = customTool(async () => ({
      sandboxId: SANDBOX_ID,
      value: 'PO-2026-1001 found',
    }));
    const result = await gateway({
      accountId,
      dispatcher: tool.dispatcher,
      caps: new RunModelCaps({
        maxPhysicalAttempts: 2,
        maxToolRounds: 1,
        maxToolCalls: 2,
      }),
    }).invoke(
      request(accountId, {
        capabilities: ['structured_json', 'tool'],
        allowedToolNames: [TOOL_NAME],
        toolContext: {
          sandboxId: SANDBOX_ID,
          requestId: 'f88-request',
          correlationId: 'f88-correlation',
          actor: { kind: 'human', id: 'f88-integrator', roles: ['admin'] },
          scenario: 'A',
          workflowStep: 'f88.native_tool',
        },
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.toolTraces).toEqual([
      {
        toolName: TOOL_NAME,
        outcome: 'succeeded',
        errorCode: null,
        durationMs: expect.any(Number),
      },
    ]);
    expect(providerRequests).toHaveLength(2);
    expect(JSON.stringify(providerRequests[1]?.['messages'])).toContain(
      'NATIVE_TOOL_RESULTS_JSON',
    );
    expect(JSON.stringify(providerRequests[1]?.['messages'])).toContain(
      'PO-2026-1001 found',
    );
    const continuation = providerRequests[1]?.['messages'] as Array<
      Record<string, unknown>
    >;
    expect(
      continuation.some(
        (message) =>
          message['role'] === 'assistant' &&
          Array.isArray(message['tool_calls']) &&
          (message['tool_calls'] as Array<{ id?: string }>)[0]?.id === 'call-1',
      ),
    ).toBe(true);
    expect(
      continuation.some(
        (message) =>
          message['role'] === 'tool' &&
          message['tool_call_id'] === 'call-1',
      ),
    ).toBe(true);
    const calls = await superuser.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM nexus.model_calls`,
    );
    expect(calls.rows[0]?.count).toBe('2');
  }, 120_000);

  it('rejects an unregistered or foreign-sandbox native tool without executing a write', async () => {
    providerPlan = 'tool';
    const accountId = await createAccount();
    const tool = customTool(async () => ({
      sandboxId: '00000000-0000-4000-8000-000000000099',
      value: 'foreign',
    }));
    const result = await gateway({
      accountId,
      dispatcher: tool.dispatcher,
    }).invoke(
      request(accountId, {
        capabilities: ['structured_json', 'tool'],
        allowedToolNames: [TOOL_NAME],
        toolContext: {
          sandboxId: SANDBOX_ID,
          requestId: 'f88-request',
          correlationId: 'f88-correlation',
          actor: { kind: 'human', id: 'f88-integrator', roles: ['admin'] },
          scenario: 'A',
          workflowStep: 'f88.native_tool',
        },
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('TOOL_LIMIT');
      expect(result.diagnostics.some((entry) => entry.includes('TOOL_SANDBOX_MISMATCH'))).toBe(true);
      expect(result.toolTraces?.[0]?.outcome).toBe('failed');
    }

    const noToolAccount = await createAccount();
    const notAllowed = await gateway({ accountId: noToolAccount }).invoke(
      request(noToolAccount, {
        capabilities: ['structured_json', 'tool'],
        allowedToolNames: [],
      }),
    );
    expect(notAllowed.ok).toBe(false);
  }, 120_000);
});
