import { randomUUID } from 'node:crypto';
import {
  MemoryApplicabilitySchema,
  MemoryCandidateResponseSchema,
  MemoryEntrySchema,
  type CaseStatus,
  type MemoryCandidateResponse,
  type MemoryOutcome,
} from '@nexus/contracts';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import {
  MemoryConflictError,
  MemoryNotFoundError,
  MemoryValidationError,
} from './errors.js';
import type { MemoryCandidateStore, MemoryWriteContext } from './types.js';

export const MEMORY_CASE_EVIDENCE_LIMIT = 50;
export const MEMORY_CASE_REF_LIMIT = 50;

const OUTCOME_BY_STATUS: Record<string, MemoryOutcome> = {
  resolved: 'resolved',
  escalated: 'escalated',
  cancelled: 'cancelled',
};

export function isClosedCaseStatus(status: CaseStatus): boolean {
  return OUTCOME_BY_STATUS[status] !== undefined;
}

export function outcomeForStatus(status: CaseStatus): MemoryOutcome {
  const outcome = OUTCOME_BY_STATUS[status];
  if (!outcome) {
    throw new MemoryConflictError(
      'CASE_NOT_CLOSED',
      'Operational memory can only be built from a closed case',
    );
  }
  return outcome;
}

function boundedList(values: readonly string[], limit: number): string[] {
  return [...new Set(values)].slice(0, limit);
}

function describeList(values: readonly string[]): string {
  return values.length === 0 ? 'not specified' : values.join(', ');
}

/**
 * Deterministic candidate text. It only restates persisted closed-case facts;
 * no model call, inference or embedded instruction participates.
 */
export function buildCandidateMemoryText(input: {
  readonly title: string;
  readonly status: CaseStatus;
  readonly terminalReason: string | null;
  readonly summary: string | null;
  readonly updatedAt: string;
  readonly productIds: readonly string[];
  readonly supplierIds: readonly string[];
  readonly evidenceCount: number;
}): string {
  const reason =
    input.terminalReason === null ? '' : ` (${input.terminalReason})`;
  return [
    `# Previous case: ${input.title}`,
    '',
    `Outcome: ${input.status}${reason}`,
    `Closed at: ${input.updatedAt}`,
    `Applicable products: ${describeList(input.productIds)}`,
    `Applicable suppliers: ${describeList(input.supplierIds)}`,
    `Provenance: ${input.evidenceCount} persisted case evidence record(s)`,
    '',
    '## Recorded context',
    '',
    input.summary ?? 'No case summary was recorded.',
  ].join('\n');
}

export class MemoryCandidateService {
  constructor(private readonly store: MemoryCandidateStore) {}

  async getActiveSandbox(): Promise<string> {
    const sandboxId = await this.store.getActiveSandbox();
    if (sandboxId === null) {
      throw new MemoryNotFoundError('No active sandbox exists');
    }
    return sandboxId;
  }

  async createForCase(
    input: {
      readonly caseId: string;
      readonly idempotencyKey: string;
      readonly expectedCaseVersion?: number;
    },
    write: MemoryWriteContext,
  ): Promise<MemoryCandidateResponse> {
    const sandboxId = await this.store.getActiveSandbox();
    if (sandboxId === null) {
      throw new MemoryNotFoundError('No active sandbox exists');
    }
    const snapshot = await this.store.getCase(sandboxId, input.caseId);
    if (!snapshot) {
      throw new MemoryNotFoundError('Case was not found');
    }
    const byKey = await this.store.findEntryByIdempotencyKey(
      sandboxId,
      input.idempotencyKey,
    );
    if (byKey !== null) {
      if (byKey.caseId !== snapshot.id) {
        throw new MemoryConflictError(
          'IDEMPOTENCY_MISMATCH',
          'The Idempotency-Key was already used for a different case',
        );
      }
      return MemoryCandidateResponseSchema.parse({
        entry: byKey,
        created: false,
      });
    }
    const outcome = outcomeForStatus(snapshot.status);
    if (
      input.expectedCaseVersion !== undefined &&
      input.expectedCaseVersion !== snapshot.version
    ) {
      throw new MemoryConflictError(
        'STALE_CASE',
        'The case version differs from the memory candidate precondition',
      );
    }
    const existing = await this.store.findEntryByCase(sandboxId, snapshot.id);
    if (existing !== null) {
      return MemoryCandidateResponseSchema.parse({
        entry: existing,
        created: false,
      });
    }
    const evidence = await this.store.listCaseEvidence(
      sandboxId,
      snapshot.id,
      MEMORY_CASE_EVIDENCE_LIMIT,
    );
    if (evidence.length === 0) {
      throw new MemoryConflictError(
        'NO_PROVENANCE',
        'A closed case needs persisted evidence before memory review',
      );
    }
    const refs = await this.store.listCaseEntityRefs(sandboxId, snapshot.id);
    const productIds = boundedList(
      refs
        .filter((ref) => ref.system === 'enterprise' && ref.type === 'product')
        .map((ref) => ref.id),
      20,
    );
    const supplierIds = boundedList(
      refs
        .filter((ref) => ref.system === 'enterprise' && ref.type === 'supplier')
        .map((ref) => ref.id),
      20,
    );
    const applicability = MemoryApplicabilitySchema.parse({
      productIds,
      supplierIds,
    });
    const evidenceIds = boundedList(
      evidence.map((entry) => entry.id),
      MEMORY_CASE_EVIDENCE_LIMIT,
    );
    const summary = buildCandidateMemoryText({
      title: snapshot.title,
      status: snapshot.status,
      terminalReason: snapshot.terminalReason,
      summary: snapshot.summary,
      updatedAt: snapshot.updatedAt,
      productIds,
      supplierIds,
      evidenceCount: evidenceIds.length,
    });
    if (summary.length > 4000) {
      throw new MemoryValidationError(
        'The deterministic candidate exceeds the memory text bound',
      );
    }
    const sourceHash = canonicalJsonSha256({
      artifact: 'memory_candidate_v1',
      caseId: snapshot.id,
      caseVersion: snapshot.version,
      title: snapshot.title,
      status: snapshot.status,
      terminalReason: snapshot.terminalReason,
      summary: snapshot.summary,
      evidence: evidence.map((entry) => ({
        id: entry.id,
        kind: entry.kind,
        contentHash: entry.contentHash,
      })),
      entityRefs: refs,
    });
    const result = await this.store.insertCandidate({
      ...write,
      entryId: randomUUID(),
      revisionId: randomUUID(),
      sandboxId,
      caseId: snapshot.id,
      summary,
      applicability,
      outcome,
      sourceCaseVersion: snapshot.version,
      sourceHash,
      evidenceIds,
      idempotencyKey: input.idempotencyKey,
    });
    return MemoryCandidateResponseSchema.parse({
      entry: MemoryEntrySchema.parse(result.entry),
      created: result.created,
    });
  }
}
