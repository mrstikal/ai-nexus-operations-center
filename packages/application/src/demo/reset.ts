import { randomUUID } from 'node:crypto';
import {
  nextSandboxResetStep,
  SandboxResetBlockedError,
  SandboxResetNotFoundError,
  SandboxResetValidationError,
  UuidSchema,
  type EnterpriseSandboxLifecycleReceipt,
  type JsonValue,
  type SandboxReset,
  type SandboxResetStepName,
} from '@nexus/contracts';
import { canonicalJsonSha256 } from '@nexus/domain/canonical-json';
import type { HistoricalCaseRecord } from '../memory/historical.js';

export type SandboxResetStep = SandboxResetStepName;

export interface SandboxResetActiveSandbox {
  readonly id: string;
  readonly name: string;
  readonly businessEffectiveAt: string;
}

export interface SandboxResetRequestInput {
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly requestedBy: string;
  readonly reason: string;
}

export interface SandboxResetStore {
  requestReset(input: SandboxResetRequestInput): Promise<SandboxReset>;
  findById(id: string): Promise<SandboxReset | null>;
  findLatest(): Promise<SandboxReset | null>;
  resumeBlocked(id: string): Promise<SandboxReset>;
  claimNext(ownerId: string, leaseMs: number): Promise<SandboxReset | null>;
  renewLease(id: string, ownerId: string, leaseMs: number): Promise<boolean>;
  completeStep(input: {
    readonly resetId: string;
    readonly step: SandboxResetStep;
    readonly expectedPriorState: string;
    readonly receipt: JsonValue;
  }): Promise<SandboxReset>;
  block(input: {
    readonly resetId: string;
    readonly step: SandboxResetStep;
    readonly code: string;
    readonly detail: string;
  }): Promise<void>;
  activeSandbox(): Promise<SandboxResetActiveSandbox | null>;
  sandboxBusinessEffectiveAt(sandboxId: string): Promise<string | null>;
  enterMaintenance(resetId: string): Promise<{ readonly enabledBefore: boolean }>;
  listNonTerminalRunIds(sandboxId: string): Promise<readonly string[]>;
  countUnresolvedExecutions(sandboxId: string): Promise<number>;
  assignTargets(input: {
    readonly resetId: string;
    readonly targetSandboxId: string;
    readonly targetEnterpriseSandboxId: string;
  }): Promise<void>;
  seedNexusSandbox(input: {
    readonly resetId: string;
    readonly sandboxId: string;
    readonly name: string;
    readonly businessEffectiveAt: string;
  }): Promise<{ readonly inserted: boolean }>;
  seedHistoricalCases(
    sandboxId: string,
    cases: readonly HistoricalCaseRecord[],
  ): Promise<{ readonly inserted: number; readonly existing: number }>;
  switchSandbox(input: {
    readonly resetId: string;
    readonly sourceSandboxId: string;
    readonly targetSandboxId: string;
  }): Promise<{ readonly changed: boolean }>;
}

export type SandboxLifecycleReceipt = EnterpriseSandboxLifecycleReceipt;

export interface SandboxLifecyclePort {
  freeze(sandboxId: string): Promise<SandboxLifecycleReceipt>;
  seed(input: {
    readonly sandboxId: string;
    readonly name: string;
    readonly businessEffectiveAt: string;
  }): Promise<SandboxLifecycleReceipt>;
  activate(sandboxId: string): Promise<SandboxLifecycleReceipt>;
  retire(sandboxId: string): Promise<SandboxLifecycleReceipt>;
}

export interface SandboxResetRunPort {
  cancelNonTerminal(sandboxId: string): Promise<{
    readonly cancelled: number;
    readonly remaining: number;
  }>;
}

export interface SandboxResetReconcilePort {
  processOnce(): Promise<unknown>;
}

export {
  SandboxResetBlockedError,
  SandboxResetConflictError,
  SandboxResetIdempotencyMismatchError,
  SandboxResetNotFoundError,
  SandboxResetValidationError,
} from '@nexus/contracts';

export class SandboxResetUnavailableError extends Error {
  constructor(message = 'No active sandbox is available for reset') {
    super(message);
    this.name = 'SandboxResetUnavailableError';
  }
}

export function nextResetStep(step: SandboxResetStep): SandboxResetStep | null {
  return nextSandboxResetStep(step);
}

export class DemoResetService {
  constructor(private readonly store: SandboxResetStore) {}

  async request(input: {
    readonly idempotencyKey: string;
    readonly requestedBy: string;
    readonly reason: string;
  }): Promise<SandboxReset> {
    const key = UuidSchema.safeParse(input.idempotencyKey);
    if (!key.success) {
      throw new SandboxResetValidationError('A UUID Idempotency-Key header is required');
    }
    const reason = input.reason.trim();
    if (reason === '' || reason.length > 500) {
      throw new SandboxResetValidationError('A bounded reset reason is required');
    }
    if (input.requestedBy.trim() === '') {
      throw new SandboxResetValidationError('The requesting actor is required');
    }
    return this.store.requestReset({
      idempotencyKey: key.data,
      requestHash: canonicalJsonSha256({
        kind: 'demo.sandbox-reset.v1',
        requestedBy: input.requestedBy,
        reason,
      }),
      requestedBy: input.requestedBy,
      reason,
    });
  }

  async get(resetId: string): Promise<SandboxReset> {
    if (!UuidSchema.safeParse(resetId).success) {
      throw new SandboxResetNotFoundError();
    }
    const reset = await this.store.findById(resetId);
    if (!reset) {
      throw new SandboxResetNotFoundError();
    }
    return reset;
  }

  async latest(): Promise<SandboxReset | null> {
    return this.store.findLatest();
  }

  async resume(resetId: string): Promise<SandboxReset> {
    if (!UuidSchema.safeParse(resetId).success) {
      throw new SandboxResetNotFoundError();
    }
    return this.store.resumeBlocked(resetId);
  }
}

interface StepOutcome {
  readonly expectedPriorState: string;
  readonly receipt: JsonValue;
}

export interface DemoResetRunnerOptions {
  readonly ownerId: string;
  readonly leaseMs?: number;
  /** Test/forensics hook: stop after a persisted step to prove resume. */
  readonly stopAfterStep?: SandboxResetStep | undefined;
  readonly loadHistoricalCases: () => Promise<readonly HistoricalCaseRecord[]>;
}

/**
 * The reset saga runs in the worker only. Each step is idempotent, writes a
 * persisted receipt, and leaves a resumable row when the process dies.
 */
export class DemoResetRunner {
  constructor(
    private readonly store: SandboxResetStore,
    private readonly lifecycle: SandboxLifecyclePort,
    private readonly runs: SandboxResetRunPort,
    private readonly reconcile: SandboxResetReconcilePort,
    private readonly options: DemoResetRunnerOptions,
  ) {}

  async processOnce(): Promise<SandboxReset | null> {
    const leaseMs = this.options.leaseMs ?? 30_000;
    const claimed = await this.store.claimNext(this.options.ownerId, leaseMs);
    if (!claimed) {
      return null;
    }
    let reset = claimed;
    let step: SandboxResetStep = claimed.step;
    try {
      for (;;) {
        const outcome = await this.executeStep(reset, step);
        reset = await this.store.completeStep({
          resetId: reset.id,
          step,
          expectedPriorState: outcome.expectedPriorState,
          receipt: outcome.receipt,
        });
        if (reset.state === 'completed') {
          return reset;
        }
        if (this.options.stopAfterStep === step) {
          return reset;
        }
        const next = nextResetStep(step);
        if (next === null) {
          return reset;
        }
        step = next;
        await this.store.renewLease(reset.id, this.options.ownerId, leaseMs);
      }
    } catch (error) {
      if (error instanceof SandboxResetBlockedError) {
        await this.store.block({
          resetId: reset.id,
          step,
          code: error.code,
          detail: error.message,
        });
        return this.store.findById(reset.id);
      }
      await this.store.block({
        resetId: reset.id,
        step,
        code: 'RESET_FAILED',
        detail:
          error instanceof Error
            ? error.message.slice(0, 500)
            : 'The sandbox reset failed unexpectedly',
      });
      return this.store.findById(reset.id);
    }
  }

  private async executeStep(
    reset: SandboxReset,
    step: SandboxResetStep,
  ): Promise<StepOutcome> {
    switch (step) {
      case 'maintenance': {
        const result = await this.store.enterMaintenance(reset.id);
        return {
          expectedPriorState: 'maintenance disabled',
          receipt: {
            enabledBefore: result.enabledBefore,
            enabledAfter: true,
            resetId: reset.id,
          },
        };
      }
      case 'drain_runs': {
        const drained = await this.runs.cancelNonTerminal(reset.sourceSandboxId);
        if (drained.remaining > 0) {
          throw new SandboxResetBlockedError(
            'RUNS_NOT_DRAINED',
            `${drained.remaining} workflow run(s) are still non-terminal`,
          );
        }
        return {
          expectedPriorState: 'finite non-terminal runs cancelled',
          receipt: { cancelled: drained.cancelled, remaining: drained.remaining },
        };
      }
      case 'freeze_simulator': {
        const receipt = await this.lifecycle.freeze(reset.sourceSandboxId);
        if (receipt.status !== 'frozen') {
          throw new SandboxResetBlockedError(
            'FREEZE_NOT_CONFIRMED',
            'The old enterprise sandbox did not report a frozen state',
          );
        }
        return {
          expectedPriorState: 'old simulator sandbox active',
          receipt: {
            sandboxId: receipt.sandboxId,
            priorStatus: receipt.priorStatus,
            status: receipt.status,
            changed: receipt.changed,
          },
        };
      }
      case 'reconcile_receipts': {
        await this.reconcile.processOnce();
        const unresolved = await this.store.countUnresolvedExecutions(
          reset.sourceSandboxId,
        );
        if (unresolved > 0) {
          throw new SandboxResetBlockedError(
            'UNKNOWN_EFFECTS',
            `${unresolved} execution(s) remain in flight or unknown; the old sandbox stays frozen`,
          );
        }
        return {
          expectedPriorState: 'no in-flight or unknown executions',
          receipt: { unresolvedBefore: unresolved, unresolvedAfter: 0 },
        };
      }
      case 'seed_generation': {
        const target = await this.ensureTargets(reset);
        const businessEffectiveAt =
          (await this.store.sandboxBusinessEffectiveAt(reset.sourceSandboxId)) ??
          reset.createdAt;
        const enterpriseSeed = await this.lifecycle.seed({
          sandboxId: target.enterpriseSandboxId,
          name: `Northstar generation ${target.enterpriseSandboxId.slice(0, 8)}`,
          businessEffectiveAt,
        });
        const nexusSeed = await this.store.seedNexusSandbox({
          resetId: reset.id,
          sandboxId: target.sandboxId,
          name: `Northstar Commerce generation ${target.sandboxId.slice(0, 8)}`,
          businessEffectiveAt,
        });
        const historicalCases = await this.options.loadHistoricalCases();
        const history = await this.store.seedHistoricalCases(
          target.sandboxId,
          historicalCases,
        );
        return {
          expectedPriorState: 'target generation absent or inert',
          receipt: {
            nexusSandboxId: target.sandboxId,
            enterpriseSandboxId: target.enterpriseSandboxId,
            nexusInserted: nexusSeed.inserted,
            enterprisePriorStatus: enterpriseSeed.priorStatus,
            historicalInserted: history.inserted,
            historicalExisting: history.existing,
          },
        };
      }
      case 'activate_simulator': {
        const target = await this.ensureTargets(reset);
        const receipt = await this.lifecycle.activate(target.enterpriseSandboxId);
        if (receipt.status !== 'active') {
          throw new SandboxResetBlockedError(
            'ACTIVATION_NOT_CONFIRMED',
            'The new enterprise sandbox did not report an active state',
          );
        }
        return {
          expectedPriorState: 'new simulator sandbox inactive',
          receipt: {
            sandboxId: receipt.sandboxId,
            priorStatus: receipt.priorStatus,
            status: receipt.status,
            changed: receipt.changed,
          },
        };
      }
      case 'switch_nexus': {
        const target = await this.ensureTargets(reset);
        const result = await this.store.switchSandbox({
          resetId: reset.id,
          sourceSandboxId: reset.sourceSandboxId,
          targetSandboxId: target.sandboxId,
        });
        return {
          expectedPriorState: 'old nexus sandbox active and maintenance enabled',
          receipt: {
            sourceSandboxId: reset.sourceSandboxId,
            targetSandboxId: target.sandboxId,
            changed: result.changed,
            maintenance: false,
          },
        };
      }
      case 'retire_old': {
        const receipt = await this.lifecycle.retire(reset.sourceSandboxId);
        if (receipt.status !== 'retired') {
          throw new SandboxResetBlockedError(
            'RETIRE_NOT_CONFIRMED',
            'The old enterprise sandbox did not report a retired state',
          );
        }
        return {
          expectedPriorState: 'old simulator sandbox frozen or active',
          receipt: {
            sandboxId: receipt.sandboxId,
            priorStatus: receipt.priorStatus,
            status: receipt.status,
            changed: receipt.changed,
          },
        };
      }
      default:
        throw new SandboxResetBlockedError(
          'UNKNOWN_STEP',
          `Unknown sandbox reset step ${String(step)}`,
        );
    }
  }

  private async ensureTargets(
    reset: SandboxReset,
  ): Promise<{ sandboxId: string; enterpriseSandboxId: string }> {
    const missing = !reset.targetSandboxId || !reset.targetEnterpriseSandboxId;
    // Nexus and enterprise generations share one sandbox id, matching the
    // initial F07/F36 seed convention, so the next reset can resolve both.
    const sandboxId =
      reset.targetSandboxId ?? reset.targetEnterpriseSandboxId ?? randomUUID();
    const enterpriseSandboxId = sandboxId;
    if (missing) {
      await this.store.assignTargets({
        resetId: reset.id,
        targetSandboxId: sandboxId,
        targetEnterpriseSandboxId: enterpriseSandboxId,
      });
    }
    return { sandboxId, enterpriseSandboxId };
  }
}
