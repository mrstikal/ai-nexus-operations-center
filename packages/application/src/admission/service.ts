import { randomUUID } from 'node:crypto';
import {
  EXECUTION_ADMISSION_TTL_MS,
  EXECUTION_PREVIEW_TTL_MS,
  ExecutionAdmissionRequestSchema,
  ExecutionAdmissionSchema,
  ExecutionPreviewRequestSchema,
  ExecutionPreviewSchema,
  OPERATION_HARD_CAP_MICROUSD,
  type Actor,
  type ExecutionAdmission,
  type ExecutionBlocker,
  type ExecutionConfigSummary,
  type ExecutionContext,
  type ExecutionMode,
  type ExecutionPreview,
  type ExecutionPreviewRequest,
  type OperationKind,
} from '@nexus/contracts';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import type {
  RuntimeCapabilities,
  RuntimeOperationName,
} from '../admin/runtime-capabilities.js';

export interface ExecutionConfigRecord {
  readonly revisionId: string | null;
  readonly configRevision: string;
  readonly configHash: string;
  readonly configContent: Record<string, unknown>;
  readonly promptHashes: readonly string[];
  readonly priceIdentity: string;
  readonly expiresAt: string | null;
}

export interface StoredAdmission {
  readonly admissionId: string;
  readonly sandboxId: string;
  readonly operationKind: OperationKind;
  readonly mode: ExecutionMode;
  readonly state: 'preview' | 'admitted' | 'revoked' | 'expired';
  readonly config: ExecutionConfigRecord;
  readonly hardCapMicrousd: string;
  readonly maxMicrousd: string;
  readonly inputHash: string;
  readonly previewHash: string;
  readonly provenance: string;
  readonly actorKind: string;
  readonly actorId: string;
  readonly actorRoles: readonly string[];
  readonly consentAt: string | null;
  readonly idempotencyKey: string | null;
  readonly budgetAccountId: string | null;
  readonly createdAt: string;
  readonly admittedAt: string | null;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
}

export interface OperationAdmissionStore {
  resolveActiveSandbox(): Promise<{ readonly id: string } | null>;
  configForMode(
    sandboxId: string,
    mode: ExecutionMode,
  ): Promise<ExecutionConfigRecord | null>;
  insertPreview(input: {
    readonly preview: ExecutionPreview;
    readonly config: ExecutionConfigRecord;
    readonly actor: Actor;
  }): Promise<void>;
  findById(sandboxId: string, admissionId: string): Promise<StoredAdmission | null>;
  admit(input: {
    readonly sandboxId: string;
    readonly admissionId: string;
    readonly maxMicrousd: string;
    readonly consent: boolean;
    readonly idempotencyKey: string;
    readonly actor: Actor;
    readonly now: Date;
    readonly expiresAt: Date;
  }): Promise<{
    readonly admission: StoredAdmission;
    readonly idempotent: boolean;
  }>;
  attachBudgetAccount(input: {
    readonly sandboxId: string;
    readonly admissionId: string;
    readonly budgetAccountId: string;
  }): Promise<void>;
  /**
   * Resolve the admission bound to a standalone owner account. More than one
   * admitted row is an inconsistent legacy state and must block dispatch
   * instead of selecting an arbitrary context.
   */
  findAdmissionForBudgetAccount(
    sandboxId: string,
    budgetAccountId: string,
  ): Promise<{
    readonly admission: StoredAdmission | null;
    readonly ambiguous: boolean;
  }>;
  liveConfigState(sandboxId: string, revisionId: string): Promise<{
    readonly status: string;
    readonly privacyZdrOnly: boolean;
    readonly keyConfigured: boolean;
    readonly expiresAt: string | null;
  } | null>;
  runExecutionState(
    sandboxId: string,
    runId: string,
  ): Promise<{
    readonly exists: boolean;
    readonly context: ExecutionContext | null;
    readonly invalid: boolean;
  }>;
  loadExecutionContextForRun(runId: string): Promise<ExecutionContext | null>;
  loadExecutionContext(admissionId: string): Promise<ExecutionContext | null>;
  /**
   * Exact standalone binding: the durable owner supplies its admission id and
   * dispatch verifies the admission is the one bound to the owner account.
   */
  loadAdmissionExecutionContext(admissionId: string): Promise<{
    readonly context: ExecutionContext;
    readonly budgetAccountId: string | null;
  } | null>;
  /** The operation kind of any persisted preview/admission, for authorization. */
  operationKind(admissionId: string): Promise<OperationKind | null>;
}

export class ExecutionAdmissionError extends Error {
  readonly code: string;
  readonly blockers: readonly ExecutionBlocker[];

  constructor(
    code: string,
    message: string,
    blockers: readonly ExecutionBlocker[] = [],
  ) {
    super(message);
    this.name = 'ExecutionAdmissionError';
    this.code = code;
    this.blockers = blockers;
  }
}

export type CapabilitiesProvider = () => Promise<RuntimeCapabilities>;

function parseAmount(value: string): bigint {
  return BigInt(value);
}

function runtimeOperation(
  operationKind: OperationKind,
): RuntimeOperationName {
  switch (operationKind) {
    case 'supply':
    case 'reconciliation':
    case 'customer':
      return 'consequential_workflow';
    case 'assistant':
    case 'document':
      return 'assistant';
    case 'briefing':
      return 'briefing';
    case 'indexing':
      return 'indexing';
  }
}

function configSummary(config: ExecutionConfigRecord): ExecutionConfigSummary {
  return {
    revisionId: config.revisionId,
    configRevision: config.configRevision,
    configHash: config.configHash,
    promptHashes: [...config.promptHashes],
    priceIdentity: config.priceIdentity,
    expiresAt: config.expiresAt,
  };
}

function storedToAdmission(
  stored: StoredAdmission,
  idempotent: boolean,
): ExecutionAdmission {
  return ExecutionAdmissionSchema.parse({
    admissionId: stored.admissionId,
    sandboxId: stored.sandboxId,
    operationKind: stored.operationKind,
    mode: stored.mode,
    hardCapMicrousd: stored.hardCapMicrousd,
    maxMicrousd: stored.maxMicrousd,
    inputHash: stored.inputHash,
    previewHash: stored.previewHash,
    config: configSummary(stored.config),
    provenance: stored.provenance,
    actorId: stored.actorId,
    admittedAt: stored.admittedAt,
    expiresAt: stored.expiresAt,
    idempotent,
  });
}

/**
 * Reusable F83 admission boundary. A preview resolves the immutable model
 * configuration, operation readiness, server hard cap and caller input hash;
 * an admission records the explicit spending consent and lower maximum. The
 * persisted row is the only execution identity a worker may use.
 */
export class OperationAdmissionService {
  constructor(
    private readonly store: OperationAdmissionStore,
    private readonly capabilities: CapabilitiesProvider,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async preview(body: unknown, actor: Actor): Promise<ExecutionPreview> {
    const parsed = ExecutionPreviewRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new ExecutionAdmissionError(
        'INVALID_REQUEST',
        'The execution preview request does not match its contract',
      );
    }
    const request = parsed.data;
    if (actor.kind !== 'human' || actor.roles.length === 0) {
      throw new ExecutionAdmissionError(
        'ACTOR_REQUIRED',
        'A human operator identity is required to preview an operation',
      );
    }
    const sandbox = await this.store.resolveActiveSandbox();
    if (sandbox === null) {
      throw new ExecutionAdmissionError('NO_SANDBOX', 'No active sandbox is available');
    }
    const hardCap = parseAmount(OPERATION_HARD_CAP_MICROUSD[request.operationKind]);
    const requested = parseAmount(request.maxMicrousd);
    if (requested > hardCap) {
      throw new ExecutionAdmissionError(
        'ABOVE_HARD_CAP',
        `The requested maximum exceeds the ${request.operationKind} hard cap`,
      );
    }
    const config = await this.store.configForMode(sandbox.id, request.mode);
    if (config === null) {
      throw new ExecutionAdmissionError(
        request.mode === 'live' ? 'CONFIG_UNAVAILABLE' : 'REPLAY_CONFIG_UNAVAILABLE',
        request.mode === 'live'
          ? 'No approved active live model configuration is available'
          : 'No replay model configuration is available',
      );
    }
    if (
      (request.expectedConfigRevisionId !== undefined &&
        request.expectedConfigRevisionId !== null &&
        request.expectedConfigRevisionId !== config.revisionId) ||
      (request.expectedConfigHash !== undefined &&
        request.expectedConfigHash !== null &&
        request.expectedConfigHash !== config.configHash)
    ) {
      throw new ExecutionAdmissionError(
        'CONFIG_CHANGED',
        'The active model configuration changed since the preview was prepared',
      );
    }

    const readiness = await this.readinessFor(request.operationKind, request.mode, config);
    return this.persistPreview({
      sandboxId: sandbox.id,
      request,
      config,
      actor,
      hardCap,
      maxMicrousd: request.mode === 'replay' ? '0' : request.maxMicrousd,
      readiness,
      provenance:
        request.mode === 'live' ? 'explicit-live-admission' : 'explicit-replay-admission',
    });
  }

  async admit(
    body: unknown,
    input: {
      readonly actor: Actor;
      readonly idempotencyKey: string;
    },
  ): Promise<ExecutionAdmission> {
    const parsed = ExecutionAdmissionRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new ExecutionAdmissionError(
        'INVALID_REQUEST',
        'The execution admission request does not match its contract',
      );
    }
    if (input.actor.kind !== 'human' || input.actor.roles.length === 0) {
      throw new ExecutionAdmissionError(
        'ACTOR_REQUIRED',
        'A human operator identity is required to admit an operation',
      );
    }
    const sandbox = await this.store.resolveActiveSandbox();
    if (sandbox === null) {
      throw new ExecutionAdmissionError('NO_SANDBOX', 'No active sandbox is available');
    }
    const existing = await this.store.findById(sandbox.id, parsed.data.previewId);
    if (existing === null) {
      throw new ExecutionAdmissionError(
        'PREVIEW_NOT_FOUND',
        'The execution preview was not found',
      );
    }
    if (existing.state === 'admitted') {
      if (
        existing.idempotencyKey === input.idempotencyKey &&
        existing.maxMicrousd === parsed.data.maxMicrousd
      ) {
        return storedToAdmission(existing, true);
      }
      throw new ExecutionAdmissionError(
        'ALREADY_ADMITTED',
        'The execution preview was already admitted with a different key or maximum',
      );
    }
    if (existing.state !== 'preview') {
      throw new ExecutionAdmissionError(
        'PREVIEW_INVALID',
        `The execution preview is ${existing.state}`,
      );
    }
    if (parseAmount(parsed.data.maxMicrousd) > parseAmount(existing.maxMicrousd)) {
      throw new ExecutionAdmissionError(
        'ABOVE_PREVIEWED_MAX',
        'The requested maximum exceeds the previewed maximum',
      );
    }
    const now = this.now();
    if (new Date(existing.expiresAt).getTime() <= now.getTime()) {
      throw new ExecutionAdmissionError('PREVIEW_EXPIRED', 'The execution preview expired');
    }
    if (existing.mode === 'live' && parsed.data.consent !== true) {
      throw new ExecutionAdmissionError(
        'CONSENT_REQUIRED',
        'Explicit spending consent is required for a live operation',
      );
    }
    // The configuration must still be the approved, active identity that the
    // preview resolved. A changed config/price/prompt invalidates the preview.
    const current = await this.store.configForMode(sandbox.id, existing.mode);
    if (
      current === null ||
      current.configHash !== existing.config.configHash ||
      current.revisionId !== existing.config.revisionId ||
      current.configRevision !== existing.config.configRevision
    ) {
      throw new ExecutionAdmissionError(
        'CONFIG_CHANGED',
        'The model configuration changed after the preview was prepared',
      );
    }
    if (existing.mode === 'live') {
      const readiness = await this.readinessFor(
        existing.operationKind,
        existing.mode,
        current,
      );
      if (!readiness.ready) {
        throw new ExecutionAdmissionError(
          'OPERATION_NOT_READY',
          'The operation is not ready for live execution',
          readiness.blockers,
        );
      }
    }
    const result = await this.store.admit({
      sandboxId: sandbox.id,
      admissionId: existing.admissionId,
      maxMicrousd: parsed.data.maxMicrousd,
      consent: parsed.data.consent,
      idempotencyKey: input.idempotencyKey,
      actor: input.actor,
      now,
      expiresAt: new Date(now.getTime() + EXECUTION_ADMISSION_TTL_MS),
    });
    if (
      result.admission.state !== 'admitted' ||
      result.admission.idempotencyKey !== input.idempotencyKey ||
      result.admission.maxMicrousd !== parsed.data.maxMicrousd
    ) {
      throw new ExecutionAdmissionError(
        result.admission.state === 'admitted'
          ? 'ALREADY_ADMITTED'
          : 'PREVIEW_INVALID',
        'The execution preview could not be admitted',
      );
    }
    return storedToAdmission(result.admission, result.idempotent);
  }

  async get(admissionId: string): Promise<ExecutionAdmission> {
    const sandbox = await this.store.resolveActiveSandbox();
    if (sandbox === null) {
      throw new ExecutionAdmissionError('NO_SANDBOX', 'No active sandbox is available');
    }
    const stored = await this.store.findById(sandbox.id, admissionId);
    if (stored === null || stored.state !== 'admitted') {
      throw new ExecutionAdmissionError(
        'ADMISSION_NOT_FOUND',
        'The execution admission was not found',
      );
    }
    return storedToAdmission(stored, false);
  }

  /** The persisted operation kind is used to align admission authorization. */
  async operationKind(admissionId: string): Promise<OperationKind | null> {
    const sandbox = await this.store.resolveActiveSandbox();
    if (sandbox === null) {
      return null;
    }
    const stored = await this.store.findById(sandbox.id, admissionId);
    return stored?.operationKind ?? null;
  }

  async bindBudgetAccount(input: {
    readonly sandboxId: string;
    readonly admissionId: string;
    readonly budgetAccountId: string;
  }): Promise<void> {
    const stored = await this.store.findById(input.sandboxId, input.admissionId);
    if (stored === null || stored.state !== 'admitted') {
      throw new ExecutionAdmissionError(
        'ADMISSION_NOT_FOUND',
        'The execution admission was not found',
      );
    }
    if (new Date(stored.expiresAt).getTime() <= this.now().getTime()) {
      throw new ExecutionAdmissionError(
        'ADMISSION_EXPIRED',
        'The execution admission expired',
      );
    }
    await this.store.attachBudgetAccount(input);
  }

  private async readinessFor(
    operationKind: OperationKind,
    mode: ExecutionMode,
    config: ExecutionConfigRecord,
  ): Promise<{ ready: boolean; blockers: ExecutionBlocker[] }> {
    if (mode === 'replay') {
      return { ready: true, blockers: [] };
    }
    const capabilities = await this.capabilities();
    const match = capabilities.operations.find(
      (entry) => entry.operation === runtimeOperation(operationKind),
    );
    if (!match) {
      return {
        ready: false,
        blockers: [
          {
            code: 'OPERATION_READINESS_MISSING',
            message: 'No operation readiness was reported',
          },
        ],
      };
    }
    const blockers: ExecutionBlocker[] = match.blockers.map((blocker) => ({
      code: blocker.code,
      message: blocker.message,
    }));
    if (
      config.expiresAt !== null &&
      new Date(config.expiresAt).getTime() <= this.now().getTime()
    ) {
      blockers.push({
        code: 'CONFIG_EXPIRED',
        message: 'The approved model configuration has expired',
      });
    }
    return { ready: blockers.length === 0, blockers };
  }

  private async persistPreview(input: {
    readonly sandboxId: string;
    readonly request: ExecutionPreviewRequest;
    readonly config: ExecutionConfigRecord;
    readonly actor: Actor;
    readonly hardCap: bigint;
    readonly maxMicrousd: string;
    readonly readiness: { ready: boolean; blockers: ExecutionBlocker[] };
    readonly provenance: string;
  }): Promise<ExecutionPreview> {
    const now = this.now();
    const previewHash = executionPreviewHash({
      sandboxId: input.sandboxId,
      operationKind: input.request.operationKind,
      mode: input.request.mode,
      maxMicrousd: input.maxMicrousd,
      inputHash: input.request.inputHash,
      config: input.config,
    });
    const preview = ExecutionPreviewSchema.parse({
      previewId: randomUUID(),
      previewHash,
      sandboxId: input.sandboxId,
      operationKind: input.request.operationKind,
      mode: input.request.mode,
      hardCapMicrousd: input.hardCap.toString(),
      maxMicrousd: input.maxMicrousd,
      inputHash: input.request.inputHash,
      config: configSummary(input.config),
      readiness: input.readiness,
      requiresConsent: input.request.mode === 'live',
      provenance: input.provenance,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + EXECUTION_PREVIEW_TTL_MS).toISOString(),
    });
    await this.store.insertPreview({
      preview,
      config: input.config,
      actor: input.actor,
    });
    return preview;
  }
}

export function executionPreviewHash(input: {
  readonly sandboxId: string;
  readonly operationKind: OperationKind;
  readonly mode: ExecutionMode;
  readonly maxMicrousd: string;
  readonly inputHash: string;
  readonly config: ExecutionConfigRecord;
}): string {
  return canonicalJsonSha256({
    kind: 'nexus.execution.preview.v1',
    sandboxId: input.sandboxId,
    operationKind: input.operationKind,
    mode: input.mode,
    maxMicrousd: input.maxMicrousd,
    inputHash: input.inputHash,
    configRevisionId: input.config.revisionId,
    configRevision: input.config.configRevision,
    configHash: input.config.configHash,
    promptHashes: [...input.config.promptHashes].sort(),
    priceIdentity: input.config.priceIdentity,
    configExpiresAt: input.config.expiresAt,
  });
}
