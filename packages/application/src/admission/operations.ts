import { createHash } from 'node:crypto';
import {
  ExecutionContextSchema,
  type ExecutionContext,
  type ExecutionMode,
  type OperationKind,
} from '@nexus/contracts';

/**
 * Non-secret admitted identity shared by standalone operations that copy the
 * F83 pin onto their durable owner. Only the persisted row is authoritative; a
 * currently active configuration is never re-read to decide mode or model.
 */
export interface AdmittedOperationRecord {
  readonly admissionId: string;
  readonly sandboxId: string;
  readonly operationKind: OperationKind;
  readonly mode: ExecutionMode;
  readonly state: string;
  readonly maxMicrousd: string;
  readonly inputHash: string;
  readonly provenance: string;
  readonly admittedAt: string | null;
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

export class OperationAdmissionRejectedError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'OperationAdmissionRejectedError';
    this.code = code;
  }
}

/**
 * A live operation must carry an admitted operation of the expected kind. The
 * admission is the only authority for mode, configuration and maximum; a
 * missing, foreign-kind, non-admitted or expired row is refused instead of
 * silently falling back to the runtime's current mode.
 */
export function assertOperationAdmission(
  admission: AdmittedOperationRecord | null,
  operationKind: OperationKind,
  now: Date = new Date(),
): asserts admission is AdmittedOperationRecord {
  if (admission === null) {
    throw new OperationAdmissionRejectedError(
      'ADMISSION_NOT_FOUND',
      `The ${operationKind} execution admission was not found`,
    );
  }
  if (admission.operationKind !== operationKind) {
    throw new OperationAdmissionRejectedError(
      'ADMISSION_KIND_MISMATCH',
      `The execution admission is not a ${operationKind} operation`,
    );
  }
  if (admission.state !== 'admitted') {
    throw new OperationAdmissionRejectedError(
      'ADMISSION_NOT_ADMITTED',
      `The ${operationKind} execution admission is ${admission.state}`,
    );
  }
  if (new Date(admission.expiresAt).getTime() <= now.getTime()) {
    throw new OperationAdmissionRejectedError(
      'ADMISSION_EXPIRED',
      `The ${operationKind} execution admission has expired`,
    );
  }
  if (admission.admittedAt === null) {
    throw new OperationAdmissionRejectedError(
      'ADMISSION_NOT_ADMITTED',
      `The ${operationKind} execution admission has no admitted timestamp`,
    );
  }
}

/** Copy the immutable admission pin onto a durable standalone owner row. */
export function operationExecutionContext(input: {
  readonly admission: AdmittedOperationRecord;
  readonly operationKind: OperationKind;
  readonly inputHash: string;
  readonly provenance: string;
}): ExecutionContext {
  const { admission } = input;
  return ExecutionContextSchema.parse({
    admissionId: admission.admissionId,
    sandboxId: admission.sandboxId,
    operationKind: input.operationKind,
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
    admittedAt: admission.admittedAt ?? new Date(0).toISOString(),
    expiresAt: admission.expiresAt,
  });
}

/**
 * The browser preview binds the exact operation input parts. The server
 * recomputes the same digest so an admission prepared for one question can
 * never authorize a different question.
 */
export function executionInputHashFromParts(
  parts: readonly string[],
): string {
  return createHash('sha256')
    .update(
      JSON.stringify({ kind: 'nexus.ui.execution.input.v1', parts }),
      'utf8',
    )
    .digest('hex');
}

export function assertAdmissionInput(
  admission: AdmittedOperationRecord,
  parts: readonly string[],
): void {
  if (executionInputHashFromParts(parts) !== admission.inputHash) {
    throw new OperationAdmissionRejectedError(
      'INPUT_CHANGED',
      'The operation input changed after the admission was prepared',
    );
  }
}
