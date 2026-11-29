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
      | 'VALIDATION_EXPIRED',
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
