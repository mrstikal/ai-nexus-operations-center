import type {
  RetentionRun,
  RetentionRunMode,
} from '@nexus/contracts';
import {
  RetentionRunRequestSchema,
  RetentionRunNotFoundError,
  RetentionValidationError,
  UuidSchema,
} from '@nexus/contracts';
import {
  retentionCutoffs,
  type StorageStatusPolicy,
} from './disk-usage.js';

export interface ExpiredBlobCandidate {
  readonly blobId: string;
  readonly sandboxId: string;
  readonly storageKey: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly documentVersionId: string | null;
}

export interface PendingTombstone {
  readonly id: string;
  readonly blobId: string;
  readonly sandboxId: string;
  readonly storageKey: string;
  readonly sizeBytes: number;
}

export interface RetentionDeletionLock {
  /** Rechecks holds and open-case references on the lock connection. */
  isAllowed(blobId: string): Promise<boolean>;
  finalizeTombstone(tombstoneId: string): Promise<{
    readonly alreadyDeleted: boolean;
    readonly sizeBytes: number;
  }>;
  markAttempt(tombstoneId: string): Promise<void>;
  release(): Promise<void>;
}

export interface RetentionRunStore {
  createRun(input: {
    readonly idempotencyKey: string;
    readonly mode: RetentionRunMode;
    readonly batchSize: number;
    readonly actorId: string;
  }): Promise<RetentionRun>;
  findRun(id: string): Promise<RetentionRun | null>;
  latestRuns(limit: number): Promise<readonly RetentionRun[]>;
  claimNextRun(ownerId: string, leaseMs: number): Promise<RetentionRun | null>;
  renewLease(id: string, ownerId: string, leaseMs: number): Promise<boolean>;
  listExpiredBlobCandidates(
    cutoff: string,
    limit: number,
  ): Promise<readonly ExpiredBlobCandidate[]>;
  countEligibleBlobs(cutoff: string): Promise<number>;
  listPendingTombstones(limit: number): Promise<readonly PendingTombstone[]>;
  markTombstoneAttempt(id: string): Promise<void>;
  /**
   * Optional session-level lock serializing a physical unlink with hold
   * creation for the same sandbox. The caller must release it after the
   * unlink/finalize step.
   */
  acquireDeletionLock?(
    sandboxId: string,
  ): Promise<RetentionDeletionLock>;
  recordTombstone(
    runId: string,
    candidate: ExpiredBlobCandidate,
    cutoff: string,
  ): Promise<{
    readonly inserted: boolean;
    readonly tombstoneId: string | null;
    readonly eligible: boolean;
  }>;
  finalizeTombstone(tombstoneId: string): Promise<{
    readonly alreadyDeleted: boolean;
    readonly sizeBytes: number;
  }>;
  deleteExpiredDiagnostics(cutoff: string, limit: number): Promise<number>;
  countExpiredDiagnostics(cutoff: string): Promise<number>;
  completeRun(input: {
    readonly id: string;
    readonly ownerId: string;
    readonly candidates: number;
    readonly tombstoned: number;
    readonly blobsDeleted: number;
    readonly diagnosticsDeleted: number;
    readonly receipt: Record<string, string | number | boolean | null>;
  }): Promise<RetentionRun>;
  failRun(id: string, ownerId: string, detail: string): Promise<void>;
}

export interface RetentionBlobPort {
  remove(storageKey: string): Promise<void>;
}

export class RetentionService {
  constructor(private readonly store: RetentionRunStore) {}

  async request(input: {
    readonly idempotencyKey: string;
    readonly mode: string;
    readonly batchSize?: number | undefined;
    readonly actorId: string;
  }): Promise<RetentionRun> {
    if (!UuidSchema.safeParse(input.idempotencyKey).success) {
      throw new RetentionValidationError(
        'A UUID Idempotency-Key header is required',
      );
    }
    const parsed = RetentionRunRequestSchema.safeParse({
      mode: input.mode,
      batchSize: input.batchSize,
    });
    if (!parsed.success) {
      throw new RetentionValidationError(
        'A valid retention mode and batch size are required',
      );
    }
    if (input.actorId.trim() === '') {
      throw new RetentionValidationError('The requesting actor is required');
    }
    return this.store.createRun({
      idempotencyKey: input.idempotencyKey,
      mode: parsed.data.mode,
      batchSize: parsed.data.batchSize ?? 50,
      actorId: input.actorId,
    });
  }

  async get(id: string): Promise<RetentionRun> {
    if (!UuidSchema.safeParse(id).success) {
      throw new RetentionRunNotFoundError();
    }
    const run = await this.store.findRun(id);
    if (!run) {
      throw new RetentionRunNotFoundError();
    }
    return run;
  }
}

export interface RetentionRunnerOptions {
  readonly ownerId: string;
  readonly policy: StorageStatusPolicy;
  readonly leaseMs?: number;
  readonly now?: () => Date;
}

export class RetentionRunner {
  constructor(
    private readonly store: RetentionRunStore,
    private readonly blobs: RetentionBlobPort,
    private readonly options: RetentionRunnerOptions,
  ) {}

  async processOnce(): Promise<RetentionRun | null> {
    const leaseMs = this.options.leaseMs ?? 30_000;
    const run = await this.store.claimNextRun(this.options.ownerId, leaseMs);
    if (!run) {
      return null;
    }
    const cutoffs = retentionCutoffs(
      this.options.policy,
      (this.options.now ?? (() => new Date()))(),
    );
    try {
      if (run.mode === 'dry_run') {
        const candidates = await this.store.countEligibleBlobs(
          cutoffs.rawBlobCutoff,
        );
        const diagnostics = await this.store.countExpiredDiagnostics(
          cutoffs.diagnosticCutoff,
        );
        return await this.store.completeRun({
          id: run.id,
          ownerId: this.options.ownerId,
          candidates,
          tombstoned: 0,
          blobsDeleted: 0,
          diagnosticsDeleted: diagnostics,
          receipt: {
            mode: 'dry_run',
            eligibleBlobs: candidates,
            eligibleDiagnostics: diagnostics,
            rawBlobCutoff: cutoffs.rawBlobCutoff,
            diagnosticCutoff: cutoffs.diagnosticCutoff,
          },
        });
      }

      let blobsDeleted = 0;
      let tombstoned = 0;
      let failedDeletions = 0;
      const failedKeys: string[] = [];
      // Reserve one candidate slot and, for batchSize >= 3, one diagnostic
      // slot before limiting pending-tombstone attempts. BatchSize 1 reclaims
      // a candidate, and batchSize 2 retries a pending tombstone.
      const diagnosticReserve = run.batchSize >= 3 ? 1 : 0;
      const pendingLimit = Math.max(
        0,
        run.batchSize - 1 - diagnosticReserve,
      );
      const pending = await this.store.listPendingTombstones(pendingLimit);
      for (const tombstone of pending) {
        await this.assertLease(run.id, leaseMs);
        const lock =
          this.store.acquireDeletionLock === undefined
            ? null
            : await this.store.acquireDeletionLock(tombstone.sandboxId);
        try {
          if (lock !== null && !(await lock.isAllowed(tombstone.blobId))) {
            await lock.markAttempt(tombstone.id);
            continue;
          }
          try {
            await this.blobs.remove(tombstone.storageKey);
          } catch {
            // One stuck file must not block the rest of the batch; it stays
            // pending and keeps its bytes counted. Rotate it behind untried
            // tombstones on the next run.
            if (lock === null) {
              await this.store.markTombstoneAttempt(tombstone.id);
            } else {
              await lock.markAttempt(tombstone.id);
            }
            failedDeletions += 1;
            failedKeys.push(tombstone.storageKey);
            continue;
          }
          // A database failure here must fail the run loudly, not be reported
          // as a tolerated unlink failure.
          if (lock === null) {
            await this.store.finalizeTombstone(tombstone.id);
          } else {
            await lock.finalizeTombstone(tombstone.id);
          }
          blobsDeleted += 1;
        } finally {
          await lock?.release();
        }
      }
      const remaining = Math.max(0, run.batchSize - pending.length);
      const candidateLimit =
        remaining === 0 ? 0 : Math.max(1, remaining - 1);
      const candidates =
        candidateLimit === 0
          ? []
          : await this.store.listExpiredBlobCandidates(
              cutoffs.rawBlobCutoff,
              candidateLimit,
            );
      for (const candidate of candidates) {
        await this.assertLease(run.id, leaseMs);
        const recorded = await this.store.recordTombstone(
          run.id,
          candidate,
          cutoffs.rawBlobCutoff,
        );
        // Eligibility is rechecked inside the tombstone transaction; a hold or
        // case link created after candidate selection must win over deletion.
        if (!recorded.eligible) {
          continue;
        }
        if (recorded.inserted) {
          tombstoned += 1;
        }
        if (recorded.tombstoneId === null) {
          continue;
        }
        const lock =
          this.store.acquireDeletionLock === undefined
            ? null
            : await this.store.acquireDeletionLock(candidate.sandboxId);
        try {
          if (lock !== null && !(await lock.isAllowed(candidate.blobId))) {
            await lock.markAttempt(recorded.tombstoneId);
            continue;
          }
          try {
            await this.blobs.remove(candidate.storageKey);
          } catch {
            if (lock === null) {
              await this.store.markTombstoneAttempt(recorded.tombstoneId);
            } else {
              await lock.markAttempt(recorded.tombstoneId);
            }
            failedDeletions += 1;
            failedKeys.push(candidate.storageKey);
            continue;
          }
          if (lock === null) {
            await this.store.finalizeTombstone(recorded.tombstoneId);
          } else {
            await lock.finalizeTombstone(recorded.tombstoneId);
          }
          blobsDeleted += 1;
        } finally {
          await lock?.release();
        }
      }
      const diagnosticLimit = Math.max(
        0,
        run.batchSize - pending.length - candidates.length,
      );
      const diagnosticsDeleted =
        diagnosticLimit === 0
          ? 0
          : await this.store.deleteExpiredDiagnostics(
              cutoffs.diagnosticCutoff,
              diagnosticLimit,
            );
      return await this.store.completeRun({
        id: run.id,
        ownerId: this.options.ownerId,
        candidates: pending.length + candidates.length,
        tombstoned,
        blobsDeleted,
        diagnosticsDeleted,
        receipt: {
          mode: 'execute',
          batchSize: run.batchSize,
          recoveredTombstones: pending.length,
          candidateBlobs: candidates.length,
          tombstones: tombstoned,
          blobsDeleted,
          failedDeletions,
          failedStorageKeys: failedKeys.slice(0, 10).join(','),
          diagnosticsDeleted,
          rawBlobCutoff: cutoffs.rawBlobCutoff,
          diagnosticCutoff: cutoffs.diagnosticCutoff,
        },
      });
    } catch (error) {
      await this.store.failRun(
        run.id,
        this.options.ownerId,
        error instanceof Error
          ? error.message.slice(0, 500)
          : 'The retention run failed',
      );
      return this.store.findRun(run.id);
    }
  }

  private async assertLease(runId: string, leaseMs: number): Promise<void> {
    const renewed = await this.store.renewLease(
      runId,
      this.options.ownerId,
      leaseMs,
    );
    if (!renewed) {
      throw new Error('The retention run lease was lost');
    }
  }
}
