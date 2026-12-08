import path from 'node:path';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import type {
  ModelConfigStatus,
  ModelConfigValidationRecord,
  ModelRuntimeSignalRecord,
  ModelValidationAttemptRecord,
} from './model-config.js';

/**
 * Minimal persistence port for the worker-owned model preflight. The worker
 * passes the database-backed store; tests pass the same store against an
 * isolated test database. The API never constructs this processor.
 */
export interface ModelPreflightStore {
  activeSandbox(): Promise<{ readonly id: string; readonly businessDate: string } | null>;
  activeForSandbox(sandboxId: string): Promise<ModelConfigValidationRecord | null>;
  latestForSandbox(sandboxId: string): Promise<ModelConfigValidationRecord | null>;
  claimCandidate(input: {
    readonly sandboxId: string;
    readonly limit: number;
  }): Promise<
    (ModelConfigValidationRecord & { readonly previousStatus: ModelConfigStatus }) | null
  >;
  abandonOpenAttempts(validationId: string): Promise<void>;
  beginAttempt(input: {
    readonly validationId: string;
    readonly sandboxId: string;
    readonly configRevision: string;
    readonly configHash: string;
    readonly workerId: string;
  }): Promise<ModelValidationAttemptRecord>;
  completeValidation(input: {
    readonly id: string;
    readonly sandboxId: string;
    readonly expectedVersion: number;
    readonly status: 'ready' | 'rejected';
    readonly keyConfigured: boolean;
    readonly routeChecks: unknown;
    readonly expiresAt: string | null;
    readonly catalogRevision?: string | null;
    readonly catalogHash?: string | null;
    readonly catalogCheckedAt?: string | null;
    readonly attemptId?: string;
    readonly errorCode?: string | null;
    readonly errorMessage?: string | null;
  }): Promise<ModelConfigValidationRecord | null>;
  latestCatalog?(sandboxId: string): Promise<{
    readonly revision: string;
    readonly contentHash: string;
    readonly checkedAt: string;
    readonly payload: unknown;
  } | null>;
  writeSignal(input: {
    readonly sandboxId: string;
    readonly keyConfigured: boolean;
    readonly liveReady: boolean;
    readonly configRevision: string | null;
    readonly configHash: string | null;
  }): Promise<void>;
}

/** Minimal shape the processor needs from a parsed model configuration. */
export interface ModelPreflightConfig {
  readonly roles: Record<string, { readonly model: string }>;
  readonly fallback: { readonly model: string } | null;
}

export interface ModelPreflightValidationResult {
  readonly ok: boolean;
  readonly checks: unknown;
  readonly expiresAt: string | null;
}

/**
 * Model-side ports supplied by the worker composition root. The application
 * package deliberately does not depend on the AI adapter package; the worker
 * binds these ports to the real OpenRouter metadata/validation functions.
 */
export interface ModelPreflightAiPorts {
  parseConfig(content: unknown): ModelPreflightConfig;
  loadPricingSnapshot(path: string): unknown;
  loadGatewayLimits(path: string): unknown;
  fetchEndpointCatalog(input: {
    readonly model: string;
    readonly baseUrl?: string;
  }): Promise<unknown>;
  validate(input: {
    readonly config: ModelPreflightConfig;
    readonly snapshot: unknown;
    readonly catalogs: Record<string, unknown>;
    readonly limits: unknown;
    readonly privacyZdrOnly: true;
  }): ModelPreflightValidationResult;
}

export interface ModelPreflightOptions {
  readonly workerId?: string;
  readonly keyConfigured?: () => boolean;
  readonly baseUrl?: string | null;
  readonly pricingPath?: string;
  readonly limitsPath?: string;
  readonly signalIntervalMs?: number;
  readonly now?: () => Date;
}

function defaultKeyConfigured(): boolean {
  return (
    typeof process.env['OPENROUTER_API_KEY'] === 'string' &&
    process.env['OPENROUTER_API_KEY'] !== ''
  );
}

function uniqueModels(config: ModelPreflightConfig): string[] {
  const values = [
    ...Object.values(config.roles).map((route) => route.model),
    ...(config.fallback === null ? [] : [config.fallback.model]),
  ];
  return values.filter((value, index) => values.indexOf(value) === index);
}

interface SnapshotIdentity {
  readonly revision: string;
  readonly checkedAt: string;
}

function snapshotIdentity(value: unknown): SnapshotIdentity | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record['revision'] !== 'string' ||
    typeof record['checkedAt'] !== 'string'
  ) {
    return null;
  }
  return { revision: record['revision'], checkedAt: record['checkedAt'] };
}

/**
 * One worker preflight iteration. Claiming is a single conditional update with
 * SKIP LOCKED, so overlapping workers cannot validate the same row; a crashed
 * worker's stale `validating` row is reclaimable after the stale window and its
 * open attempt is recorded as abandoned. Completion is version-guarded.
 */
export class ModelPreflightProcessor {
  #lastSignalAt = 0;
  readonly #workerId: string;
  readonly #keyConfigured: () => boolean;
  readonly #baseUrl: string | null;
  readonly #pricingPath: string;
  readonly #limitsPath: string;
  readonly #signalIntervalMs: number;
  readonly #now: () => Date;

  constructor(
    private readonly store: ModelPreflightStore,
    private readonly ai: ModelPreflightAiPorts,
    private readonly options: ModelPreflightOptions = {},
  ) {
    this.#workerId =
      options.workerId ?? `${process.env['HOSTNAME'] ?? 'worker'}:${process.pid}`;
    this.#keyConfigured = options.keyConfigured ?? defaultKeyConfigured;
    const configuredBaseUrl =
      options.baseUrl ??
      (process.env['OPENROUTER_BASE_URL'] === undefined
        ? null
        : process.env['OPENROUTER_BASE_URL']);
    this.#baseUrl =
      configuredBaseUrl === null || configuredBaseUrl.trim() === ''
        ? null
        : configuredBaseUrl.trim();
    this.#pricingPath =
      options.pricingPath ?? path.resolve('config/pricing.snapshot.json');
    this.#limitsPath = options.limitsPath ?? path.resolve('config/limits.json');
    this.#signalIntervalMs = options.signalIntervalMs ?? 15_000;
    this.#now = options.now ?? (() => new Date());
  }

  async processOnce(): Promise<boolean> {
    const sandbox = await this.store.activeSandbox();
    if (sandbox === null) {
      return false;
    }
    const claimed = await this.store.claimCandidate({ sandboxId: sandbox.id, limit: 5 });
    if (claimed === null) {
      await this.#publishSignal(sandbox.id);
      return false;
    }
    if (claimed.previousStatus === 'validating') {
      await this.store.abandonOpenAttempts(claimed.id);
    }
    const attempt = await this.store.beginAttempt({
      validationId: claimed.id,
      sandboxId: claimed.sandboxId,
      configRevision: claimed.configRevision,
      configHash: claimed.configHash,
      workerId: this.#workerId,
    });
    const keyConfigured = this.#keyConfigured();
    try {
      if (claimed.mode === 'replay') {
        await this.store.completeValidation({
          id: claimed.id,
          sandboxId: claimed.sandboxId,
          expectedVersion: claimed.version,
          status: 'ready',
          keyConfigured: false,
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
          attemptId: attempt.id,
        });
      } else if (!keyConfigured) {
        await this.store.completeValidation({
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
          attemptId: attempt.id,
          errorCode: 'KEY_REQUIRED',
          errorMessage: 'OPENROUTER_API_KEY is not configured on the worker',
        });
      } else {
        const config = this.ai.parseConfig(claimed.configContent);
        const catalogRecord = this.store.latestCatalog
          ? await this.store.latestCatalog(claimed.sandboxId)
          : null;
        const snapshot = catalogRecord
          ? catalogRecord.payload
          : this.ai.loadPricingSnapshot(this.#pricingPath);
        const identity = snapshotIdentity(snapshot);
        const catalogFields = {
          catalogRevision: catalogRecord?.revision ?? identity?.revision ?? null,
          catalogHash: catalogRecord?.contentHash ?? canonicalJsonSha256(snapshot),
          catalogCheckedAt: catalogRecord?.checkedAt ?? identity?.checkedAt ?? null,
        };
        const limits = this.ai.loadGatewayLimits(this.#limitsPath);
        const catalogs: Record<string, unknown> = {};
        for (const model of uniqueModels(config)) {
          catalogs[model] = await this.ai.fetchEndpointCatalog({
            model,
            ...(this.#baseUrl === null || this.#baseUrl === ''
              ? {}
              : { baseUrl: this.#baseUrl }),
          });
        }
        const validation = this.ai.validate({
          config,
          snapshot,
          catalogs,
          limits,
          // Route validation is independent of the later admin attestation;
          // activation still requires privacy_zdr_only = true.
          privacyZdrOnly: true,
        });
        await this.store.completeValidation({
          id: claimed.id,
          sandboxId: claimed.sandboxId,
          expectedVersion: claimed.version,
          status: validation.ok ? 'ready' : 'rejected',
          keyConfigured: true,
          routeChecks: validation.checks,
          expiresAt: validation.expiresAt,
          ...catalogFields,
          attemptId: attempt.id,
          errorCode: validation.ok ? null : 'ROUTE_VALIDATION_FAILED',
          errorMessage: validation.ok
            ? null
            : 'One or more configured model routes failed metadata validation',
        });
      }
    } catch (error) {
      const code =
        error instanceof Error &&
        typeof (error as unknown as { code?: unknown }).code === 'string'
          ? (error as unknown as { code: string }).code
          : error instanceof Error
            ? error.name
            : 'VALIDATION_ERROR';
      const catalogRecord = this.store.latestCatalog
        ? await this.store.latestCatalog(claimed.sandboxId).catch(() => null)
        : null;
      const catalogFields =
        catalogRecord === null
          ? {}
          : {
              catalogRevision: catalogRecord.revision,
              catalogHash: catalogRecord.contentHash,
              catalogCheckedAt: catalogRecord.checkedAt,
            };
      await this.store.completeValidation({
        id: claimed.id,
        sandboxId: claimed.sandboxId,
        expectedVersion: claimed.version,
        status: 'rejected',
        keyConfigured,
        routeChecks: [
          {
            role: 'classify',
            model: '',
            provider: 'openrouter',
            status: 'error',
            code,
            message: (error instanceof Error ? error.message : String(error)).slice(0, 500),
          },
        ],
        expiresAt: null,
        ...catalogFields,
        attemptId: attempt.id,
        errorCode: code,
        errorMessage: (error instanceof Error ? error.message : String(error)).slice(0, 1000),
      });
    }
    await this.#publishSignal(sandbox.id, true);
    return true;
  }

  async #publishSignal(sandboxId: string, force = false): Promise<void> {
    const now = this.#now();
    if (!force && now.getTime() - this.#lastSignalAt < this.#signalIntervalMs) {
      return;
    }
    this.#lastSignalAt = now.getTime();
    try {
      const active = await this.store.activeForSandbox(sandboxId);
      const latest = active ?? (await this.store.latestForSandbox(sandboxId));
      const keyConfigured = this.#keyConfigured();
      const liveReady =
        keyConfigured &&
        active !== null &&
        active.mode === 'live' &&
        active.status === 'active' &&
        active.keyConfigured &&
        active.privacyZdrOnly &&
        active.privacyAttestedConfigHash === active.configHash &&
        (active.expiresAt === null ||
          new Date(active.expiresAt).getTime() > now.getTime());
      await this.store.writeSignal({
        sandboxId,
        keyConfigured,
        liveReady,
        configRevision: latest?.configRevision ?? null,
        configHash: latest?.configHash ?? null,
      });
    } catch {
      // The availability signal is best-effort; preflight outcomes are durable.
    }
  }
}

/** Adapt the database store factories without widening their public surface. */
export function modelPreflightStore(source: {
  readonly capabilities: {
    activeSandbox(): Promise<{ readonly id: string; readonly businessDate: string } | null>;
  };
  readonly validations: {    activeForSandbox(sandboxId: string): Promise<ModelConfigValidationRecord | null>;
    latestForSandbox(sandboxId: string): Promise<ModelConfigValidationRecord | null>;
    claimCandidate(input: {
      readonly sandboxId: string;
      readonly limit: number;
    }): Promise<
      (ModelConfigValidationRecord & { readonly previousStatus: ModelConfigStatus }) | null
    >;
    abandonOpenAttempts(validationId: string): Promise<void>;
    beginAttempt(input: {
      readonly validationId: string;
      readonly sandboxId: string;
      readonly configRevision: string;
      readonly configHash: string;
      readonly workerId: string;
    }): Promise<ModelValidationAttemptRecord>;
    completeValidation(input: {
      readonly id: string;
      readonly sandboxId: string;
      readonly expectedVersion: number;
      readonly status: 'ready' | 'rejected';
      readonly keyConfigured: boolean;
      readonly routeChecks: unknown;
      readonly expiresAt: string | null;
      readonly catalogRevision?: string | null;
      readonly catalogHash?: string | null;
      readonly catalogCheckedAt?: string | null;
      readonly attemptId?: string;
      readonly errorCode?: string | null;
      readonly errorMessage?: string | null;
    }): Promise<ModelConfigValidationRecord | null>;
    writeSignal(input: {
      readonly sandboxId: string;
      readonly keyConfigured: boolean;
      readonly liveReady: boolean;
      readonly configRevision: string | null;
      readonly configHash: string | null;
    }): Promise<void>;
  };
  readonly latestCatalog?: (sandboxId: string) => Promise<{
    readonly revision: string;
    readonly contentHash: string;
    readonly checkedAt: string;
    readonly payload: unknown;
  } | null>;
}): ModelPreflightStore {
  return {
    activeSandbox: () => source.capabilities.activeSandbox(),
    activeForSandbox: (sandboxId) => source.validations.activeForSandbox(sandboxId),
    latestForSandbox: (sandboxId) => source.validations.latestForSandbox(sandboxId),
    claimCandidate: (input) => source.validations.claimCandidate(input),
    abandonOpenAttempts: (validationId) =>
      source.validations.abandonOpenAttempts(validationId),
    beginAttempt: (input) => source.validations.beginAttempt(input),
    completeValidation: (input) => source.validations.completeValidation(input),
    writeSignal: (input) => source.validations.writeSignal(input),
    ...(source.latestCatalog === undefined
      ? {}
      : { latestCatalog: source.latestCatalog }),
  };
}

export type { ModelRuntimeSignalRecord };
