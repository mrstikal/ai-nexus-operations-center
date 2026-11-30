import { randomUUID } from 'node:crypto';
import {
  MemoryApplicabilitySchema,
  MemoryApproveRequestSchema,
  MemoryEntrySchema,
  MemoryReviewRequestSchema,
  MemoryTextSchema,
  type MemoryApplicability,
  type MemoryEntry,
  type MemoryOutcome,
} from '@nexus/contracts';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import { chunkKnowledgeText } from '../knowledge/chunk.js';
import {
  MemoryConflictError,
  MemoryForbiddenError,
  MemoryNotFoundError,
  MemoryValidationError,
} from './errors.js';
import type { MemoryProjectionChunk } from './types.js';
import type { MemoryWriteContext } from './types.js';

export const MEMORY_REVIEW_DAYS_DEFAULT = 180;
export const MEMORY_REVIEW_DAYS_MAX = 180;

export type MemoryReviewStoreResult =
  | { readonly ok: true; readonly entry: MemoryEntry }
  | {
      readonly ok: false;
      readonly conflict:
        | 'STALE_VERSION'
        | 'NOT_REVIEWABLE'
        | 'NO_REVISION';
    };

export interface MemoryReviewStore {
  loadEntry(sandboxId: string, entryId: string): Promise<MemoryEntry | null>;
  reviseEntry(input: {
    readonly sandboxId: string;
    readonly entryId: string;
    readonly expectedVersion: number;
    readonly revisionId: string;
    readonly revisionNumber: number;
    readonly summary: string;
    readonly applicability: MemoryApplicability;
    readonly outcome: MemoryOutcome;
    readonly sourceCaseVersion: number;
    readonly sourceHash: string;
    readonly actor: MemoryWriteContext['actor'];
    readonly requestId: string;
    readonly correlationId: string;
  }): Promise<MemoryReviewStoreResult>;
  approveEntry(input: {
    readonly sandboxId: string;
    readonly entryId: string;
    readonly expectedVersion: number;
    readonly reviewDueAt: string;
    readonly approvedById: string;
    readonly chunks: readonly MemoryProjectionChunk[];
    readonly actor: MemoryWriteContext['actor'];
    readonly requestId: string;
    readonly correlationId: string;
  }): Promise<MemoryReviewStoreResult>;
}

function conflict(conflict: string, message: string): never {
  throw new MemoryConflictError(conflict, message);
}

export class MemoryReviewService {
  constructor(private readonly store: MemoryReviewStore) {}

  async revise(
    input: {
      readonly sandboxId: string;
      readonly entryId: string;
      readonly expectedVersion: number;
      readonly body: unknown;
    },
    write: MemoryWriteContext,
  ): Promise<MemoryEntry> {
    const entry = await this.requireEntry(input.sandboxId, input.entryId);
    if (entry.version !== input.expectedVersion) {
      conflict('STALE_VERSION', 'The memory entry version has changed');
    }
    if (entry.state === 'revoked') {
      conflict('NOT_REVIEWABLE', 'A revoked memory entry cannot be edited');
    }
    const parsed = MemoryReviewRequestSchema.safeParse(input.body);
    if (!parsed.success) {
      throw new MemoryValidationError(
        'The memory review request does not match its contract',
      );
    }
    const summary = MemoryTextSchema.parse(parsed.data.summary);
    const applicability = MemoryApplicabilitySchema.parse(
      parsed.data.applicability,
    );
    const current = entry.currentRevision;
    if (current === null) {
      conflict('NO_REVISION', 'The memory entry has no current revision');
    }
    const sourceHash = canonicalJsonSha256({
      artifact: 'memory_revision_v1',
      caseId: entry.caseId,
      caseVersion: current.sourceCaseVersion,
      summary,
      applicability,
      outcome: current.outcome,
      evidenceIds: entry.provenance.evidenceIds,
    });
    const result = await this.store.reviseEntry({
      sandboxId: input.sandboxId,
      entryId: entry.id,
      expectedVersion: input.expectedVersion,
      revisionId: randomUUID(),
      revisionNumber: current.revisionNumber + 1,
      summary,
      applicability,
      outcome: current.outcome,
      sourceCaseVersion: current.sourceCaseVersion,
      sourceHash,
      actor: write.actor,
      requestId: write.requestId,
      correlationId: write.correlationId,
    });
    return this.unwrap(result);
  }

  async approve(
    input: {
      readonly sandboxId: string;
      readonly entryId: string;
      readonly expectedVersion: number;
      readonly body: unknown;
    },
    write: MemoryWriteContext,
  ): Promise<MemoryEntry> {
    const entry = await this.requireEntry(input.sandboxId, input.entryId);
    if (entry.version !== input.expectedVersion) {
      conflict('STALE_VERSION', 'The memory entry version has changed');
    }
    if (entry.state !== 'candidate') {
      conflict(
        'NOT_REVIEWABLE',
        'Only an edited candidate revision can be approved',
      );
    }
    const current = entry.currentRevision;
    if (current === null) {
      conflict('NO_REVISION', 'The memory entry has no current revision');
    }
    if (
      current.authoredByKind === 'human' &&
      current.authoredById === write.actor.id
    ) {
      throw new MemoryForbiddenError(
        'The last human editor cannot approve the same memory revision',
      );
    }
    if (
      current.authoredByKind === 'system' &&
      entry.requestedById !== null &&
      entry.requestedById === write.actor.id
    ) {
      throw new MemoryForbiddenError(
        'The operator who requested an unedited candidate cannot approve it alone',
      );
    }
    const parsed = MemoryApproveRequestSchema.safeParse(input.body ?? {});
    if (!parsed.success) {
      throw new MemoryValidationError(
        'The memory approval request does not match its contract',
      );
    }
    const days = parsed.data.reviewDueDays ?? MEMORY_REVIEW_DAYS_DEFAULT;
    if (days > MEMORY_REVIEW_DAYS_MAX) {
      throw new MemoryValidationError(
        'The memory review interval exceeds 180 days',
      );
    }
    const reviewDueAt = new Date(
      Date.now() + days * 24 * 60 * 60 * 1000,
    ).toISOString();
    const chunks = buildMemoryProjectionChunks({
      entryId: entry.id,
      summary: current.summary,
    });
    const result = await this.store.approveEntry({
      sandboxId: input.sandboxId,
      entryId: entry.id,
      expectedVersion: input.expectedVersion,
      reviewDueAt,
      approvedById: write.actor.id,
      chunks,
      actor: write.actor,
      requestId: write.requestId,
      correlationId: write.correlationId,
    });
    return this.unwrap(result);
  }

  private async requireEntry(
    sandboxId: string,
    entryId: string,
  ): Promise<MemoryEntry> {
    const entry = await this.store.loadEntry(sandboxId, entryId);
    if (entry === null) {
      throw new MemoryNotFoundError();
    }
    return entry;
  }

  private unwrap(
    result: MemoryReviewStoreResult,
  ): MemoryEntry {
    if (result.ok) {
      return MemoryEntrySchema.parse(result.entry);
    }
    const messages: Record<typeof result.conflict, string> = {
      STALE_VERSION: 'The memory entry version has changed',
      NOT_REVIEWABLE: 'The memory entry state does not allow this review action',
      NO_REVISION: 'The memory entry has no current revision',
    };
    throw new MemoryConflictError(result.conflict, messages[result.conflict]);
  }
}

export function buildMemoryProjectionChunks(input: {
  readonly entryId: string;
  readonly summary: string;
}): MemoryProjectionChunk[] {
  const sourcePath = `memory/${input.entryId}`;
  return chunkKnowledgeText({ sourcePath, text: input.summary }).map(
    (chunk) => ({
      index: chunk.index,
      headingPath: chunk.headingPath,
      text: chunk.text,
      charCount: chunk.charCount,
      tokenCount: chunk.tokenCount,
      contentSha256: chunk.contentSha256,
      locator: {
        sourcePath: chunk.locator.sourcePath,
        headingPath: chunk.locator.headingPath,
        startOffset: chunk.locator.startOffset,
        endOffset: chunk.locator.endOffset,
      },
    }),
  );
}
