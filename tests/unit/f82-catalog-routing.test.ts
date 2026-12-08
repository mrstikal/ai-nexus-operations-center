import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import {
  buildModelRevision,
  catalogProviderConstraints,
} from '@nexus/application/admin/model-config';
import {
  effectiveCatalog,
  importCatalogSnapshot,
  normalizeCatalogSnapshot,
  SUPPORTED_EMBEDDING_DIMENSIONS,
  type ModelCatalogSnapshotRecord,
  type ModelCatalogStore,
} from '@nexus/application/admin/model-catalog';
import { parseGatewayLimits, parseModelConfig } from '@nexus/ai/router';
import {
  validateLiveModelConfig,
  type OpenRouterEndpointCatalog,
} from '@nexus/ai/openrouter';

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const snapshot = JSON.parse(
  readFileSync(path.join(root, 'config/pricing.snapshot.json'), 'utf8'),
) as Record<string, unknown>;
const limits = parseGatewayLimits(
  JSON.parse(readFileSync(path.join(root, 'config/limits.json'), 'utf8')),
);

function catalog(input: {
  readonly model: string;
  readonly provider?: string;
  readonly context?: number;
  readonly prompt?: string;
  readonly completion?: string;
  readonly parameters?: readonly string[];
  readonly modalities?: readonly string[];
  readonly outputModalities?: readonly string[];
}): OpenRouterEndpointCatalog {
  return {
    id: input.model,
    endpoints: [
      {
        name: `${input.provider ?? 'Azure'}-${input.model}`,
        provider_name: input.provider ?? 'Azure',
        context_length: input.context ?? 200000,
        pricing: {
          prompt: input.prompt ?? '0.0000001',
          completion: input.completion ?? '0.0000005',
        },
        supported_parameters: [...(input.parameters ?? [])],
        architecture: {
          input_modalities: [...(input.modalities ?? ['text', 'image'])],
          output_modalities: [...(input.outputModalities ?? ['text'])],
        },
      },
    ],
  } as unknown as OpenRouterEndpointCatalog;
}

function catalogsFor(config: ReturnType<typeof buildModelRevision>): Record<string, unknown> {
  const parsed = parseModelConfig(config);
  const models = new Set([
    ...Object.values(parsed.roles).map((route) => route.model),
    ...(parsed.fallback ? [parsed.fallback.model] : []),
  ]);
  const catalogs: Record<string, unknown> = {};
  for (const model of models) {
    catalogs[model] = model.includes('embedding')
      ? catalog({
          model,
          prompt: '0.00000002',
          completion: '0',
          parameters: ['dimensions', 'encoding_format'],
          modalities: ['text'],
          outputModalities: ['embeddings'],
        })
      : catalog({
          model,
          prompt: '0.0000001',
          completion: '0.0000005',
          parameters: ['response_format', 'stream', 'tools', 'vision'],
        });
  }
  return catalogs;
}

function revision(
  overrides: Partial<Parameters<typeof buildModelRevision>[0]> = {},
): Record<string, unknown> {
  return buildModelRevision(
    {
      configRevision: 'f82-unit',
      mode: 'live',
      chatModel: 'anthropic/claude-haiku-5.5',
      verifyModel: 'anthropic/claude-sonnet-5.5',
      embedModel: 'openai/text-embedding-3-small',
      fallbackModel: null,
      ...overrides,
    },
    snapshot,
  );
}

function configWithFallback(): ReturnType<typeof parseModelConfig> {
  const content = revision();
  return parseModelConfig({
    ...content,
    fallback: {
      provider: 'openrouter',
      upstreamProvider: 'azure',
      model: 'anthropic/claude-sonnet-5.5',
      capabilities: ['structured_json', 'vision', 'embedding', 'streaming'],
      pricing: {
        inputMicrousdPerToken: '2',
        outputMicrousdPerToken: '10',
      },
    },
  });
}

describe('F82 catalog normalization', () => {
  it('accepts a bounded reviewed snapshot and pins a stable content hash', () => {
    const first = normalizeCatalogSnapshot(snapshot);
    const second = normalizeCatalogSnapshot(snapshot);
    expect(first.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(first.contentHash).toBe(second.contentHash);
    expect(first.snapshot.providerConstraints).toEqual(['azure']);
    expect(first.snapshot.currency).toBe('USD');
    expect(catalogProviderConstraints(first.snapshot)).toEqual(['azure']);
  });

  it('rejects expired, unbounded and dimension-mismatched snapshots', () => {
    expect(() =>
      normalizeCatalogSnapshot({ ...snapshot, expiresAt: '2020-01-01' }),
    ).toThrow(/already expired/);
    const manyModels = {
      ...(snapshot['models'] as Record<string, unknown>),
    };
    for (let index = 0; index < 25; index += 1) {
      manyModels[`example/model-${index}`] = {
        inputUsdPerMillion: '1',
        outputUsdPerMillion: '1',
        contextTokens: 1000,
        capabilities: ['structured_json'],
        embeddingDimensions: null,
      };
    }
    expect(() => normalizeCatalogSnapshot({ ...snapshot, models: manyModels })).toThrow(
      /between 1 and 20/,
    );
    const wrongDimensions = JSON.parse(JSON.stringify(snapshot)) as {
      models: Record<string, { embeddingDimensions: number | null }>;
    };
    wrongDimensions.models['openai/text-embedding-3-small']!.embeddingDimensions = 1024;
    expect(() => normalizeCatalogSnapshot(wrongDimensions)).toThrow(
      new RegExp(`exactly ${SUPPORTED_EMBEDDING_DIMENSIONS} dimensions`),
    );
  });
});

describe('F82 per-role route selection', () => {
  it('selects an exact model and reviewed provider for every role', () => {
    const content = revision({
      roleRoutes: {
        classify: { model: 'anthropic/claude-haiku-5.5', upstreamProvider: 'Azure' },
        extract: { model: 'anthropic/claude-sonnet-5.5', upstreamProvider: 'Azure' },
        analyse: { model: 'anthropic/claude-haiku-5.5' },
        write: { model: 'anthropic/claude-sonnet-5.5', upstreamProvider: 'azure' },
        vision: { model: 'anthropic/claude-haiku-5.5' },
        verify: { model: 'anthropic/claude-sonnet-5.5', upstreamProvider: 'Azure' },
        embed: { model: 'openai/text-embedding-3-small' },
      },
    }) as {
      roles: Record<string, { model: string; upstreamProvider: string }>;
    };
    expect(content.roles['extract']?.model).toBe('anthropic/claude-sonnet-5.5');
    expect(content.roles['write']?.model).toBe('anthropic/claude-sonnet-5.5');
    expect(content.roles['embed']?.upstreamProvider).toBe('azure');
    expect(() =>
      revision({
        roleRoutes: {
          classify: { model: 'anthropic/claude-haiku-5.5', upstreamProvider: 'browser-url' },
        },
      }),
    ).toThrow(/not in the reviewed catalog constraints/);
    expect(() =>
      revision({
        roleRoutes: { classify: { model: 'unknown/model' } },
      }),
    ).toThrow(/not present in the preflighted pricing snapshot/);
  });

  it('validates every primary and explicit fallback route against endpoint metadata', () => {
    const config = configWithFallback();
    const catalogs = catalogsFor(config);
    const valid = validateLiveModelConfig({
      config,
      snapshot: snapshot as never,
      catalogs,
      limits,
      privacyZdrOnly: true,
    });
    expect(valid.ok).toBe(true);
    expect(valid.checks.filter((check) => check.kind === 'fallback')).toHaveLength(1);
    expect(valid.checks.every((check) => check.status === 'ok')).toBe(true);
  });

  it('rejects provider mismatch, missing price, context bound, embedding and fallback defects', () => {
    const config = configWithFallback();
    const catalogs = catalogsFor(config);

    const providerMismatch = {
      ...catalogs,
      'anthropic/claude-haiku-5.5': catalog({
        model: 'anthropic/claude-haiku-5.5',
        provider: 'OtherCloud',
      }),
    };
    const mismatch = validateLiveModelConfig({
      config,
      snapshot: snapshot as never,
      catalogs: providerMismatch,
      limits,
      privacyZdrOnly: true,
    });
    expect(mismatch.ok).toBe(false);
    expect(
      mismatch.checks.some((check) => check.code === 'PROVIDER_MISMATCH'),
    ).toBe(true);

    const unpriced = {
      ...catalogs,
      'anthropic/claude-sonnet-5.5': catalog({
        model: 'anthropic/claude-sonnet-5.5',
        prompt: 'not-a-price',
        parameters: ['response_format', 'stream', 'tools', 'vision'],
      }),
    };
    const unpricedResult = validateLiveModelConfig({
      config,
      snapshot: snapshot as never,
      catalogs: unpriced,
      limits,
      privacyZdrOnly: true,
    });
    expect(unpricedResult.checks.map((check) => check.code)).toContain('PRICE_MISSING');

    const smallContext = {
      ...catalogs,
      'anthropic/claude-haiku-5.5': catalog({
        model: 'anthropic/claude-haiku-5.5',
        context: 16000,
        parameters: ['response_format', 'stream', 'tools', 'vision'],
      }),
    };
    const contextResult = validateLiveModelConfig({
      config,
      snapshot: snapshot as never,
      catalogs: smallContext,
      limits,
      privacyZdrOnly: true,
    });
    expect(
      contextResult.checks.some((check) => check.code === 'CONTEXT_TOO_SMALL'),
    ).toBe(true);

    const wrongEmbedding = JSON.parse(JSON.stringify(snapshot)) as {
      models: Record<string, { embeddingDimensions: number | null }>;
    };
    wrongEmbedding.models['openai/text-embedding-3-small']!.embeddingDimensions = 1024;
    const fullConfig = parseModelConfig(revision());
    const embeddingResult = validateLiveModelConfig({
      config: fullConfig,
      snapshot: wrongEmbedding as never,
      catalogs: catalogsFor(fullConfig),
      limits,
      privacyZdrOnly: true,
    });
    expect(
      embeddingResult.checks.some(
        (check) => check.role === 'embed' && check.code === 'EMBEDDING_DIMENSION',
      ),
    ).toBe(true);
    const validEmbedding = validateLiveModelConfig({
      config: fullConfig,
      snapshot: snapshot as never,
      catalogs: catalogsFor(fullConfig),
      limits,
      privacyZdrOnly: true,
    });
    expect(
      validEmbedding.checks.find((check) => check.role === 'embed')?.embeddingDimensions,
    ).toBe(SUPPORTED_EMBEDDING_DIMENSIONS);

    const incompatibleFallback = {
      ...catalogs,
      'anthropic/claude-sonnet-5.5': catalog({
        model: 'anthropic/claude-sonnet-5.5',
        parameters: ['response_format'],
        modalities: ['text'],
      }),
    };
    const fallbackResult = validateLiveModelConfig({
      config,
      snapshot: snapshot as never,
      catalogs: incompatibleFallback,
      limits,
      privacyZdrOnly: true,
    });
    expect(
      fallbackResult.checks.some(
        (check) => check.kind === 'fallback' && check.code === 'CAPABILITY_MISSING',
      ),
    ).toBe(true);

    const incomplete = { ...catalogs };
    delete incomplete['anthropic/claude-sonnet-5.5'];
    const incompleteResult = validateLiveModelConfig({
      config,
      snapshot: snapshot as never,
      catalogs: incomplete,
      limits,
      privacyZdrOnly: true,
    });
    expect(incompleteResult.ok).toBe(false);
  });
});

function memoryCatalogStore(): ModelCatalogStore {
  const records: ModelCatalogSnapshotRecord[] = [];
  return {
    async latestForSandbox(sandboxId) {
      return (
        records
          .filter((record) => record.sandboxId === sandboxId)
          .sort((left, right) => right.importedAt.localeCompare(left.importedAt))[0] ?? null
      );
    },
    async findByHash(sandboxId, contentHash) {
      return (
        records.find(
          (record) =>
            record.sandboxId === sandboxId && record.contentHash === contentHash,
        ) ?? null
      );
    },
    async findByRevision(sandboxId, revision) {
      return (
        records.find(
          (record) => record.sandboxId === sandboxId && record.revision === revision,
        ) ?? null
      );
    },
    async save(input) {
      const record: ModelCatalogSnapshotRecord = {
        id: `catalog-${records.length + 1}`,
        sandboxId: input.sandboxId,
        revision: input.revision,
        contentHash: input.contentHash,
        checkedAt: input.checkedAt,
        expiresAt: input.expiresAt,
        providerConstraints: input.providerConstraints,
        payload: input.payload,
        source: 'admin-import',
        importedBy: input.importedBy,
        importedAt: new Date(Date.now() + records.length).toISOString(),
      };
      records.push(record);
      return record;
    },
  };
}

const SANDBOX = '00000000-0000-4000-8000-000000000001';

describe('F82 stale catalog renewal and revision identity', () => {
  it('keeps an expired catalog readable with a stale flag and accepts a renewal import', async () => {
    const store = memoryCatalogStore();
    await importCatalogSnapshot({
      store,
      sandboxId: SANDBOX,
      actorId: 'f82-admin',
      value: snapshot,
    });
    const latest = await store.latestForSandbox(SANDBOX);
    const expired = {
      ...(JSON.parse(JSON.stringify(latest!.payload)) as Record<string, unknown>),
      expiresAt: '2020-01-01',
      checkedAt: '2019-12-01',
    };
    // Simulate the stored snapshot having reached its expiry.
    const records = await store.latestForSandbox(SANDBOX);
    (records as unknown as { payload: unknown }).payload = expired;

    const effective = await effectiveCatalog({
      store,
      sandboxId: SANDBOX,
      checkedIn: snapshot,
    });
    expect(effective.view.stale).toBe(true);
    expect(effective.view.source).toBe('admin-import');
    expect(effective.snapshot.expiresAt).toBe('2020-01-01');

    const renewed = await importCatalogSnapshot({
      store,
      sandboxId: SANDBOX,
      actorId: 'f82-admin',
      value: {
        ...snapshot,
        revision: 'pricing-f82-renewed',
        checkedAt: new Date().toISOString().slice(0, 10),
        expiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString().slice(0, 10),
      },
    });
    expect(renewed.view.stale).toBe(false);
    expect(renewed.view.revision).toBe('pricing-f82-renewed');
  });

  it('renders an expired checked-in fallback as stale instead of failing', async () => {
    const expiredCheckedIn = {
      ...(JSON.parse(JSON.stringify(snapshot)) as Record<string, unknown>),
      checkedAt: '2020-01-01',
      expiresAt: '2020-06-01',
    };
    const effective = await effectiveCatalog({
      store: null,
      sandboxId: SANDBOX,
      checkedIn: expiredCheckedIn,
    });
    expect(effective.view.source).toBe('checked-in');
    expect(effective.view.stale).toBe(true);
  });

  it('hashes the raw checked-in snapshot consistently with the worker', async () => {
    const effective = await effectiveCatalog({
      store: null,
      sandboxId: SANDBOX,
      checkedIn: snapshot,
    });
    expect(effective.view.contentHash).toBe(canonicalJsonSha256(snapshot));
  });

  it('rejects a revision name reused after another revision was imported', async () => {
    const store = memoryCatalogStore();
    const fresh = (revision: string, days: number) => ({
      ...(JSON.parse(JSON.stringify(snapshot)) as Record<string, unknown>),
      revision,
      checkedAt: new Date().toISOString().slice(0, 10),
      expiresAt: new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10),
    });
    await importCatalogSnapshot({
      store,
      sandboxId: SANDBOX,
      actorId: 'f82-admin',
      value: fresh('catalog-r1', 90),
    });
    await importCatalogSnapshot({
      store,
      sandboxId: SANDBOX,
      actorId: 'f82-admin',
      value: fresh('catalog-r2', 90),
    });
    await expect(
      importCatalogSnapshot({
        store,
        sandboxId: SANDBOX,
        actorId: 'f82-admin',
        value: fresh('catalog-r1', 60),
      }),
    ).rejects.toMatchObject({ code: 'CATALOG_CONFLICT' });
  });
});
