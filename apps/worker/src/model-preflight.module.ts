import path from 'node:path';
import {
  Injectable,
  Module,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { loadGatewayLimits } from '@nexus/ai/router';
import {
  fetchEndpointCatalog,
  loadPricingSnapshot,
  validateLiveModelConfig,
  type OpenRouterEndpointCatalog,
} from '@nexus/ai/openrouter';
import { parseModelConfig } from '@nexus/ai/router';
import {
  createModelConfigValidationStore,
  createRuntimeCapabilitiesStore,
} from '@nexus/db/repositories/model-config-validations';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';

class ModelPreflightProcessor {
  constructor(
    private readonly db: ReturnType<typeof createNexusDb>,
  ) {}

  async processOnce(): Promise<boolean> {
    const capabilities = createRuntimeCapabilitiesStore(this.db);
    const sandbox = await capabilities.activeSandbox();
    if (sandbox === null) {
      return false;
    }
    const store = createModelConfigValidationStore(this.db);
    const candidates = await store.listCandidates(sandbox.id, 5);
    const candidate = candidates[0];
    if (candidate === undefined) {
      return false;
    }
    const claimed =
      candidate.status === 'validating'
        ? candidate
        : await store.markValidating({
            id: candidate.id,
            sandboxId: candidate.sandboxId,
            expectedVersion: candidate.version,
          });
    if (!claimed) {
      return false;
    }
    const keyConfigured =
      typeof process.env['OPENROUTER_API_KEY'] === 'string' &&
      process.env['OPENROUTER_API_KEY'] !== '';
    if (claimed.mode === 'replay') {
      await store.completeValidation({
        id: claimed.id,
        sandboxId: claimed.sandboxId,
        expectedVersion: claimed.version,
        status: 'ready',
        keyConfigured: true,
        routeChecks: [
          {
            role: 'classify',
            model: 'replay-v1',
            provider: 'replay',
            status: 'ok',
            code: null,
            message: null,
          },
        ],
        expiresAt: null,
      });
      return true;
    }
    if (!keyConfigured) {
      await store.completeValidation({
        id: claimed.id,
        sandboxId: claimed.sandboxId,
        expectedVersion: claimed.version,
        status: 'rejected',
        keyConfigured: false,
        routeChecks: [
          {
            role: 'classify',
            model: '',
            provider: 'openrouter',
            status: 'error',
            code: 'KEY_REQUIRED',
            message: 'OPENROUTER_API_KEY is not configured on the worker',
          },
        ],
        expiresAt: null,
      });
      return true;
    }
    try {
      const config = parseModelConfig(claimed.configContent);
      const pricingPath =
        process.env['NEXUS_PRICING_SNAPSHOT'] ??
        path.resolve('config/pricing.snapshot.json');
      const snapshot = loadPricingSnapshot(pricingPath);
      const limits = loadGatewayLimits(
        process.env['NEXUS_GATEWAY_LIMITS'] ??
          path.resolve('config/limits.json'),
      );
      const catalogs: Record<string, OpenRouterEndpointCatalog> = {};
      for (const model of [
        ...new Set(
          [
            ...Object.values(config.roles).map((route) => route.model),
            ...(config.fallback === null ? [] : [config.fallback.model]),
          ].filter(
            (value, index, values) => values.indexOf(value) === index,
          ),
        ),
      ]) {
        catalogs[model] = await fetchEndpointCatalog({
          model,
          ...(process.env['OPENROUTER_BASE_URL'] === undefined
            ? {}
            : { baseUrl: process.env['OPENROUTER_BASE_URL'] }),
        });
      }
      const validation = validateLiveModelConfig({
        config,
        snapshot,
        catalogs,
        limits,
        // Route validation is independent of the later admin attestation;
        // activation still requires privacy_zdr_only = true.
        privacyZdrOnly: true,
      });
      await store.completeValidation({
        id: claimed.id,
        sandboxId: claimed.sandboxId,
        expectedVersion: claimed.version,
        status: validation.ok ? 'ready' : 'rejected',
        keyConfigured: true,
        routeChecks: validation.checks,
        expiresAt: validation.expiresAt,
      });
    } catch (error) {
      await store.completeValidation({
        id: claimed.id,
        sandboxId: claimed.sandboxId,
        expectedVersion: claimed.version,
        status: 'rejected',
        keyConfigured: true,
        routeChecks: [
          {
            role: 'classify',
            model: '',
            provider: 'openrouter',
            status: 'error',
            code: error instanceof Error ? error.name : 'VALIDATION_ERROR',
            message: (error instanceof Error ? error.message : String(error)).slice(
              0,
              500,
            ),
          },
        ],
        expiresAt: null,
      });
    }
    return true;
  }
}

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
    const processor = new ModelPreflightProcessor(createNexusDb(pool));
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
