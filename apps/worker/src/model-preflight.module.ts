import {
  Injectable,
  Module,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import {
  ModelPreflightProcessor,
  modelPreflightStore,
  type ModelPreflightAiPorts,
} from '@nexus/application/admin/model-preflight';
import {
  fetchEndpointCatalog,
  loadPricingSnapshot,
  validateLiveModelConfig,
  type OpenRouterEndpointCatalog,
} from '@nexus/ai/openrouter';
import { loadGatewayLimits, parseModelConfig, type ModelConfig } from '@nexus/ai/router';
import {
  createModelConfigValidationStore,
  createRuntimeCapabilitiesStore,
} from '@nexus/db/repositories/model-config-validations';
import { createModelCatalogStore } from '@nexus/db/repositories/model-catalog';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';

const aiPorts: ModelPreflightAiPorts = {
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
      config: config as ModelConfig,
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

@Injectable()
export class ModelPreflightRuntime implements OnModuleInit, OnModuleDestroy {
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
    const db = createNexusDb(pool);
    const catalog = createModelCatalogStore(db);
    const processor = new ModelPreflightProcessor(
      modelPreflightStore({
        capabilities: createRuntimeCapabilitiesStore(db),
        validations: createModelConfigValidationStore(db),
        latestCatalog: (sandboxId) => catalog.latestForSandbox(sandboxId),
      }),
      aiPorts,
    );
    this.#pool = pool;
    this.#running = true;
    this.#loop = this.#run(processor);
  }

  async #run(processor: ModelPreflightProcessor): Promise<void> {
    while (this.#running) {
      try {
        const processed = await processor.processOnce();
        if (!processed) {
          await Promise.race([
            new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
            this.#stopSignal,
          ]);
        }
      } catch {
        await Promise.race([
          new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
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
  providers: [ModelPreflightRuntime],
})
export class ModelPreflightModule {}
