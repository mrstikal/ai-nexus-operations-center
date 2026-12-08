import path from 'node:path';
import {
  Injectable,
  Module,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { OpenRouterEmbeddingsClient } from '@nexus/ai/openrouter';
import { parseModelConfig } from '@nexus/ai/router';
import { pricingForModel } from '@nexus/ai/openrouter';
import {
  EMBEDDING_DIMENSIONS,
  LIVE_EMBEDDING_SPACE,
  IndexGenerationManager,
} from '@nexus/application/knowledge/index-generation';
import { EmbeddingJobService } from '@nexus/application/knowledge/embedding-jobs';
import { countPublishedKnowledgeChunks } from '@nexus/db/repositories/knowledge';
import { createKnowledgeVectorStore } from '@nexus/db/repositories/knowledge-vectors';
import {
  createModelCallLedger,
  ensureIndexingBudgetAccount,
} from '@nexus/db/repositories/model-calls';
import {
  createModelConfigValidationStore,
  createRuntimeCapabilitiesStore,
} from '@nexus/db/repositories/model-config-validations';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { openRouterBaseUrlOption } from './openrouter-env.js';
import { loadFeatures } from '@nexus/application/admin/runtime-capabilities';
import { LedgeredKnowledgeEmbedder } from './knowledge-embedding.js';
import { loadEffectivePricingSnapshot } from './effective-pricing.js';

class KnowledgeIndexingProcessor {
  constructor(private readonly db: ReturnType<typeof createNexusDb>) {}

  async processOnce(): Promise<boolean> {
    const capabilities = createRuntimeCapabilitiesStore(this.db);
    const sandbox = await capabilities.activeSandbox();
    if (sandbox === null) {
      return false;
    }
    const liveEmbeddings = (() => {
      try {
        return loadFeatures(
          process.env['NEXUS_FEATURES'] ?? path.resolve('config/features.json'),
        ).liveEmbeddings;
      } catch {
        return false;
      }
    })();
    if (!liveEmbeddings) {
      return false;
    }
    const validation = await createModelConfigValidationStore(
      this.db,
    ).activeForSandbox(sandbox.id);
    const apiKey = process.env['OPENROUTER_API_KEY'];
    if (
      validation === null ||
      validation.mode !== 'live' ||
      validation.status !== 'active' ||
      !validation.keyConfigured ||
      !validation.privacyZdrOnly ||
      (validation.expiresAt !== null &&
        new Date(validation.expiresAt).getTime() <= Date.now()) ||
      typeof apiKey !== 'string' ||
      apiKey === ''
    ) {
      return false;
    }
    let route;
    try {
      route = parseModelConfig(validation.configContent).roles.embed;
    } catch {
      return false;
    }
    if (route === undefined || route.provider !== 'openrouter') {
      return false;
    }
    const pricing = await loadEffectivePricingSnapshot(
      this.db,
      sandbox.id,
      process.env['NEXUS_PRICING_SNAPSHOT'],
    );
    const pricingEntry = pricing.models[route.model];
    if (pricingEntry === undefined) {
      return false;
    }
    const publishedChunks = await countPublishedKnowledgeChunks(
      this.db,
      sandbox.id,
    );
    if (publishedChunks === 0) {
      return false;
    }
    const vectorStore = createKnowledgeVectorStore(this.db);
    const ledger = createModelCallLedger(this.db);
    const client = new OpenRouterEmbeddingsClient({
      ...openRouterBaseUrlOption(),
      apiKey,
      timeoutMs: 60_000,
      providerConstraint: route.upstreamProvider ?? pricing.providerConstraint,
      model: route.model,
      dimensions: EMBEDDING_DIMENSIONS,
      maxPromptPriceUsdPerMillion: pricingEntry.inputUsdPerMillion,
    });
    const accountId = await ensureIndexingBudgetAccount(
      this.db,
      sandbox.id,
      `knowledge-index:${sandbox.id}`,
    );
    const embedder = new LedgeredKnowledgeEmbedder({
      sandboxId: sandbox.id,
      client,
      ledger,
      model: route.model,
      configRevision: validation.configRevision,
      inputMicrousdPerToken: pricingForModel(
        pricing,
        route.model,
      ).inputMicrousdPerToken,
      space: LIVE_EMBEDDING_SPACE,
      dimensions: EMBEDDING_DIMENSIONS,
    });
    const service = new EmbeddingJobService(
      vectorStore,
      embedder,
      new IndexGenerationManager(vectorStore),
    );
    const config = {
      sandboxId: sandbox.id,
      identity: {
        space: LIVE_EMBEDDING_SPACE,
        model: route.model,
        dimensions: EMBEDDING_DIMENSIONS,
      },
      budgetAccountId: accountId,
      workflowRunId: null as string | null,
      batchSize: 32,
    };
    let result = await service.processBatch(config);
    // A conservative batch reservation can exceed the remaining indexing cap
    // although a smaller batch still fits. Fall back to one chunk instead of
    // abandoning the generation.
    if (result.kind === 'budget_exhausted' && config.batchSize > 1) {
      result = await service.processBatch({ ...config, batchSize: 1 });
    }
    return result.kind === 'embedded';
  }
}

@Injectable()
export class KnowledgeIndexingRuntime implements OnModuleInit, OnModuleDestroy {
  #running = false;
  #loop: Promise<void> | null = null;
  #stopSignal: Promise<void>;
  #stopResolve: (() => void) | null = null;
  #pool: ReturnType<typeof createNexusPool> | null = null;

  constructor() {
    this.#stopSignal = new Promise<void>((resolve) => {
      this.#stopResolve = resolve;
    });
  }

  onModuleInit(): void {
    let pool: ReturnType<typeof createNexusPool>;
    try {
      pool = createNexusPool('worker');
    } catch {
      return;
    }
    const processor = new KnowledgeIndexingProcessor(createNexusDb(pool));
    this.#pool = pool;
    this.#running = true;
    this.#loop = this.#run(processor);
  }

  async #run(processor: KnowledgeIndexingProcessor): Promise<void> {
    while (this.#running) {
      try {
        const processed = await processor.processOnce();
        if (!processed) {
          await Promise.race([
            new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
            this.#stopSignal,
          ]);
        }
      } catch {
        await Promise.race([
          new Promise<void>((resolve) => setTimeout(resolve, 10_000)),
          this.#stopSignal,
        ]);
      }
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.#running = false;
    this.#stopResolve?.();
    await this.#loop?.catch(() => undefined);
    await this.#pool?.end().catch(() => undefined);
  }
}

@Module({
  providers: [KnowledgeIndexingRuntime],
})
export class KnowledgeIndexingModule {}
