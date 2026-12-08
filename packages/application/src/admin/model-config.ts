import { z } from 'zod';
import {
  MODEL_CAPABILITIES,
  MODEL_ROLES,
  type AdminAvailableModel,
  type ModelCapability,
  type ModelRevisionRequest,
  type ModelRole,
} from '@nexus/contracts';

export type ModelConfigStatus =
  | 'candidate'
  | 'validating'
  | 'ready'
  | 'rejected'
  | 'active'
  | 'retired';

export type ModelLifecycleAction = 'attest' | 'activate' | 'retire' | 'retry';

export interface ModelValidationAttemptRecord {
  readonly id: string;
  readonly validationId: string;
  readonly sandboxId: string;
  readonly attempt: number;
  readonly configRevision: string;
  readonly configHash: string;
  readonly workerId: string;
  readonly outcome: 'validating' | 'ready' | 'rejected' | 'abandoned';
  readonly keyConfigured: boolean;
  readonly routeChecks: unknown;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly startedAt: string;
  readonly finishedAt: string | null;
}

export interface ModelRuntimeSignalRecord {
  readonly sandboxId: string;
  readonly workerAvailable: boolean;
  readonly keyConfigured: boolean;
  readonly liveReady: boolean;
  readonly configRevision: string | null;
  readonly configHash: string | null;
  readonly observedAt: string;
}

export interface ModelLifecycleOperationRecord {
  readonly action: ModelLifecycleAction;
  readonly status: ModelConfigStatus;
  readonly version: number;
  readonly appliedAt: string;
  readonly idempotent: boolean;
}

export interface ModelLifecycleCommandResult {
  readonly idempotent: boolean;
  readonly operation: ModelLifecycleOperationRecord;
  readonly validation: ModelConfigValidationRecord;
}

export interface ModelConfigValidationRecord {
  readonly id: string;
  readonly sandboxId: string;
  readonly configRevision: string;
  readonly configHash: string;
  readonly mode: 'replay' | 'live';
  readonly status: ModelConfigStatus;
  readonly keyConfigured: boolean;
  readonly configContent: unknown;
  readonly routeChecks: unknown;
  readonly privacyZdrOnly: boolean;
  readonly privacyAttestedAt: string | null;
  readonly privacyAttestedBy: string | null;
  readonly privacyAttestationSource: string | null;
  readonly privacyAttestedConfigHash: string | null;
  readonly expiresAt: string | null;
  readonly validatedAt: string | null;
  readonly activatedAt: string | null;
  readonly retiredAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly version: number;
}

export interface ModelLifecycleCommandInput {
  readonly idempotencyKey: string;
  readonly sandboxId: string;
  readonly validationId: string;
  readonly action: ModelLifecycleAction;
  readonly expectedVersion: number;
  readonly expectedConfigHash: string;
  readonly actorId: string;
  readonly source: string | null;
  readonly zdrOnly: boolean;
  readonly requestId: string;
}

export interface ModelConfigAdminStore {
  saveCandidate(input: {
    readonly sandboxId: string;
    readonly configRevision: string;
    readonly mode: 'replay' | 'live';
    readonly configContent: unknown;
  }): Promise<ModelConfigValidationRecord>;
  latestForSandbox(sandboxId: string): Promise<ModelConfigValidationRecord | null>;
  activeForSandbox(sandboxId: string): Promise<ModelConfigValidationRecord | null>;
  recentForSandbox(
    sandboxId: string,
    limit: number,
  ): Promise<readonly ModelConfigValidationRecord[]>;
  recentAttempts(
    sandboxId: string,
    limit: number,
  ): Promise<readonly ModelValidationAttemptRecord[]>;
  signalForSandbox(sandboxId: string): Promise<ModelRuntimeSignalRecord | null>;
  executeLifecycleCommand(input: ModelLifecycleCommandInput): Promise<ModelLifecycleCommandResult>;
}

export class ModelConfigAdminError extends Error {
  constructor(
    readonly code:
      | 'VALIDATION_NOT_FOUND'
      | 'INVALID_TRANSITION'
      | 'PRIVACY_NOT_ATTESTED'
      | 'VALIDATION_EXPIRED'
      | 'UNKNOWN_MODEL'
      | 'INCOMPATIBLE_MODEL'
      | 'INVALID_CONFIG'
      | 'CONFIG_MISMATCH'
      | 'IDEMPOTENCY_CONFLICT'
      | 'KEY_REQUIRED',
    message: string,
  ) {
    super(message);
    this.name = 'ModelConfigAdminError';
  }
}

function commandErrorCode(code: string): ModelConfigAdminError['code'] {
  switch (code) {
    case 'VALIDATION_NOT_FOUND':
      return 'VALIDATION_NOT_FOUND';
    case 'CONFIG_MISMATCH':
      return 'CONFIG_MISMATCH';
    case 'IDEMPOTENCY_CONFLICT':
      return 'IDEMPOTENCY_CONFLICT';
    case 'PRIVACY_NOT_ATTESTED':
      return 'PRIVACY_NOT_ATTESTED';
    case 'KEY_REQUIRED':
      return 'KEY_REQUIRED';
    case 'VALIDATION_EXPIRED':
      return 'VALIDATION_EXPIRED';
    default:
      return 'INVALID_TRANSITION';
  }
}

function mapCommandError(error: unknown): never {
  if (
    error instanceof Error &&
    typeof (error as unknown as { code?: unknown }).code === 'string' &&
    error.name === 'ModelLifecycleCommandError'
  ) {
    throw new ModelConfigAdminError(
      commandErrorCode((error as unknown as { code: string }).code),
      error.message,
    );
  }
  throw error;
}

export class ModelConfigAdminService {
  constructor(private readonly store: ModelConfigAdminStore) {}

  async latest(sandboxId: string): Promise<ModelConfigValidationRecord | null> {
    return this.store.latestForSandbox(sandboxId);
  }

  async active(sandboxId: string): Promise<ModelConfigValidationRecord | null> {
    return this.store.activeForSandbox(sandboxId);
  }

  async revisions(sandboxId: string): Promise<readonly ModelConfigValidationRecord[]> {
    return this.store.recentForSandbox(sandboxId, 20);
  }

  async attempts(sandboxId: string): Promise<readonly ModelValidationAttemptRecord[]> {
    return this.store.recentAttempts(sandboxId, 20);
  }

  async workerSignal(sandboxId: string): Promise<ModelRuntimeSignalRecord | null> {
    return this.store.signalForSandbox(sandboxId);
  }

  async command(input: ModelLifecycleCommandInput): Promise<ModelLifecycleCommandResult> {
    try {
      return await this.store.executeLifecycleCommand(input);
    } catch (error) {
      mapCommandError(error);
    }
  }

  async attestPrivacy(input: {
    readonly idempotencyKey: string;
    readonly id: string;
    readonly sandboxId: string;
    readonly expectedVersion: number;
    readonly expectedConfigHash: string;
    readonly actorId: string;
    readonly source: string;
    readonly zdrOnly: boolean;
    readonly requestId: string;
  }): Promise<ModelLifecycleCommandResult> {
    if (!input.zdrOnly) {
      throw new ModelConfigAdminError(
        'PRIVACY_NOT_ATTESTED',
        'Only a ZDR-only account/guardrail attestation may enable live activation',
      );
    }
    return this.command({
      idempotencyKey: input.idempotencyKey,
      sandboxId: input.sandboxId,
      validationId: input.id,
      action: 'attest',
      expectedVersion: input.expectedVersion,
      expectedConfigHash: input.expectedConfigHash,
      actorId: input.actorId,
      source: input.source,
      zdrOnly: true,
      requestId: input.requestId,
    });
  }

  async activate(input: {
    readonly idempotencyKey: string;
    readonly id: string;
    readonly sandboxId: string;
    readonly expectedVersion: number;
    readonly expectedConfigHash: string;
    readonly actorId: string;
    readonly requestId: string;
  }): Promise<ModelLifecycleCommandResult> {
    return this.command({
      idempotencyKey: input.idempotencyKey,
      sandboxId: input.sandboxId,
      validationId: input.id,
      action: 'activate',
      expectedVersion: input.expectedVersion,
      expectedConfigHash: input.expectedConfigHash,
      actorId: input.actorId,
      source: null,
      zdrOnly: false,
      requestId: input.requestId,
    });
  }

  async retire(input: {
    readonly idempotencyKey: string;
    readonly id: string;
    readonly sandboxId: string;
    readonly expectedVersion: number;
    readonly expectedConfigHash: string;
    readonly actorId: string;
    readonly requestId: string;
  }): Promise<ModelLifecycleCommandResult> {
    return this.command({
      idempotencyKey: input.idempotencyKey,
      sandboxId: input.sandboxId,
      validationId: input.id,
      action: 'retire',
      expectedVersion: input.expectedVersion,
      expectedConfigHash: input.expectedConfigHash,
      actorId: input.actorId,
      source: null,
      zdrOnly: false,
      requestId: input.requestId,
    });
  }

  async retry(input: {
    readonly idempotencyKey: string;
    readonly id: string;
    readonly sandboxId: string;
    readonly expectedVersion: number;
    readonly expectedConfigHash: string;
    readonly actorId: string;
    readonly requestId: string;
  }): Promise<ModelLifecycleCommandResult> {
    return this.command({
      idempotencyKey: input.idempotencyKey,
      sandboxId: input.sandboxId,
      validationId: input.id,
      action: 'retry',
      expectedVersion: input.expectedVersion,
      expectedConfigHash: input.expectedConfigHash,
      actorId: input.actorId,
      source: null,
      zdrOnly: false,
      requestId: input.requestId,
    });
  }

  async queueCandidate(input: {
    readonly sandboxId: string;
    readonly configRevision: string;
    readonly mode: 'replay' | 'live';
    readonly configContent: unknown;
  }): Promise<ModelConfigValidationRecord> {
    return this.store.saveCandidate(input);
  }
}

export function isModelConfigStatus(value: string): value is ModelConfigStatus {
  return ['candidate', 'validating', 'ready', 'rejected', 'active', 'retired'].includes(value);
}

/**
 * Checked-in preflight allowlist. The admin selects models from this snapshot;
 * an unknown model id or a model lacking a required capability is rejected
 * before a candidate revision is stored.
 */
export const PricingSnapshotSchema = z
  .object({
    revision: z.string().min(1).max(100),
    checkedAt: z.string().min(1).max(40),
    expiresAt: z.string().min(1).max(40),
    providerConstraint: z.string().min(1).max(100),
    roleModels: z.record(z.enum(MODEL_ROLES), z.string().min(1).max(200)),
    models: z.record(
      z.string().min(1).max(200),
      z.object({
        inputUsdPerMillion: z.string().regex(/^\d{1,9}(?:\.\d{1,6})?$/),
        outputUsdPerMillion: z.string().regex(/^\d{1,9}(?:\.\d{1,6})?$/),
        contextTokens: z.number().int().positive(),
        capabilities: z.array(z.enum(MODEL_CAPABILITIES)).max(5),
        embeddingDimensions: z.number().int().positive().nullable(),
      }),
    ),
  })
  .strict();
export type PricingSnapshot = z.infer<typeof PricingSnapshotSchema>;

/** Mirrors the gateway role requirements; kept here so the admin can reject early. */
export const MODEL_ROLE_REQUIRED_CAPABILITIES: Readonly<
  Record<ModelRole, readonly ModelCapability[]>
> = Object.freeze({
  classify: ['structured_json'],
  extract: ['structured_json'],
  vision: ['structured_json', 'vision'],
  embed: ['embedding'],
  analyse: ['structured_json'],
  verify: ['structured_json'],
  write: ['structured_json'],
});

const ROLE_MAX_OUTPUT_TOKENS: Readonly<Record<ModelRole, number>> = Object.freeze({
  classify: 800,
  extract: 2000,
  vision: 1000,
  embed: 1,
  analyse: 4000,
  verify: 1000,
  write: 2000,
});

const ROLE_CHAT_MODEL: Readonly<Record<Exclude<ModelRole, 'verify' | 'embed'>, true>> =
  Object.freeze({ classify: true, extract: true, vision: true, analyse: true, write: true });

/** Convert a checked-in USD-per-million-token price to conservative micro-USD/token. */
export function usdPerMillionToMicrousdPerToken(value: string): string {
  const match = /^(\d{1,9})(?:\.(\d{1,6}))?$/.exec(value);
  if (!match) {
    throw new ModelConfigAdminError('INVALID_CONFIG', 'Invalid price snapshot value');
  }
  const fraction = (match[2] ?? '').padEnd(6, '0');
  const microPerMillion = BigInt(match[1]!) * 1_000_000n + BigInt(fraction);
  const perToken = (microPerMillion + 999_999n) / 1_000_000n;
  return perToken.toString();
}

function parseSnapshot(value: unknown): PricingSnapshot {
  const parsed = PricingSnapshotSchema.safeParse(value);
  if (!parsed.success) {
    throw new ModelConfigAdminError(
      'INVALID_CONFIG',
      `Invalid pricing snapshot: ${parsed.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; ')}`,
    );
  }
  return parsed.data;
}

export function availableModels(snapshotValue: unknown): AdminAvailableModel[] {
  const snapshot = parseSnapshot(snapshotValue);
  return Object.entries(snapshot.models).map(([modelId, model]) => {
    const roles = MODEL_ROLES.filter((role) =>
      MODEL_ROLE_REQUIRED_CAPABILITIES[role].every((capability) =>
        model.capabilities.includes(capability),
      ),
    );
    return {
      modelId,
      provider: snapshot.providerConstraint,
      capabilities: [...model.capabilities],
      inputMicrousdPerToken: usdPerMillionToMicrousdPerToken(model.inputUsdPerMillion),
      outputMicrousdPerToken: usdPerMillionToMicrousdPerToken(model.outputUsdPerMillion),
      roles: [...roles],
    };
  });
}

function routeFor(
  snapshot: PricingSnapshot,
  role: ModelRole,
  modelId: string,
): Record<string, unknown> {
  const model = snapshot.models[modelId];
  if (!model) {
    throw new ModelConfigAdminError(
      'UNKNOWN_MODEL',
      `Model ${modelId} is not present in the preflighted pricing snapshot`,
    );
  }
  const missing = MODEL_ROLE_REQUIRED_CAPABILITIES[role].filter(
    (capability) => !model.capabilities.includes(capability),
  );
  if (missing.length > 0) {
    throw new ModelConfigAdminError(
      'INCOMPATIBLE_MODEL',
      `Model ${modelId} cannot serve role ${role}: missing capability ${missing.join(', ')}`,
    );
  }
  return {
    provider: 'openrouter',
    model: modelId,
    capabilities: [...model.capabilities],
    promptVersion: 'v1',
    maxOutputTokens: ROLE_MAX_OUTPUT_TOKENS[role],
    pricing: {
      inputMicrousdPerToken: usdPerMillionToMicrousdPerToken(model.inputUsdPerMillion),
      outputMicrousdPerToken: usdPerMillionToMicrousdPerToken(model.outputUsdPerMillion),
    },
  };
}

/**
 * Build the immutable configuration content for a preflighted selection.
 * Every role is routed explicitly; a fallback must cover every configured
 * role. No key, base URL or prompt text can be supplied by the admin.
 */
export function buildModelRevision(
  request: ModelRevisionRequest,
  snapshotValue: unknown,
): Record<string, unknown> {
  const snapshot = parseSnapshot(snapshotValue);
  const roles: Record<string, unknown> = {};
  for (const role of MODEL_ROLES) {
    const modelId =
      role === 'verify'
        ? request.verifyModel
        : role === 'embed'
          ? request.embedModel
          : request.chatModel;
    roles[role] = routeFor(snapshot, role, modelId);
  }
  let fallback: Record<string, unknown> | null = null;
  if (request.fallbackModel !== null) {
    const model = snapshot.models[request.fallbackModel];
    if (!model) {
      throw new ModelConfigAdminError(
        'UNKNOWN_MODEL',
        `Fallback model ${request.fallbackModel} is not present in the preflighted pricing snapshot`,
      );
    }
    const required = new Set<ModelCapability>();
    for (const role of MODEL_ROLES) {
      for (const capability of MODEL_ROLE_REQUIRED_CAPABILITIES[role]) {
        required.add(capability);
      }
    }
    const missing = [...required].filter((capability) => !model.capabilities.includes(capability));
    if (missing.length > 0) {
      throw new ModelConfigAdminError(
        'INCOMPATIBLE_MODEL',
        `Fallback model ${request.fallbackModel} cannot cover configured roles: missing ${missing.join(', ')}`,
      );
    }
    fallback = {
      provider: 'openrouter',
      model: request.fallbackModel,
      capabilities: [...model.capabilities],
      pricing: {
        inputMicrousdPerToken: usdPerMillionToMicrousdPerToken(model.inputUsdPerMillion),
        outputMicrousdPerToken: usdPerMillionToMicrousdPerToken(model.outputUsdPerMillion),
      },
    };
  }
  return {
    revision: request.configRevision,
    mode: request.mode,
    roles,
    fallback,
  };
}

/** Chat roles are grouped for the UI; verify and embed have their own selectors. */
export const CHAT_MODEL_ROLES = Object.keys(ROLE_CHAT_MODEL) as readonly ModelRole[];
