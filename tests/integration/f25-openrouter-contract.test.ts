import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Client, Pool as PgPoolType } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { GatewayRequest } from '@nexus/contracts';
import { createNexusDb } from '@nexus/db/connection';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createModelCallLedger } from '@nexus/db/repositories/model-calls';
import { createModelConfigValidationStore } from '@nexus/db/repositories/model-config-validations';
import {
  RunModelCaps,
  type BudgetAccount,
  type GatewayLimits,
} from '@nexus/ai/budgets';
import {
  SharedModelGateway,
  type GatewayProvider,
} from '@nexus/ai/gateway';
import {
  assertEndpointSupports,
  assertRoutePricing,
  assertSnapshotCurrent,
  buildLiveModelConfig,
  conservativeMicrousdPerToken,
  EndpointValidationError,
  fetchEndpointCatalog,
  loadPricingSnapshot,
  OpenRouterClient,
  parseEndpointCatalog,
  PricingSnapshotError,
  selectEndpoint,
  validateLiveModelConfig,
} from '@nexus/ai/openrouter';
import {
  loadGatewayLimits,
  loadModelConfig,
  type ModelConfig,
} from '@nexus/ai/router';
import {
  loadFeatures,
  RuntimeCapabilitiesService,
} from '@nexus/application/admin/runtime-capabilities';
import { loadReplayManifest, type ReplayRecord } from '@nexus/ai/replay';

const { Client: PgClient, Pool: PgPool } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run through pnpm test:integration F25`);
  }
  return value;
}

let superuser: Client;
let apiClient: Client;
let workerPool: PgPoolType;
let workerDb: ReturnType<typeof createNexusDb>;
let ledger: ReturnType<typeof createModelCallLedger>;
let limits: GatewayLimits;
let replay: ReturnType<typeof loadReplayManifest>;
let pricing: ReturnType<typeof loadPricingSnapshot>;
let server: ReturnType<typeof createServer>;
let baseUrl = '';
let handler: (request: IncomingMessage, response: ServerResponse) => void;
let requestCount = 0;

function recordOf(id: string): ReplayRecord {
  const record = replay.records.find((entry) => entry.recordId === id);
  if (!record) {
    throw new Error(`Missing replay record ${id}`);
  }
  return record;
}

async function createAccount(): Promise<BudgetAccount> {
  return ledger.createAccount({
    sandboxId: SANDBOX_ID,
    ownerKind: 'run',
    ownerId: randomUUID(),
    parentAccountId: null,
    capMicrousd: '200000',
    maxDepth: limits.maxAccountDepth,
  });
}

function liveConfig(options: {
  readonly fallback?: boolean;
  readonly model?: string;
} = {}): ModelConfig {
  const built = buildLiveModelConfig({ snapshot: pricing });
  const roles = options.model
    ? {
        ...built.roles,
        classify: { ...built.roles.classify, model: options.model },
      }
    : built.roles;
  return {
    ...built,
    revision: 'live-test',
    roles,
    fallback: options.fallback
      ? {
          provider: 'openrouter',
          model: 'anthropic/claude-sonnet-5.5',
          capabilities: ['structured_json', 'streaming'],
          pricing: { inputMicrousdPerToken: '2', outputMicrousdPerToken: '10' },
        }
      : null,
  } as ModelConfig;
}

function requestFor(record: ReplayRecord, account: BudgetAccount): GatewayRequest {
  return {
    ...record.request,
    budgetAccountId: account.id,
    workflowRunId: null,
  };
}

function openRouterClient(): OpenRouterClient {
  return new OpenRouterClient({
    baseUrl: `${baseUrl}`,
    apiKey: 'f25-test-key',
    timeoutMs: 5_000,
    providerConstraint: pricing.providerConstraint,
    maxPromptPriceUsdPerMillion: pricing.models['anthropic/claude-haiku-5.5']!.inputUsdPerMillion,
    maxCompletionPriceUsdPerMillion:
      pricing.models['anthropic/claude-haiku-5.5']!.outputUsdPerMillion,
    toolSchemas: {
      'enterprise.get_purchase_order': {
        type: 'object',
        properties: { identifier: { type: 'string' } },
        required: ['identifier'],
      },
    },
  });
}

function gateway(options: {
  readonly config?: ModelConfig;
  readonly provider?: GatewayProvider | null;
} = {}): SharedModelGateway {
  return new SharedModelGateway({
    config: options.config ?? liveConfig(),
    limits,
    ledger,
    replay: options.config?.mode === 'live' ? null : replay.adapter,
    provider: options.provider === undefined ? openRouterClient() : options.provider,
    caps: new RunModelCaps({ maxPhysicalAttempts: 2, maxToolRounds: 2, maxToolCalls: 12 }),
  });
}

function json(
  response: ServerResponse,
  status: number,
  value: unknown,
): void {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(body)),
  });
  response.end(body);
}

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
  apiClient = new PgClient({
    host: requiredEnv('NEXUS_TEST_PG_HOST'),
    port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
    database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    user: requiredEnv('NEXUS_TEST_NEXUS_API_USER'),
    password: requiredEnv('NEXUS_TEST_NEXUS_API_PASSWORD'),
    connectionTimeoutMillis: 5000,
  });
  await apiClient.connect();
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
  limits = loadGatewayLimits(path.join(root, 'config/limits.json'));
  replay = loadReplayManifest(path.join(root, 'fixtures/replay/v1/manifest.json'));
  pricing = loadPricingSnapshot(path.join(root, 'config/pricing.snapshot.json'));
  server = createServer((request, response) => handler(request, response));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}/api/v1`;
}, 120_000);

afterAll(async () => {
  await new Promise<void>((resolve) => {
    if (!server) {
      resolve();
      return;
    }
    server.close(() => resolve());
  });
  await workerPool?.end();
  await apiClient?.end();
  await superuser?.end();
});

beforeEach(async () => {
  await superuser.query(
    `TRUNCATE TABLE nexus.model_calls, nexus.budget_accounts,
       nexus.model_config_validations CASCADE`,
  );
  requestCount = 0;
  handler = (_request, response) => json(response, 500, { error: { message: 'unset' } });
});

describe('F25 OpenRouter adapter and live preflight', () => {
  it('calls a fake OpenRouter endpoint, validates the schema and settles reported cost', async () => {
    const account = await createAccount();
    let captured: Record<string, unknown> | null = null;
    handler = (request, response) => {
      requestCount += 1;
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      request.on('end', () => {
        captured = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        json(response, 200, {
          id: 'gen-f25',
          choices: [
            {
              message: {
                content: '{"kind":"customer_request","evidenceIds":[],"missingFields":[]}',
              },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.000123 },
        });
      });
    };
    const result = await gateway().invoke(requestFor(recordOf('classify-success'), account));
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(result.provider).toBe('openrouter');
    expect(result.model).toBe('anthropic/claude-haiku-5.5');
    expect(result.cost).toEqual({ amountMicrousd: '123', basis: 'reported' });
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
    expect(requestCount).toBe(1);
    const body = captured as Record<string, unknown> | null;
    expect(body?.['provider']).toMatchObject({
      only: ['azure'],
      allow_fallbacks: false,
      require_parameters: true,
      data_collection: 'deny',
      zdr: true,
      max_price: { prompt: 0.1, completion: 0.5 },
    });
    expect(body?.['response_format']).toMatchObject({
      type: 'json_schema',
      json_schema: { name: 'document.classification.v1', strict: true },
    });
    expect(body?.['stream']).toBe(false);
    const rows = await superuser.query(
      `SELECT state, settled_microusd::text, provider, mode FROM nexus.model_calls`,
    );
    expect(rows.rows[0]).toMatchObject({
      state: 'settled',
      settled_microusd: '123',
      provider: 'openrouter',
      mode: 'live',
    });
  });

  it('repairs one invalid schema response within the two-attempt cap', async () => {
    const account = await createAccount();
    let calls = 0;
    handler = (_request, response) => {
      calls += 1;
      json(response, 200, {
        id: `gen-${calls}`,
        choices: [
          {
            message: {
              content:
                calls === 1
                  ? '{"unexpected":true}'
                  : '{"kind":"customer_request","evidenceIds":[],"missingFields":[]}',
            },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.000123 },
      });
    };
    const result = await gateway().invoke(requestFor(recordOf('classify-success'), account));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.diagnostics).toContain('schema_repair_attempt');
    }
    expect(calls).toBe(2);
  });

  it('uses the configured fallback once for a retryable 429 and never a third attempt', async () => {
    const account = await createAccount();
    let calls = 0;
    handler = (_request, response) => {
      calls += 1;
      if (calls === 1) {
        json(response, 429, { error: { message: 'rate limited' } });
        return;
      }
      json(response, 200, {
        id: `gen-${calls}`,
        choices: [
          {
            message: {
              content: '{"kind":"customer_request","evidenceIds":[],"missingFields":[]}',
            },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.0002 },
      });
    };
    const result = await gateway({ config: liveConfig({ fallback: true }) }).invoke(
      requestFor(recordOf('classify-success'), account),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.model).toBe('anthropic/claude-sonnet-5.5');
      expect(result.diagnostics).toContain('fallback_attempt');
    }
    expect(calls).toBe(2);
  });

  it('maps authorization, rate-limit and server failures without a replay downgrade', async () => {
    const account = await createAccount();
    const cases: Array<[number, string]> = [
      [403, 'UNAUTHORIZED'],
      [429, 'RATE_LIMIT'],
      [500, 'UNAVAILABLE'],
    ];
    for (const [status, code] of cases) {
      handler = (_request, response) => json(response, status, { error: { message: 'failure' } });
      const result = await gateway().invoke(requestFor(recordOf('classify-success'), account));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe(code);
      }
    }
  });

  it('keeps a missing usage/cost response as an uncertain charge', async () => {
    const account = await createAccount();
    handler = (_request, response) => {
      json(response, 200, {
        id: 'gen-no-usage',
        choices: [
          {
            message: {
              content: '{"kind":"customer_request","evidenceIds":[],"missingFields":[]}',
            },
            finish_reason: 'stop',
          },
        ],
      });
    };
    const result = await gateway().invoke(requestFor(recordOf('classify-success'), account));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('UNAVAILABLE');
    }
    const rows = await superuser.query(
      `SELECT state, settled_microusd::text, reserved_microusd::text
       FROM nexus.model_calls`,
    );
    expect(rows.rows[0]?.state).toBe('uncertain');
    expect(rows.rows[0]?.settled_microusd).toBeNull();
    expect(BigInt(rows.rows[0]?.reserved_microusd ?? '0')).toBeGreaterThan(0n);
  });

  it('does not start provider I/O when the caller already aborted', async () => {
    const account = await createAccount();
    const controller = new AbortController();
    controller.abort();
    const result = await gateway().invoke(requestFor(recordOf('classify-success'), account), {
      signal: controller.signal,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('CANCELLED');
    }
    expect(requestCount).toBe(0);
  });

  it('reports a truncated SSE stream as uncertain, not a final answer', async () => {
    handler = (_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
      response.end();
    };
    const events = [];
    for await (const event of openRouterClient().stream({
      route: {
        role: 'classify',
        provider: 'openrouter',
        model: 'anthropic/claude-haiku-5.5',
        capabilities: ['structured_json', 'streaming'],
        prompt: { role: 'classify', version: 'v1', instructions: 'test', contentHash: 'a'.repeat(64) },
        maxOutputTokens: 800,
        pricing: { inputMicrousdPerToken: '1', outputMicrousdPerToken: '1' },
        isFallback: false,
      },
      request: { ...recordOf('classify-success').request, stream: true },
    })) {
      events.push(event);
    }
    expect(events).toContainEqual({ kind: 'text_delta', text: 'partial' });
    expect(events.at(-1)).toMatchObject({
      kind: 'error',
      truncated: true,
      code: 'UNAVAILABLE',
    });
  });

  it('rejects unregistered provider tool calls and a third tool round', async () => {
    const account = await createAccount();
    handler = (_request, response) => {
      json(response, 200, {
        id: 'gen-tool',
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                { function: { name: 'enterprise.get_purchase_order', arguments: '{}' } },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.000123 },
      });
    };
    const request = {
      ...requestFor(recordOf('classify-success'), account),
      allowedToolNames: ['enterprise.get_purchase_order'] as const,
    };
    const result = await gateway().invoke({
      ...request,
      allowedToolNames: [...request.allowedToolNames],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('TOOL_LIMIT');
    }
    const caps = new RunModelCaps({ maxPhysicalAttempts: 2, maxToolRounds: 2, maxToolCalls: 12 });
    caps.consumeToolRound('run-a');
    caps.consumeToolRound('run-a');
    expect(() => caps.consumeToolRound('run-a')).toThrow();
  });

  it('validates endpoint capabilities, provider, context and price against the snapshot', () => {
    const goodCatalog = {
      data: {
        id: 'anthropic/claude-haiku-5.5',
        endpoints: [
          {
            name: 'Azure',
            provider_name: 'Azure',
            context_length: 200000,
            pricing: { prompt: '0.0000001', completion: '0.0000005' },
            supported_parameters: ['response_format', 'stream', 'tools'],
            architecture: { input_modalities: ['text', 'image'] },
          },
        ],
      },
    };
    const catalog = parseEndpointCatalog(goodCatalog);
    const endpoint = selectEndpoint(catalog, 'azure');
    expect(() =>
      assertEndpointSupports({
        role: 'classify',
        model: 'anthropic/claude-haiku-5.5',
        endpoint,
        capabilities: ['structured_json'],
        limits,
        snapshot: pricing,
      }),
    ).not.toThrow();

    expect(() => selectEndpoint(catalog, 'openai')).toThrow(EndpointValidationError);
    const noSchema = parseEndpointCatalog({
      data: {
        id: 'anthropic/claude-haiku-5.5',
        endpoints: [{ ...goodCatalog.data.endpoints[0], supported_parameters: ['stream'] }],
      },
    });
    expect(() =>
      assertEndpointSupports({
        role: 'classify',
        model: 'anthropic/claude-haiku-5.5',
        endpoint: selectEndpoint(noSchema, 'azure'),
        capabilities: ['structured_json'],
        limits,
        snapshot: pricing,
      }),
    ).toThrow(/structured_json/);
    const tooSmall = parseEndpointCatalog({
      data: {
        id: 'anthropic/claude-haiku-5.5',
        endpoints: [{ ...goodCatalog.data.endpoints[0], context_length: 1000 }],
      },
    });
    expect(() =>
      assertEndpointSupports({
        role: 'classify',
        model: 'anthropic/claude-haiku-5.5',
        endpoint: selectEndpoint(tooSmall, 'azure'),
        capabilities: ['structured_json'],
        limits,
        snapshot: pricing,
      }),
    ).toThrow(/context/);
    const tooExpensive = parseEndpointCatalog({
      data: {
        id: 'anthropic/claude-haiku-5.5',
        endpoints: [
          { ...goodCatalog.data.endpoints[0], pricing: { prompt: '0.000001', completion: '0.000005' } },
        ],
      },
    });
    expect(() =>
      assertEndpointSupports({
        role: 'classify',
        model: 'anthropic/claude-haiku-5.5',
        endpoint: selectEndpoint(tooExpensive, 'azure'),
        capabilities: ['structured_json'],
        limits,
        snapshot: pricing,
      }),
    ).toThrow(/price/);
    expect(() => parseEndpointCatalog({ bad: true })).toThrow(EndpointValidationError);
  });

  it('fetches the provider endpoint catalog used by worker preflight', async () => {
    handler = (request, response) => {
      if (!request.url?.includes('/models/anthropic/claude-haiku-5.5/endpoints')) {
        response.writeHead(404);
        response.end();
        return;
      }
      json(response, 200, {
        data: {
          id: 'anthropic/claude-haiku-5.5',
          endpoints: [
            {
              name: 'Azure',
              provider_name: 'Azure',
              context_length: 200000,
              pricing: { prompt: '0.0000001', completion: '0.0000005' },
              supported_parameters: ['response_format', 'stream', 'tools'],
              architecture: { input_modalities: ['text', 'image'] },
            },
          ],
        },
      });
    };
    const catalog = await fetchEndpointCatalog({
      baseUrl,
      model: 'anthropic/claude-haiku-5.5',
    });
    expect(selectEndpoint(catalog, 'azure').provider_name).toBe('Azure');
  });

  it('builds a live config from the snapshot and rejects expired or under-priced routes', () => {
    const config = buildLiveModelConfig({ snapshot: pricing });
    expect(config.mode).toBe('live');
    expect(config.roles.classify?.model).toBe('anthropic/claude-haiku-5.5');
    expect(conservativeMicrousdPerToken('0.10')).toBe('1');
    expect(conservativeMicrousdPerToken('2.00')).toBe('2');
    expect(conservativeMicrousdPerToken('0.02')).toBe('1');
    expect(() =>
      assertSnapshotCurrent({ ...pricing, expiresAt: '2020-01-01T00:00:00.000Z' }),
    ).toThrow(PricingSnapshotError);
    expect(() =>
      assertRoutePricing({
        role: 'classify',
        model: 'anthropic/claude-haiku-5.5',
        pricing: { inputMicrousdPerToken: '0', outputMicrousdPerToken: '0' },
        snapshot: pricing,
      }),
    ).toThrow(PricingSnapshotError);
    const validation = validateLiveModelConfig({
      config,
      snapshot: pricing,
      catalogs: {
        'anthropic/claude-haiku-5.5': {
          data: {
            id: 'anthropic/claude-haiku-5.5',
            endpoints: [
              {
                name: 'Azure',
                provider_name: 'Azure',
                context_length: 200000,
                pricing: { prompt: '0.0000001', completion: '0.0000005' },
                supported_parameters: ['response_format', 'stream', 'tools'],
                architecture: { input_modalities: ['text', 'image'] },
              },
            ],
          },
        },
        'anthropic/claude-sonnet-5.5': {
          data: {
            id: 'anthropic/claude-sonnet-5.5',
            endpoints: [
              {
                name: 'Azure',
                provider_name: 'Azure',
                context_length: 200000,
                pricing: { prompt: '0.000002', completion: '0.00001' },
                supported_parameters: ['response_format', 'stream', 'tools'],
                architecture: { input_modalities: ['text', 'image'] },
              },
            ],
          },
        },
        'openai/text-embedding-3-small': {
          data: {
            id: 'openai/text-embedding-3-small',
            endpoints: [
              {
                name: 'Azure',
                provider_name: 'Azure',
                context_length: 8192,
                pricing: { prompt: '0.00000002', completion: '0' },
                supported_parameters: ['response_format', 'stream', 'tools'],
                architecture: { input_modalities: ['text'] },
              },
            ],
          },
        },
      },
      limits,
      privacyZdrOnly: true,
    });
    expect(validation.checks.some((check) => check.role === 'classify')).toBe(true);
  });

  it('still replays without a key or network and makes no live call', async () => {
    const account = await createAccount();
    const replayConfig = loadModelConfig(path.join(root, 'config/models.default.json'));
    const result = await gateway({
      config: replayConfig,
      provider: null,
    }).invoke(requestFor(recordOf('classify-success'), account));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.cost).toEqual({ amountMicrousd: '0', basis: 'replay' });
    }
    expect(requestCount).toBe(0);
  });

  it('distinguishes live readiness from each missing prerequisite', async () => {
    const features = loadFeatures(path.join(root, 'config/features.json'));
    const validation = {
      configRevision: 'live-test',
      status: 'active',
      keyConfigured: false,
      validatedAt: '2026-11-29T00:00:00.000Z',
      expiresAt: null,
      privacyZdrOnly: true,
    };
    const store = {
      async activeSandbox() {
        return { id: SANDBOX_ID, businessDate: '2026-11-02T09:00:00.000Z' };
      },
      async latestValidation() {
        return validation;
      },
    };
    const noKey = await new RuntimeCapabilitiesService(store, features, {
      adapterInstalled: true,
    }).get();
    expect(noKey.mode).toBe('replay');
    expect(noKey.disabledReason).toContain('key');

    const ready = await new RuntimeCapabilitiesService(
      {
        ...store,
        async latestValidation() {
          return { ...validation, keyConfigured: true };
        },
      },
      features,
      { adapterInstalled: true },
    ).get();
    expect(ready.liveReady).toBe(true);
    expect(ready.mode).toBe('live');
    expect(ready.consequentialLive).toBe(true);

    const expired = await new RuntimeCapabilitiesService(
      {
        ...store,
        async latestValidation() {
          return { ...validation, keyConfigured: true, expiresAt: '2020-01-01T00:00:00.000Z' };
        },
      },
      features,
      { adapterInstalled: true },
    ).get();
    expect(expired.liveReady).toBe(false);
    expect(expired.disabledReason).toContain('expired');

    const noAttestation = await new RuntimeCapabilitiesService(
      {
        ...store,
        async latestValidation() {
          return { ...validation, keyConfigured: true, privacyZdrOnly: false };
        },
      },
      features,
      { adapterInstalled: true },
    ).get();
    expect(noAttestation.liveReady).toBe(false);
    expect(noAttestation.disabledReason).toContain('Privacy attestation');
  });

  it('stores validation/attestation lifecycle and keeps API writes scoped', async () => {
    const store = createModelConfigValidationStore(workerDb);
    const candidate = await store.saveCandidate({
      sandboxId: SANDBOX_ID,
      configRevision: 'live-f25-test',
      mode: 'live',
      configContent: buildLiveModelConfig({ snapshot: pricing }),
    });
    expect(candidate.status).toBe('candidate');
    const validating = await store.markValidating({
      id: candidate.id,
      sandboxId: SANDBOX_ID,
      expectedVersion: candidate.version,
    });
    expect(validating?.status).toBe('validating');
    const ready = await store.completeValidation({
      id: candidate.id,
      sandboxId: SANDBOX_ID,
      expectedVersion: validating!.version,
      status: 'ready',
      keyConfigured: true,
      routeChecks: [{ role: 'classify', status: 'ok' }],
      expiresAt: pricing.expiresAt,
    });
    expect(ready?.status).toBe('ready');
    expect(ready?.keyConfigured).toBe(true);
    expect(ready?.privacyZdrOnly).toBe(false);
    const attested = await store.attestPrivacy({
      id: candidate.id,
      sandboxId: SANDBOX_ID,
      expectedVersion: ready!.version,
      actorId: 'f25-admin',
      source: 'admin attestation: ZDR only',
      zdrOnly: true,
    });
    expect(attested?.privacyZdrOnly).toBe(true);
    const active = await store.activate({
      id: candidate.id,
      sandboxId: SANDBOX_ID,
      expectedVersion: attested!.version,
    });
    expect(active?.status).toBe('active');
    expect((await store.activeForSandbox(SANDBOX_ID))?.id).toBe(candidate.id);

    await expect(
      apiClient.query(
        `INSERT INTO nexus.model_config_validations
           (id, sandbox_id, config_revision, config_hash, mode, status,
            config_content, route_checks, privacy_zdr_only, version,
            created_at, updated_at)
         VALUES ($1, $2, 'api-write', $3, 'live', 'candidate', '{}'::jsonb,
                 '[]'::jsonb, false, 1, clock_timestamp(), clock_timestamp())`,
        [randomUUID(), SANDBOX_ID, 'a'.repeat(64)],
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      apiClient.query(
        `UPDATE nexus.model_config_validations SET status = 'ready' WHERE id = $1`,
        [candidate.id],
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await apiClient.query(
      `UPDATE nexus.model_config_validations
       SET privacy_zdr_only = true,
           privacy_attested_at = clock_timestamp(),
           privacy_attested_by = 'api-admin',
           privacy_attestation_source = 'api attestation',
           version = version + 1,
           updated_at = clock_timestamp()
       WHERE id = $1`,
      [candidate.id],
    );
  });
});
