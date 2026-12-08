import path from 'node:path';
import {
  loadModelConfig,
  parseModelConfig,
  type ModelConfig,
} from '@nexus/ai/router';
import { loadPricingSnapshot, OpenRouterClient } from '@nexus/ai/openrouter';
import { SharedModelGateway, type GatewayProvider, type NativeToolDispatcher } from '@nexus/ai/gateway';
import type { GatewayLimits, ModelCallLedger, RunModelCaps } from '@nexus/ai/budgets';
import type { ReplayAdapter } from '@nexus/ai/replay';
import {
  legacyReplayExecutionContext,
  type ExecutionContext,
  type GatewayResult,
  type ModelGateway,
  type GatewayInvocationOptions,
  type GatewayRequest,
  type OperationKind,
} from '@nexus/contracts';
import { loadFeatures, type Features } from '@nexus/application/admin/runtime-capabilities';
import {
  createModelConfigValidationStore,
  createRuntimeCapabilitiesStore,
  type ModelConfigValidationRecord,
} from '@nexus/db/repositories/model-config-validations';
import { createOperationAdmissionStore } from '@nexus/db/repositories/operation-admissions';
import type { OperationAdmissionStore } from '@nexus/application/admission/service';
import type { NexusDb } from '@nexus/db/connection';
import { openRouterBaseUrlOption } from './openrouter-env.js';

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
    // The transport ceiling must follow the admitted configuration's own
    // reviewed tariffs. Using global maxima from a checked-in snapshot rejects
    // otherwise valid imported routes at execution time.
    const routes = [
      ...Object.values(config.roles),
      ...(config.fallback === null ? [] : [config.fallback]),
    ];
    const maxInput = routes
      .map((route) => Number(route.pricing.inputMicrousdPerToken))
      .reduce((left, right) => (right > left ? right : left), 0);
    const maxOutput = routes
      .map((route) => Number(route.pricing.outputMicrousdPerToken))
      .reduce((left, right) => (right > left ? right : left), 0);
    let providerConstraint = routes
      .map((route) => route.upstreamProvider)
      .find((provider): provider is string => typeof provider === 'string' && provider !== '');
    if (providerConstraint === undefined) {
      const pricing = loadPricingSnapshot(pricingPath);
      providerConstraint = pricing.providerConstraint;
    }
    return new OpenRouterClient({
      ...openRouterBaseUrlOption(),
      apiKey,
      timeoutMs: 60_000,
      providerConstraint,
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

interface PinnedSelection {
  readonly context: ExecutionContext;
  readonly config: ModelConfig;
  readonly provider: GatewayProvider | null;
  readonly configRevision: string;
  readonly configHash: string;
  readonly admissionId: string | null;
}

export interface PinnedGatewayOptions {
  readonly limits: GatewayLimits;
  readonly ledger: ModelCallLedger;
  readonly replay: ReplayAdapter;
  readonly caps: RunModelCaps;
  readonly fallbackConfigPath?: string;
  readonly pricingPath?: string;
  readonly now?: () => Date;
  /** Test/composition seam; production uses the OpenRouter adapter. */
  readonly providerFactory?: (config: ModelConfig) => GatewayProvider | null;
  /** Trusted registry-backed dispatcher for provider-requested native tools. */
  readonly toolDispatcher?: NativeToolDispatcher | null;
}

function operationKindForOwnerKind(ownerKind: string): OperationKind {
  switch (ownerKind) {
    case 'assistant':
      return 'assistant';
    case 'briefing':
      return 'briefing';
    case 'document':
      return 'document';
    case 'indexing':
      return 'indexing';
    default:
      return 'supply';
  }
}

/**
 * F83 pinned worker dispatch. Every model call resolves the durable admitted
 * execution context of its workflow run or standalone budget-owner account and
 * builds the gateway from that immutable configuration. The currently active
 * revision is never consulted; a missing key, expired admission or revoked
 * configuration blocks the call with a typed reason instead of selecting
 * replay. Only explicitly replayed or legacy operations use the replay adapter.
 */
export class PinnedWorkerGateway implements ModelGateway {
  readonly #gateways = new Map<string, SharedModelGateway>();
  readonly #fallbackConfig: ModelConfig;
  readonly #pricingPath: string;
  readonly #now: () => Date;
  readonly #admissions: OperationAdmissionStore;
  readonly #providerFactory: (config: ModelConfig) => GatewayProvider | null;
  #lastRevision: string | null = null;

  constructor(
    db: NexusDb,
    private readonly options: PinnedGatewayOptions,
  ) {
    this.#fallbackConfig = loadModelConfig(
      options.fallbackConfigPath ?? path.resolve('config/models.default.json'),
    );
    this.#pricingPath =
      options.pricingPath ?? path.resolve('config/pricing.snapshot.json');
    this.#now = options.now ?? (() => new Date());
    this.#admissions = createOperationAdmissionStore(db, {
      replayConfigPath:
        options.fallbackConfigPath ?? path.resolve('config/models.default.json'),
      pricingPath: this.#pricingPath,
    });
    this.#providerFactory =
      options.providerFactory ??
      ((config) => openRouterProvider(config, this.#pricingPath));
  }

  async #resolve(
    request: GatewayRequest,
    options: GatewayInvocationOptions = {},
  ): Promise<
    | { readonly ok: true; readonly selection: PinnedSelection }
    | { readonly ok: false; readonly result: GatewayResult }
  > {
    if (!request.budgetAccountId) {
      return {
        ok: false,
        result: {
          ok: false,
          code: 'BUDGET',
          message: 'A budget account is required before a model call',
          provider: null,
          model: null,
          attemptIds: [],
          retryable: false,
          cost: null,
          promptVersion: null,
          configRevision: null,
          diagnostics: ['admission:budget_account_missing'],
        },
      };
    }
    const account = await this.options.ledger.getAccount(request.budgetAccountId);
    if (!account) {
      return {
        ok: false,
        result: {
          ok: false,
          code: 'BUDGET',
          message: 'Budget account does not exist',
          provider: null,
          model: null,
          attemptIds: [],
          retryable: false,
          cost: null,
          promptVersion: null,
          configRevision: null,
          diagnostics: ['admission:budget_account_missing'],
        },
      };
    }
    let context: ExecutionContext;
    if (request.workflowRunId !== null) {
      const state = await this.#admissions.runExecutionState(
        account.sandboxId,
        request.workflowRunId,
      );
      if (!state.exists) {
        return this.#block(
          request,
          'UNAVAILABLE',
          'The workflow run does not exist in this sandbox',
          'admission_run_missing',
        );
      }
      if (state.invalid) {
        return this.#block(
          request,
          'UNAVAILABLE',
          'The workflow run execution context is invalid',
          'admission_context_invalid',
        );
      }
      if (state.context === null) {
        // A run created before F83 (or by a fixture) is explicit legacy
        // replay with visible provenance, never an inferred live execution.
        context = legacyReplayExecutionContext({
          sandboxId: account.sandboxId,
          operationKind: operationKindForOwnerKind(account.ownerKind),
          inputHash: '0'.repeat(64),
          now: this.#now().toISOString(),
        });
      } else {
        context = state.context;
      }
    } else {
      // Standalone dispatch resolves the durable owner's exact admission. A
      // reverse lookup is only a compatibility fallback for explicitly
      // identified legacy owners; it must never pick an arbitrary admission
      // when a shared owner account has more than one binding.
      let loaded:
        | { readonly context: ExecutionContext; readonly budgetAccountId: string | null }
        | null;
      if (options.admissionId !== undefined && options.admissionId !== null) {
        loaded = await this.#admissions.loadAdmissionExecutionContext(
          options.admissionId,
        );
        if (loaded === null) {
          return this.#block(
            request,
            'UNAVAILABLE',
            'The admitted execution context does not exist',
            'admission_context_missing',
          );
        }
        if (
          loaded.context.sandboxId !== account.sandboxId ||
          loaded.context.admissionId !== options.admissionId
        ) {
          return this.#block(
            request,
            'UNAVAILABLE',
            'The admitted execution context belongs to another sandbox or owner',
            'admission_context_mismatch',
          );
        }
        if (loaded.budgetAccountId !== account.id) {
          return this.#block(
            request,
            'UNAVAILABLE',
            'The admitted execution context is not bound to this budget account',
            'admission_account_mismatch',
          );
        }
        if (
          loaded.context.operationKind !==
          operationKindForOwnerKind(account.ownerKind)
        ) {
          return this.#block(
            request,
            'UNAVAILABLE',
            'The admitted execution context does not match the operation owner',
            'admission_owner_mismatch',
          );
        }
      } else {
        const found = await this.#admissions.findAdmissionForBudgetAccount(
          account.sandboxId,
          account.id,
        );
        if (found.ambiguous) {
          return this.#block(
            request,
            'UNAVAILABLE',
            'More than one admission is bound to the operation budget account',
            'admission_ambiguous',
          );
        }
        loaded = found.admission
          ? await this.#admissions.loadAdmissionExecutionContext(
              found.admission.admissionId,
            )
          : null;
      }
      if (loaded === null) {
        // Explicit legacy replay for work that predates admission. It never
        // selects live and carries visible provenance on the ledger call.
        context = legacyReplayExecutionContext({
          sandboxId: account.sandboxId,
          operationKind: operationKindForOwnerKind(account.ownerKind),
          inputHash: '0'.repeat(64),
          now: this.#now().toISOString(),
        });
      } else {
        context = loaded.context;
      }
    }
    this.#lastRevision = context.configRevision;
    if (
      context.mode === 'live' &&
      new Date(context.expiresAt).getTime() <= this.#now().getTime()
    ) {
      return this.#block(request, 'UNAVAILABLE', 'The admitted execution context expired', 'admission_expired');
    }
    if (
      context.mode === 'live' &&
      BigInt(account.capMicrousd) > BigInt(context.maxMicrousd)
    ) {
      return this.#block(
        request,
        'UNAVAILABLE',
        'The operation budget account exceeds the admitted maximum',
        'admission_cap_mismatch',
      );
    }
    if (context.mode === 'live') {
      const revoked = await this.#revoked(context, account.sandboxId);
      if (revoked !== null) {
        return this.#block(request, 'UNAVAILABLE', revoked.message, revoked.code);
      }
      if (
        typeof process.env['OPENROUTER_API_KEY'] !== 'string' ||
        process.env['OPENROUTER_API_KEY'] === ''
      ) {
        return this.#block(
          request,
          'UNAVAILABLE',
          'The live provider key is not configured; the admitted operation cannot fall back to replay',
          'admission_key_missing',
        );
      }
    }
    let config: ModelConfig;
    try {
      config =
        Object.keys(context.configContent).length === 0
          ? this.#fallbackConfig
          : parseModelConfig(context.configContent);
    } catch {
      return this.#block(
        request,
        'UNAVAILABLE',
        'The admitted model configuration is invalid',
        'admission_config_invalid',
      );
    }
    return {
      ok: true,
      selection: {
        context,
        config,
        provider: context.mode === 'live' ? this.#providerFactory(config) : null,
        configRevision: context.configRevision,
        configHash: context.configHash,
        admissionId:
          context.provenance.startsWith('legacy') ? null : context.admissionId,
      },
    };
  }

  async #revoked(
    context: ExecutionContext,
    sandboxId: string,
  ): Promise<{ code: string; message: string } | null> {
    if (context.configRevisionId === null) {
      return null;
    }
    const row = await this.#admissions.liveConfigState(
      sandboxId,
      context.configRevisionId,
    );
    if (!row) {
      return {
        code: 'admission_config_missing',
        message: 'The admitted model configuration no longer exists',
      };
    }
    if (row.status !== 'active') {
      return {
        code: 'admission_config_not_active',
        message: `The admitted model configuration is ${row.status}`,
      };
    }
    if (!row.privacyZdrOnly) {
      return {
        code: 'admission_privacy_revoked',
        message: 'The admitted model configuration no longer has a privacy attestation',
      };
    }
    if (!row.keyConfigured) {
      return {
        code: 'admission_key_revoked',
        message: 'The admitted model configuration no longer has a configured key',
      };
    }
    if (
      row.expiresAt !== null &&
      new Date(row.expiresAt).getTime() <= this.#now().getTime()
    ) {
      return {
        code: 'admission_config_expired',
        message: 'The admitted model configuration expired',
      };
    }
    return null;
  }

  #block(
    request: GatewayRequest,
    code: 'UNAVAILABLE' | 'BUDGET',
    message: string,
    diagnostic: string,
  ): { readonly ok: false; readonly result: GatewayResult } {
    return {
      ok: false,
      result: {
        ok: false,
        code,
        message,
        provider: null,
        model: null,
        attemptIds: [],
        retryable: false,
        cost: null,
        promptVersion: null,
        configRevision: this.#lastRevision,
        diagnostics: [diagnostic, `role:${request.role}`],
      },
    };
  }

  #gateway(selection: PinnedSelection): SharedModelGateway {
    const key = [
      selection.context.mode,
      selection.configHash,
      selection.provider === null ? 'nokey' : 'key',
    ].join(':');
    const existing = this.#gateways.get(key);
    if (existing) {
      return existing;
    }
    const gateway = new SharedModelGateway({
      config: { ...selection.config, mode: selection.context.mode },
      limits: this.options.limits,
      ledger: this.options.ledger,
      replay: this.options.replay,
      provider: selection.provider as GatewayProvider | null,
      caps: this.options.caps,
      toolDispatcher: this.options.toolDispatcher ?? null,
    });
    this.#gateways.set(key, gateway);
    return gateway;
  }

  async invoke(
    request: GatewayRequest,
    options: GatewayInvocationOptions = {},
  ): Promise<GatewayResult> {
    const resolved = await this.#resolve(request, options);
    if (!resolved.ok) {
      return resolved.result;
    }
    return this.#gateway(resolved.selection).invoke(request, {
      ...options,
      admissionId: resolved.selection.admissionId,
    });
  }

  async *stream(
    request: GatewayRequest,
    options: GatewayInvocationOptions = {},
  ): AsyncIterable<
    | { kind: 'text_delta'; text: string }
    | { kind: 'status'; status: string }
    | { kind: 'final'; result: GatewayResult }
  > {
    yield { kind: 'status', status: 'invoking' };
    yield { kind: 'final', result: await this.invoke(request, options) };
  }

  currentRevision(): string | null {
    return this.#lastRevision;
  }

  isLive(): boolean {
    return false;
  }
}
