import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  fetchEndpointCatalog,
  loadPricingSnapshot,
  validateLiveModelConfig,
  type OpenRouterEndpointCatalog,
} from '@nexus/ai/openrouter';
import { loadGatewayLimits, parseModelConfig } from '@nexus/ai/router';
import type { ModelPreflightAiPorts } from '@nexus/application/admin/model-preflight';

/**
 * Bind the production adapter functions to the application preflight ports.
 * Tests use the same parsing, metadata fetch and route validation as the worker.
 */
export function metadataAiPorts(): ModelPreflightAiPorts {
  return {
    parseConfig: (content) => parseModelConfig(content),
    loadPricingSnapshot: (pricingPath) => loadPricingSnapshot(pricingPath),
    loadGatewayLimits: (limitsPath) => loadGatewayLimits(limitsPath),
    fetchEndpointCatalog: ({ model, baseUrl }) =>
      fetchEndpointCatalog({
        model,
        ...(baseUrl === undefined ? {} : { baseUrl }),
      }),
    validate: ({ config, snapshot, catalogs, limits, privacyZdrOnly }) => {
      const validation = validateLiveModelConfig({
        config: config as ReturnType<typeof parseModelConfig>,
        snapshot: snapshot as ReturnType<typeof loadPricingSnapshot>,
        catalogs: catalogs as Record<string, OpenRouterEndpointCatalog>,
        limits: limits as ReturnType<typeof loadGatewayLimits>,
        privacyZdrOnly,
      });
      return {
        ok: validation.ok,
        checks: validation.checks,
        expiresAt: validation.expiresAt,
      };
    },
  };
}

/**
 * Reusable metadata-only OpenRouter fake used by F81/F82 integration and E2E
 * tests. It serves only GET /models/{model}/endpoints; it never implements chat
 * or embeddings. Deployment selects it through OPENROUTER_BASE_URL, so the
 * production preflight code path is exercised unchanged.
 */
export interface MetadataFakeEndpoint {
  readonly providerName: string;
  readonly contextLength: number;
  readonly promptUsdPerMillion: string;
  readonly completionUsdPerMillion: string;
  readonly supportedParameters: readonly string[];
  readonly inputModalities: readonly string[];
  readonly outputModalities?: readonly string[];
}

export interface MetadataFakeModel {
  readonly endpoints: readonly MetadataFakeEndpoint[];
}

export interface MetadataFakeOptions {
  readonly models?: Readonly<Record<string, MetadataFakeModel>>;
  readonly pricingSnapshotPath?: string;
}

export interface MetadataFake {
  readonly baseUrl: string;
  readonly requests: ReadonlyArray<{
    readonly method: string;
    readonly path: string;
    readonly at: string;
  }>;
  setFailure(status: number | null): void;
  setModelStatus(model: string, status: number | null): void;
  setModel(model: string, value: MetadataFakeModel): void;
  reset(): void;
  close(): Promise<void>;
}

function snapshotCatalog(pricingPath: string): Record<string, MetadataFakeModel> {
  const snapshot = JSON.parse(readFileSync(pricingPath, 'utf8')) as {
    models: Record<
      string,
      {
        inputUsdPerMillion: string;
        outputUsdPerMillion: string;
        contextTokens: number;
        capabilities: string[];
      }
    >;
  };
  const models: Record<string, MetadataFakeModel> = {};
  for (const [model, entry] of Object.entries(snapshot.models)) {
    const embedding = entry.capabilities.includes('embedding');
    models[model] = {
      endpoints: [
        {
          providerName: 'Azure',
          contextLength: entry.contextTokens,
          promptUsdPerMillion: entry.inputUsdPerMillion,
          completionUsdPerMillion: entry.outputUsdPerMillion,
          supportedParameters: embedding
            ? ['dimensions', 'encoding_format']
            : ['response_format', 'stream', 'tools', 'vision'],
          inputModalities: embedding ? ['text'] : ['text', 'image'],
          ...(embedding ? { outputModalities: ['embeddings'] } : {}),
        },
      ],
    };
  }
  return models;
}

function usdPerToken(usdPerMillion: string): string {
  return (Number(usdPerMillion) / 1_000_000).toFixed(12);
}

function json(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(body)),
  });
  response.end(body);
}

export async function startMetadataFake(
  options: MetadataFakeOptions = {},
): Promise<MetadataFake> {
  const pricingPath =
    options.pricingSnapshotPath ?? path.resolve('config/pricing.snapshot.json');
  const models: Record<string, MetadataFakeModel> =
    options.models === undefined
      ? snapshotCatalog(pricingPath)
      : Object.fromEntries(
          Object.entries(options.models).map(([model, value]) => [model, value]),
        );
  const initialModels = JSON.parse(JSON.stringify(models)) as Record<string, MetadataFakeModel>;
  let failureStatus: number | null = null;
  const modelStatuses = new Map<string, number>();
  const requests: Array<{ method: string; path: string; at: string }> = [];

  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    requests.push({
      method: request.method ?? 'GET',
      path: request.url ?? '',
      at: new Date().toISOString(),
    });
    if (failureStatus !== null) {
      json(response, failureStatus, { error: { message: 'metadata fake failure' } });
      return;
    }
    const match = /\/models\/(.+)\/endpoints$/.exec(request.url ?? '');
    if (request.method !== 'GET' || match === null) {
      json(response, 404, { error: { message: 'not found' } });
      return;
    }
    const model = decodeURIComponent(match[1] ?? '');
    const status = modelStatuses.get(model);
    if (status !== undefined) {
      json(response, status, { error: { message: `metadata unavailable for ${model}` } });
      return;
    }
    const entry = models[model];
    if (!entry) {
      json(response, 404, { error: { message: `unknown model ${model}` } });
      return;
    }
    json(response, 200, {
      data: {
        id: model,
        endpoints: entry.endpoints.map((endpoint) => ({
          name: `${endpoint.providerName}-${model}`,
          provider_name: endpoint.providerName,
          context_length: endpoint.contextLength,
          pricing: {
            prompt: usdPerToken(endpoint.promptUsdPerMillion),
            completion: usdPerToken(endpoint.completionUsdPerMillion),
          },
          supported_parameters: [...endpoint.supportedParameters],
          architecture: {
            input_modalities: [...endpoint.inputModalities],
            ...(endpoint.outputModalities === undefined
              ? {}
              : { output_modalities: [...endpoint.outputModalities] }),
          },
        })),
      },
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${address.port}/api/v1`,
    requests,
    setFailure(status) {
      failureStatus = status;
    },
    setModelStatus(model, status) {
      if (status === null) {
        modelStatuses.delete(model);
      } else {
        modelStatuses.set(model, status);
      }
    },
    setModel(model, value) {
      models[model] = value;
    },
    reset() {
      failureStatus = null;
      modelStatuses.clear();
      requests.length = 0;
      for (const key of Object.keys(models)) {
        delete models[key];
      }
      Object.assign(
        models,
        JSON.parse(JSON.stringify(initialModels)) as Record<string, MetadataFakeModel>,
      );
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
