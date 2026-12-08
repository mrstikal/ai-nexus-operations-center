import type {
  ExecutionContext,
  ExecutionMode,
  OperationKind,
} from '@nexus/contracts';
import { ExecutionContextSchema } from '@nexus/contracts';
import { KnowledgeNotFoundError, KnowledgeValidationError } from './errors.js';
import {
  REPLAY_INDEX_IDENTITY,
  embeddingIdentityForModel,
  type IndexIdentity,
} from './index-generation.js';

/**
 * The non-secret admitted identity a knowledge batch/query job is built from.
 * Only the persisted row is authoritative; a currently active configuration is
 * never re-read to decide mode, model or budget at execution time.
 */
export interface KnowledgeAdmissionRecord {
  readonly admissionId: string;
  readonly sandboxId: string;
  readonly operationKind: OperationKind;
  readonly mode: ExecutionMode;
  readonly state: string;
  readonly maxMicrousd: string;
  readonly inputHash: string;
  readonly provenance: string;
  readonly admittedAt: string;
  readonly expiresAt: string;
  readonly config: {
    readonly revisionId: string | null;
    readonly configRevision: string;
    readonly configHash: string;
    readonly configContent: Record<string, unknown>;
    readonly promptHashes: readonly string[];
    readonly priceIdentity: string;
    readonly expiresAt: string | null;
  };
}

export function assertKnowledgeAdmission(
  admission: KnowledgeAdmissionRecord | null,
  now: Date = new Date(),
): asserts admission is KnowledgeAdmissionRecord {
  if (admission === null) {
    throw new KnowledgeNotFoundError(
      'The indexing execution admission was not found',
    );
  }
  if (admission.operationKind !== 'indexing') {
    throw new KnowledgeValidationError(
      'The execution admission is not an indexing operation',
    );
  }
  if (admission.state !== 'admitted') {
    throw new KnowledgeValidationError(
      `The indexing execution admission is ${admission.state}`,
    );
  }
  if (new Date(admission.expiresAt).getTime() <= now.getTime()) {
    throw new KnowledgeValidationError(
      'The indexing execution admission has expired',
    );
  }
}

/**
 * The index identity is derived from the pinned embedding model, not from a
 * process-wide default. Replay always uses its own deterministic space. The
 * admitted configuration content was fully validated before activation, so
 * this reads only the non-secret embed route without re-running the router.
 */
export function knowledgeIndexIdentity(
  admission: KnowledgeAdmissionRecord,
): IndexIdentity {
  if (admission.mode === 'replay') {
    return REPLAY_INDEX_IDENTITY;
  }
  const roles = admission.config.configContent['roles'];
  const embed =
    typeof roles === 'object' && roles !== null && !Array.isArray(roles)
      ? (roles as Record<string, unknown>)['embed']
      : undefined;
  const route =
    typeof embed === 'object' && embed !== null && !Array.isArray(embed)
      ? (embed as Record<string, unknown>)
      : undefined;
  if (route?.['provider'] !== 'openrouter') {
    throw new KnowledgeValidationError(
      'The admitted live configuration has no OpenRouter embedding route',
    );
  }
  const model = route['model'];
  if (typeof model !== 'string' || model.trim() === '' || model.length > 200) {
    throw new KnowledgeValidationError(
      'The admitted live configuration has no usable embedding model',
    );
  }
  return embeddingIdentityForModel(model);
}

/** Copy the immutable admission pin onto the durable batch/query owner. */
export function knowledgeExecutionContext(input: {
  readonly admission: KnowledgeAdmissionRecord;
  readonly inputHash: string;
  readonly provenance: string;
}): ExecutionContext {
  const { admission } = input;
  return ExecutionContextSchema.parse({
    admissionId: admission.admissionId,
    sandboxId: admission.sandboxId,
    operationKind: 'indexing',
    mode: admission.mode,
    configRevisionId: admission.config.revisionId,
    configRevision: admission.config.configRevision,
    configHash: admission.config.configHash,
    configContent: admission.config.configContent,
    promptHashes: [...admission.config.promptHashes],
    priceIdentity: admission.config.priceIdentity,
    maxMicrousd: admission.maxMicrousd,
    inputHash: input.inputHash,
    provenance: input.provenance,
    admittedAt: admission.admittedAt,
    expiresAt: admission.expiresAt,
  });
}
