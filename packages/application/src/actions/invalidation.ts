import type { ActionPlanItem, EntityRef } from '@nexus/contracts';
import { enterpriseReferencesForPayload } from '@nexus/domain/policies/action-validation';

export interface OpenProposalRevision {
  readonly proposalId: string;
  readonly revisionId: string;
  readonly revisionNumber: number;
  readonly planHash: string;
  readonly items: readonly ActionPlanItem[];
}

export interface ExpireProposalRevisionInput {
  readonly sandboxId: string;
  readonly proposalId: string;
  readonly revisionId: string;
  readonly entityRef: EntityRef;
  readonly changedFields: readonly string[];
  readonly originatingRevisionId: string | null;
  readonly origin?: {
    readonly itemId?: string;
    readonly receiptKey?: string;
  };
  readonly requestId: string;
  readonly correlationId: string;
}

export interface ProposalInvalidationStore {
  listOpenProposalRevisions(sandboxId: string): Promise<OpenProposalRevision[]>;
  expireProposalRevision(input: ExpireProposalRevisionInput): Promise<boolean>;
  hasProvenOwnExecution?(input: {
    readonly sandboxId: string;
    readonly actionRevisionId: string;
    readonly entityRef: EntityRef;
    readonly originatingRevisionId: string | null;
    readonly itemId?: string;
    readonly receiptKey?: string;
  }): Promise<boolean>;
  /**
   * Tri-state local proof for a matching originating attempt. `pending` means
   * the attempt exists but its receipt has not been persisted yet; the
   * invalidation decision must wait for receipt reconciliation.
   */
  ownExecutionState?(input: {
    readonly sandboxId: string;
    readonly actionRevisionId: string;
    readonly originatingRevisionId: string | null;
    readonly itemId?: string;
    readonly receiptKey?: string;
  }): Promise<'none' | 'pending' | 'succeeded'>;
}

export interface InvalidateProposalsInput {
  readonly sandboxId: string;
  readonly entityRef: EntityRef;
  readonly changedFields: readonly string[];
  readonly originatingRevisionId: string | null;
  readonly origin?: {
    readonly itemId?: string;
    readonly receiptKey?: string;
  };
  readonly requestId: string;
  readonly correlationId: string;
}

export interface InvalidationResult {
  readonly expiredProposalIds: string[];
  /** True when an own receipt is still uncertain and the event must retry. */
  readonly deferred: boolean;
}

export async function invalidateAffectedProposals(
  store: ProposalInvalidationStore,
  input: InvalidateProposalsInput,
): Promise<InvalidationResult> {
  const open = await store.listOpenProposalRevisions(input.sandboxId);
  const affected = open.filter((revision) =>
    revisionUsesEntity(revision.items, input.entityRef),
  );
  const proven: typeof affected = [];
  let deferred = false;
  for (const revision of affected) {
    const originMatches =
      input.originatingRevisionId === revision.revisionId &&
      input.origin !== undefined &&
      input.origin.itemId !== undefined &&
      input.origin.receiptKey !== undefined;
    let ownState: 'none' | 'pending' | 'succeeded' = 'none';
    if (originMatches && store.ownExecutionState !== undefined) {
      ownState = await store.ownExecutionState({
        sandboxId: input.sandboxId,
        actionRevisionId: revision.revisionId,
        originatingRevisionId: input.originatingRevisionId,
        ...(input.origin?.itemId === undefined
          ? {}
          : { itemId: input.origin.itemId }),
        ...(input.origin?.receiptKey === undefined
          ? {}
          : { receiptKey: input.origin.receiptKey }),
      });
    } else if (
      originMatches &&
      store.hasProvenOwnExecution !== undefined &&
      (await store.hasProvenOwnExecution({
        sandboxId: input.sandboxId,
        actionRevisionId: revision.revisionId,
        entityRef: input.entityRef,
        originatingRevisionId: input.originatingRevisionId,
        ...(input.origin?.itemId === undefined
          ? {}
          : { itemId: input.origin.itemId }),
        ...(input.origin?.receiptKey === undefined
          ? {}
          : { receiptKey: input.origin.receiptKey }),
      }))
    ) {
      ownState = 'succeeded';
    }
    if (ownState === 'succeeded') {
      continue;
    }
    if (ownState === 'pending') {
      // The simulator event may arrive before the HTTP response is stored.
      // Keep the originating revision blocked and retry this event until the
      // receipt reconciler can prove or reject the attempt.
      deferred = true;
      continue;
    }
    proven.push(revision);
  }
  const expiredProposalIds: string[] = [];
  for (const revision of proven) {
    const expired = await store.expireProposalRevision({
      sandboxId: input.sandboxId,
      proposalId: revision.proposalId,
      revisionId: revision.revisionId,
      entityRef: input.entityRef,
      changedFields: input.changedFields,
      originatingRevisionId: input.originatingRevisionId,
      requestId: input.requestId,
      correlationId: input.correlationId,
    });
    if (expired) {
      expiredProposalIds.push(revision.proposalId);
    }
  }
  return { expiredProposalIds, deferred };
}

export function revisionUsesEntity(
  items: readonly ActionPlanItem[],
  entityRef: EntityRef,
): boolean {
  for (const item of items) {
    if (sameRef(item.target, entityRef)) {
      return true;
    }
    if (item.baseExpectedVersions.some((ref) => sameRef(ref, entityRef))) {
      return true;
    }
    if (payloadRefs(item).some((ref) => sameRef(ref, entityRef))) {
      return true;
    }
  }
  return false;
}

function sameRef(left: EntityRef, right: EntityRef): boolean {
  return (
    left.system === right.system &&
    left.type === right.type &&
    left.id === right.id
  );
}

function payloadRefs(item: ActionPlanItem): EntityRef[] {
  if (item.payload.kind === 'case.add_internal_note') {
    return [
      {
        system: 'nexus',
        type: 'case',
        id: item.payload.caseId,
        version: 0,
      },
    ];
  }
  return enterpriseReferencesForPayload(item.payload).map((ref) => ({
    system: 'enterprise',
    type: ref.type,
    id: ref.id,
    version: 0,
  }));
}
