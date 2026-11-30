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
  readonly expiresAt: string | null;
  readonly validatedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly version: number;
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
  attestPrivacy(input: {
    readonly id: string;
    readonly sandboxId: string;
    readonly expectedVersion: number;
    readonly actorId: string;
    readonly source: string;
    readonly zdrOnly: boolean;
  }): Promise<ModelConfigValidationRecord | null>;
  activate(input: {
    readonly id: string;
    readonly sandboxId: string;
    readonly expectedVersion: number;
  }): Promise<ModelConfigValidationRecord | null>;
  retire(input: {
    readonly id: string;
    readonly sandboxId: string;
    readonly expectedVersion: number;
  }): Promise<ModelConfigValidationRecord | null>;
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
      | 'INVALID_CONFIG',
    message: string,
  ) {
    super(message);
    this.name = 'ModelConfigAdminError';
  }
}

export class ModelConfigAdminService {
  constructor(private readonly store: ModelConfigAdminStore) {}

  async latest(sandboxId: string): Promise<ModelConfigValidationRecord | null> {
    return this.store.latestForSandbox(sandboxId);
  }

  async active(sandboxId: string): Promise<ModelConfigValidationRecord | null> {
    return this.store.activeForSandbox(sandboxId);
  }

  async attestPrivacy(input: {
    readonly id: string;
    readonly sandboxId: string;
    readonly expectedVersion: number;
    readonly actorId: string;
    readonly source: string;
    readonly zdrOnly: boolean;
  }): Promise<ModelConfigValidationRecord> {
    if (!input.zdrOnly) {
      throw new ModelConfigAdminError(
        'PRIVACY_NOT_ATTESTED',
        'Only a ZDR-only account/guardrail attestation may enable live activation',
      );
    }
    const updated = await this.store.attestPrivacy(input);
    if (!updated) {
      throw new ModelConfigAdminError(
        'INVALID_TRANSITION',
        'The validation cannot be attested in its current state',
      );
    }
    return updated;
  }

  async activate(input: {
    readonly id: string;
    readonly sandboxId: string;
    readonly expectedVersion: number;
    readonly now?: Date;
  }): Promise<ModelConfigValidationRecord> {
    const updated = await this.store.activate(input);
    if (!updated) {
      throw new ModelConfigAdminError(
        'INVALID_TRANSITION',
        'The validation is not ready, is not privacy-attested, has expired or another configuration is active',
      );
    }
    return updated;
  }

  async retire(input: {
    readonly id: string;
    readonly sandboxId: string;
    readonly expectedVersion: number;
  }): Promise<ModelConfigValidationRecord> {
    const updated = await this.store.retire(input);
    if (!updated) {
      throw new ModelConfigAdminError(
        'INVALID_TRANSITION',
        'Only the active configuration can be retired',
      );
    }
    return updated;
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
    provider: snapshot.providerConstraint,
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
      provider: snapshot.providerConstraint,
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
