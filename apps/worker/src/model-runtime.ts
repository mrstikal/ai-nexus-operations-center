import path from 'node:path';
import {
  loadModelConfig,
  parseModelConfig,
  type ModelConfig,
} from '@nexus/ai/router';
import { loadPricingSnapshot, OpenRouterClient } from '@nexus/ai/openrouter';
import { SharedModelGateway, type GatewayProvider } from '@nexus/ai/gateway';
import type { GatewayLimits, ModelCallLedger, RunModelCaps } from '@nexus/ai/budgets';
import type { ReplayAdapter } from '@nexus/ai/replay';
import type { ModelGateway, GatewayInvocationOptions, GatewayRequest, GatewayResult } from '@nexus/contracts';
import { loadFeatures, type Features } from '@nexus/application/admin/runtime-capabilities';
import {
  createModelConfigValidationStore,
  createRuntimeCapabilitiesStore,
  type ModelConfigValidationRecord,
} from '@nexus/db/repositories/model-config-validations';
import type { NexusDb } from '@nexus/db/connection';

export type WorkerModelPurpose = 'consequential' | 'chat' | 'briefing';

export interface WorkerModelSelection {
  readonly config: ModelConfig;
  readonly provider: OpenRouterClient | null;
  readonly live: boolean;
  readonly revision: string;
  readonly validation: ModelConfigValidationRecord | null;
}

export interface WorkerModelOptions {
  readonly fallbackConfigPath?: string;
  readonly featuresPath?: string;
  readonly pricingPath?: string;
  readonly purpose: WorkerModelPurpose;
  readonly now?: () => Date;
}

function featureEnabled(features: Features, purpose: WorkerModelPurpose): boolean {
  if (purpose === 'consequential') {
    return features.consequentialLive && features.liveChat;
  }
  return features.liveChat;
}

function openRouterProvider(config: ModelConfig, pricingPath: string): OpenRouterClient | null {
  const apiKey = process.env['OPENROUTER_API_KEY'];
  if (typeof apiKey !== 'string' || apiKey.trim() === '') {
    return null;
  }
  try {
    const pricing = loadPricingSnapshot(pricingPath);
    const models = Object.values(pricing.models);
    const maxInput = models
      .map((model) => Number(model.inputUsdPerMillion))
      .reduce((left, right) => (right > left ? right : left), 0);
    const maxOutput = models
      .map((model) => Number(model.outputUsdPerMillion))
      .reduce((left, right) => (right > left ? right : left), 0);
    return new OpenRouterClient({
      ...(process.env['OPENROUTER_BASE_URL'] === undefined
        ? {}
        : { baseUrl: process.env['OPENROUTER_BASE_URL'] }),
      apiKey,
      timeoutMs: 60_000,
      providerConstraint: pricing.providerConstraint,
      maxPromptPriceUsdPerMillion: maxInput.toString(),
      maxCompletionPriceUsdPerMillion: maxOutput.toString(),
    });
  } catch {
    return null;
  }
}

/**
 * Resolve the model configuration used by a worker gateway. An active,
 * unexpired, privacy-attested and key-backed database revision wins only when
 * the corresponding live feature is enabled; otherwise the checked-in replay
 * configuration remains the explicit fallback. The API process never calls
 * this helper and never reads the provider key.
 */
export async function selectWorkerModelConfig(
  db: NexusDb,
  options: WorkerModelOptions,
): Promise<WorkerModelSelection> {
  const fallbackConfigPath =
    options.fallbackConfigPath ?? path.resolve('config/models.default.json');
  const featuresPath = options.featuresPath ?? path.resolve('config/features.json');
  const pricingPath = options.pricingPath ?? path.resolve('config/pricing.snapshot.json');
  const fallback = loadModelConfig(fallbackConfigPath);
  const features: Features | null = (() => {
    try {
      return loadFeatures(featuresPath);
    } catch {
      return null;
    }
  })();
  const now = (options.now ?? (() => new Date()))();
  try {
    const capabilities = createRuntimeCapabilitiesStore(db);
    const sandbox = await capabilities.activeSandbox();
    if (sandbox !== null && features !== null) {
      const validation = await createModelConfigValidationStore(db).activeForSandbox(
        sandbox.id,
      );
      if (
        validation !== null &&
        validation.mode === 'live' &&
        validation.status === 'active' &&
        validation.keyConfigured &&
        validation.privacyZdrOnly &&
        (validation.expiresAt === null ||
          new Date(validation.expiresAt).getTime() > now.getTime()) &&
        featureEnabled(features, options.purpose) &&
        typeof process.env['OPENROUTER_API_KEY'] === 'string' &&
        process.env['OPENROUTER_API_KEY'] !== ''
      ) {
        const config = parseModelConfig(validation.configContent);
        return {
          config,
          provider: openRouterProvider(config, pricingPath),
          live: true,
          revision: validation.configRevision,
          validation,
        };
      }
      return {
        config: fallback,
        provider:
          fallback.mode === 'live'
            ? openRouterProvider(fallback, pricingPath)
            : null,
        live: false,
        revision: fallback.revision,
        validation,
      };
    }
  } catch {
    // A database/readiness failure must not prevent replay from starting.
  }
  return {
    config: fallback,
    provider:
      fallback.mode === 'live' ? openRouterProvider(fallback, pricingPath) : null,
    live: false,
    revision: fallback.revision,
    validation: null,
  };
}

export interface RefreshingGatewayOptions extends WorkerModelOptions {
  readonly limits: GatewayLimits;
  readonly ledger: ModelCallLedger;
  readonly replay: ReplayAdapter;
  readonly caps: RunModelCaps;
  readonly refreshMs?: number;
  readonly initialSelection?: WorkerModelSelection;
}

/**
 * Gateway wrapper that re-resolves the active model revision after a short
 * cache interval. A revision activated by the admin is therefore used by an
 * already running worker without a restart, and a database outage at startup
 * does not pin the process to replay forever.
 */
export class RefreshingWorkerGateway implements ModelGateway {
  #selection: WorkerModelSelection | null = null;
  #gateway: SharedModelGateway | null = null;
  #loadedAt = 0;
  #refreshing: Promise<SharedModelGateway> | null = null;

  constructor(
    private readonly db: NexusDb,
    private readonly options: RefreshingGatewayOptions,
  ) {
    if (options.initialSelection !== undefined) {
      this.#selection = options.initialSelection;
      this.#gateway = this.#build(options.initialSelection);
      this.#loadedAt = Date.now();
    }
  }

  #build(selection: WorkerModelSelection): SharedModelGateway {
    return new SharedModelGateway({
      config: selection.config,
      limits: this.options.limits,
      ledger: this.options.ledger,
      replay: this.options.replay,
      provider: selection.provider as GatewayProvider | null,
      caps: this.options.caps,
    });
  }

  async #current(): Promise<SharedModelGateway> {
    if (
      this.#gateway !== null &&
      Date.now() - this.#loadedAt < (this.options.refreshMs ?? 5_000)
    ) {
      return this.#gateway;
    }
    if (this.#refreshing !== null) {
      return this.#refreshing;
    }
    this.#refreshing = this.#refresh();
    try {
      return await this.#refreshing;
    } finally {
      this.#refreshing = null;
    }
  }

  async #refresh(): Promise<SharedModelGateway> {
    let selection: WorkerModelSelection;
    try {
      selection = await selectWorkerModelConfig(this.db, this.options);
    } catch {
      if (this.#gateway !== null) {
        this.#loadedAt = Date.now();
        return this.#gateway;
      }
      throw new Error('The worker model runtime is unavailable');
    }
    const changed =
      this.#selection === null ||
      this.#selection.revision !== selection.revision ||
      this.#selection.live !== selection.live;
    if (changed || this.#gateway === null) {
      this.#selection = selection;
      this.#gateway = this.#build(selection);
    }
    this.#loadedAt = Date.now();
    return this.#gateway;
  }

  async invoke(
    request: GatewayRequest,
    options?: GatewayInvocationOptions,
  ): Promise<GatewayResult> {
    return (await this.#current()).invoke(request, options);
  }

  async *stream(
    request: GatewayRequest,
    options: GatewayInvocationOptions = {},
  ): AsyncIterable<
    | { kind: 'text_delta'; text: string }
    | { kind: 'status'; status: string }
    | { kind: 'final'; result: GatewayResult }
  > {
    const gateway = await this.#current();
    yield* gateway.stream(request, options);
  }

  currentRevision(): string | null {
    return this.#selection?.revision ?? null;
  }

  isLive(): boolean {
    return this.#selection?.live ?? false;
  }
}
