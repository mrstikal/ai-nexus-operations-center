import type { CustomerDependency } from '@nexus/contracts';
import {
  linkedChildEscalationReason,
  linkedChildIntake,
  type LinkedChildIntake,
  type LinkedChildType,
  type LinkedEntityRef,
} from '../../cases/links.js';

export interface LinkedChildRecord {
  readonly caseId: string;
  readonly status: string;
  readonly version: number;
  readonly triggerEventId: string | null;
}

export interface LinkedCaseStore {
  /** Latest child matching the exact (root, child type, entity ref) key. */
  findLatestLinkedChild(input: {
    readonly sandboxId: string;
    readonly rootCaseId: string;
    readonly childType: LinkedChildType;
    readonly entityRef: LinkedEntityRef;
  }): Promise<LinkedChildRecord | null>;
  /**
   * Serialized create-or-reuse of the child case plus its root/type/entity
   * links and its ordinary `nexus.case.created.v1` outbox event.
   */
  createLinkedChild(input: {
    readonly sandboxId: string;
    readonly rootCaseId: string;
    readonly parentRunId: string;
    readonly childType: LinkedChildType;
    readonly entityRef: LinkedEntityRef;
    readonly dependency: CustomerDependency;
    readonly intake: LinkedChildIntake;
    readonly correlationId: string;
    readonly requestId: string;
  }): Promise<LinkedChildRecord>;
  findChildTriggerEvent(
    sandboxId: string,
    caseId: string,
  ): Promise<string | null>;
  /** True when this case already waits as a child, so a further link is depth two. */
  isDepthBlocked(sandboxId: string, caseId: string): Promise<boolean>;
}

export type LinkedChildEnsureResult =
  | {
      readonly kind: 'active';
      readonly childCaseId: string;
      readonly childTriggerEventId: string;
      readonly reused: boolean;
    }
  | {
      readonly kind: 'closed';
      readonly childCaseId: string;
      readonly status: string;
    }
  | { readonly kind: 'pending' }
  | { readonly kind: 'depth_exceeded' };

export interface CustomerLinkedCasePort {
  ensureChild(input: {
    readonly sandboxId: string;
    readonly rootCaseId: string;
    readonly parentRunId: string;
    readonly childType: LinkedChildType;
    readonly entityRef: LinkedEntityRef;
    readonly dependency: CustomerDependency;
    readonly correlationId: string;
    readonly requestId: string;
  }): Promise<LinkedChildEnsureResult>;
}

const TERMINAL_STATUSES = new Set(['resolved', 'escalated', 'cancelled']);

/**
 * Durable linked-case coordination for scenario C. The port creates/reuses at
 * most one ordinary A/B child per stable key, waits a bounded time for the
 * child's workflow run to be scheduled, and returns an explicit escalation
 * when the child is already closed. It never fabricates a child result and
 * never touches a shared child on parent cancellation.
 */
export class LinkedCaseCoordinator implements CustomerLinkedCasePort {
  readonly #store: LinkedCaseStore;
  readonly #pollAttempts: number;
  readonly #pollMs: number;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(
    store: LinkedCaseStore,
    options: {
      readonly pollAttempts?: number;
      readonly pollMs?: number;
      readonly sleep?: (ms: number) => Promise<void>;
    } = {},
  ) {
    this.#store = store;
    this.#pollAttempts = options.pollAttempts ?? 20;
    this.#pollMs = options.pollMs ?? 250;
    this.#sleep =
      options.sleep ??
      ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  }

  async ensureChild(input: {
    readonly sandboxId: string;
    readonly rootCaseId: string;
    readonly parentRunId: string;
    readonly childType: LinkedChildType;
    readonly entityRef: LinkedEntityRef;
    readonly dependency: CustomerDependency;
    readonly correlationId: string;
    readonly requestId: string;
  }): Promise<LinkedChildEnsureResult> {
    if (await this.#store.isDepthBlocked(input.sandboxId, input.rootCaseId)) {
      return { kind: 'depth_exceeded' };
    }
    let record = await this.#store.findLatestLinkedChild({
      sandboxId: input.sandboxId,
      rootCaseId: input.rootCaseId,
      childType: input.childType,
      entityRef: input.entityRef,
    });
    const reused = record !== null;
    if (record === null) {
      // Verify the proposal's scenario matches the child type before creating a
      // case under that key.
      const expected = input.childType === 'A' ? 'supply' : 'reconciliation';
      if (input.dependency.proposedIntake.scenario !== expected) {
        return { kind: 'depth_exceeded' };
      }
      record = await this.#store.createLinkedChild({
        ...input,
        intake: linkedChildIntake(input),
      });
    }
    if (TERMINAL_STATUSES.has(record.status)) {
      return {
        kind: 'closed',
        childCaseId: record.caseId,
        status: record.status,
      };
    }
    const triggerEventId =
      record.triggerEventId ??
      (await this.#pollForTrigger(input.sandboxId, record.caseId));
    if (triggerEventId === null) {
      return { kind: 'pending' };
    }
    return {
      kind: 'active',
      childCaseId: record.caseId,
      childTriggerEventId: triggerEventId,
      reused,
    };
  }

  async #pollForTrigger(
    sandboxId: string,
    caseId: string,
  ): Promise<string | null> {
    for (let attempt = 0; attempt < this.#pollAttempts; attempt += 1) {
      const trigger = await this.#store.findChildTriggerEvent(sandboxId, caseId);
      if (trigger !== null) {
        return trigger;
      }
      await this.#sleep(this.#pollMs);
    }
    return null;
  }
}

export { linkedChildEscalationReason };
