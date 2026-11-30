import type { EntityRef, Evidence, MemoryEntry } from '@nexus/contracts';
import type { CaseStatus } from '@nexus/contracts';

export interface MemoryWriteContext {
  readonly actor: {
    readonly kind: 'human' | 'workflow' | 'service';
    readonly id: string;
    readonly roles: readonly string[];
  };
  readonly requestId: string;
  readonly correlationId: string;
}

export interface MemoryCaseSnapshot {
  readonly id: string;
  readonly sandboxId: string;
  readonly status: CaseStatus;
  readonly version: number;
  readonly title: string;
  readonly summary: string | null;
  readonly terminalReason: string | null;
  readonly updatedAt: string;
}

export interface MemoryProjectionChunk {
  readonly index: number;
  readonly headingPath: readonly string[];
  readonly text: string;
  readonly charCount: number;
  readonly tokenCount: number;
  readonly contentSha256: string;
  readonly locator: {
    readonly sourcePath: string;
    readonly headingPath: readonly string[];
    readonly startOffset: number;
    readonly endOffset: number;
  };
}

export interface MemoryCandidateStoreInput extends MemoryWriteContext {
  readonly entryId: string;
  readonly revisionId: string;
  readonly sandboxId: string;
  readonly caseId: string;
  readonly summary: string;
  readonly applicability: {
    readonly productIds: readonly string[];
    readonly supplierIds: readonly string[];
  };
  readonly outcome: 'resolved' | 'escalated' | 'cancelled';
  readonly sourceCaseVersion: number;
  readonly sourceHash: string;
  readonly evidenceIds: readonly string[];
  readonly idempotencyKey: string;
}

export interface MemoryCandidateStore {
  getActiveSandbox(): Promise<string | null>;
  getCase(
    sandboxId: string,
    caseId: string,
  ): Promise<MemoryCaseSnapshot | null>;
  listCaseEvidence(
    sandboxId: string,
    caseId: string,
    limit: number,
  ): Promise<Evidence[]>;
  listCaseEntityRefs(
    sandboxId: string,
    caseId: string,
  ): Promise<EntityRef[]>;
  findEntryByCase(
    sandboxId: string,
    caseId: string,
  ): Promise<MemoryEntry | null>;
  findEntryByIdempotencyKey(
    sandboxId: string,
    idempotencyKey: string,
  ): Promise<MemoryEntry | null>;
  insertCandidate(
    input: MemoryCandidateStoreInput,
  ): Promise<{ readonly entry: MemoryEntry; readonly created: boolean }>;
}
