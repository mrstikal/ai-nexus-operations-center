import {
  MemoryEntrySchema,
  MemoryFeedbackRequestSchema,
  MemoryFeedbackResponseSchema,
  MemoryRevokeRequestSchema,
  MemoryReopenRequestSchema,
  type MemoryEntry,
  type MemoryFeedbackResponse,
} from '@nexus/contracts';
import {
  MemoryConflictError,
  MemoryNotFoundError,
  MemoryValidationError,
} from './errors.js';
import type { MemoryWriteContext } from './types.js';

export type MemoryLifecycleStoreResult =
  | { readonly ok: true; readonly entry: MemoryEntry }
  | {
      readonly ok: false;
      readonly conflict: 'STALE_VERSION' | 'NOT_REVIEWABLE';
    };

export interface MemoryLifecycleStore {
  loadEntry(sandboxId: string, entryId: string): Promise<MemoryEntry | null>;
  revokeEntry(input: {
    readonly sandboxId: string;
    readonly entryId: string;
    readonly expectedVersion: number;
    readonly reason: string;
    readonly actor: MemoryWriteContext['actor'];
    readonly requestId: string;
    readonly correlationId: string;
  }): Promise<MemoryLifecycleStoreResult>;
  reopenEntry(input: {
    readonly sandboxId: string;
    readonly entryId: string;
    readonly expectedVersion: number;
    readonly reason: string;
    readonly actor: MemoryWriteContext['actor'];
    readonly requestId: string;
    readonly correlationId: string;
  }): Promise<MemoryLifecycleStoreResult>;
  addFeedback(input: {
    readonly sandboxId: string;
    readonly entryId: string;
    readonly revisionId: string;
    readonly actorId: string;
    readonly rating: 'helpful' | 'not_helpful';
    readonly comment: string | null;
    readonly actor: MemoryWriteContext['actor'];
    readonly requestId: string;
    readonly correlationId: string;
  }): Promise<MemoryFeedbackResponse>;
  listFeedback(
    sandboxId: string,
    entryId: string,
  ): Promise<
    ReadonlyArray<{
      readonly id: string;
      readonly entryId: string;
      readonly revisionId: string;
      readonly actorId: string;
      readonly rating: 'helpful' | 'not_helpful';
      readonly comment: string | null;
      readonly createdAt: string;
    }>
  >;
}

function unwrap(
  result: MemoryLifecycleStoreResult,
  messages: Record<'STALE_VERSION' | 'NOT_REVIEWABLE', string>,
): MemoryEntry {
  if (result.ok) {
    return MemoryEntrySchema.parse(result.entry);
  }
  const message = messages[result.conflict];
  throw new MemoryConflictError(result.conflict, message);
}

export class MemoryLifecycleService {
  constructor(private readonly store: MemoryLifecycleStore) {}

  async revoke(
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
      throw new MemoryConflictError(
        'STALE_VERSION',
        'The memory entry version has changed',
      );
    }
    if (entry.state !== 'approved' && entry.state !== 'expired') {
      throw new MemoryConflictError(
        'NOT_REVIEWABLE',
        'Only approved memory can be revoked',
      );
    }
    const parsed = MemoryRevokeRequestSchema.safeParse(input.body);
    if (!parsed.success) {
      throw new MemoryValidationError(
        'The memory revocation request does not match its contract',
      );
    }
    return unwrap(
      await this.store.revokeEntry({
        sandboxId: input.sandboxId,
        entryId: entry.id,
        expectedVersion: input.expectedVersion,
        reason: parsed.data.reason,
        actor: write.actor,
        requestId: write.requestId,
        correlationId: write.correlationId,
      }),
      {
        STALE_VERSION: 'The memory entry version has changed',
        NOT_REVIEWABLE: 'The memory entry state does not allow revocation',
      },
    );
  }

  async reopen(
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
      throw new MemoryConflictError(
        'STALE_VERSION',
        'The memory entry version has changed',
      );
    }
    if (entry.state !== 'approved' && entry.state !== 'expired') {
      throw new MemoryConflictError(
        'NOT_REVIEWABLE',
        'Only approved memory can be reopened for review',
      );
    }
    const parsed = MemoryReopenRequestSchema.safeParse(input.body);
    if (!parsed.success) {
      throw new MemoryValidationError(
        'The memory reopen request does not match its contract',
      );
    }
    return unwrap(
      await this.store.reopenEntry({
        sandboxId: input.sandboxId,
        entryId: entry.id,
        expectedVersion: input.expectedVersion,
        reason: parsed.data.reason,
        actor: write.actor,
        requestId: write.requestId,
        correlationId: write.correlationId,
      }),
      {
        STALE_VERSION: 'The memory entry version has changed',
        NOT_REVIEWABLE: 'The memory entry state does not allow reopening',
      },
    );
  }

  async feedback(
    input: {
      readonly sandboxId: string;
      readonly entryId: string;
      readonly body: unknown;
    },
    write: MemoryWriteContext,
  ): Promise<MemoryFeedbackResponse> {
    const entry = await this.requireEntry(input.sandboxId, input.entryId);
    if (entry.state !== 'approved' && entry.state !== 'expired') {
      throw new MemoryConflictError(
        'NOT_REVIEWABLE',
        'Feedback applies to approved operational memory',
      );
    }
    const current = entry.currentRevision;
    if (current === null) {
      throw new MemoryConflictError(
        'NO_REVISION',
        'The memory entry has no current revision',
      );
    }
    const parsed = MemoryFeedbackRequestSchema.safeParse(input.body);
    if (!parsed.success) {
      throw new MemoryValidationError(
        'The memory feedback request does not match its contract',
      );
    }
    return MemoryFeedbackResponseSchema.parse(
      await this.store.addFeedback({
        sandboxId: input.sandboxId,
        entryId: entry.id,
        revisionId: current.id,
        actorId: write.actor.id,
        rating: parsed.data.rating,
        comment: parsed.data.comment ?? null,
        actor: write.actor,
        requestId: write.requestId,
        correlationId: write.correlationId,
      }),
    );
  }

  async listFeedback(
    sandboxId: string,
    entryId: string,
  ): Promise<
    ReadonlyArray<{
      readonly id: string;
      readonly entryId: string;
      readonly revisionId: string;
      readonly actorId: string;
      readonly rating: 'helpful' | 'not_helpful';
      readonly comment: string | null;
      readonly createdAt: string;
    }>
  > {
    await this.requireEntry(sandboxId, entryId);
    return this.store.listFeedback(sandboxId, entryId);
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
}
