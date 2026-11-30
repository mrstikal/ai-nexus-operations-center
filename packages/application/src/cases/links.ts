import type { CustomerDependency } from '@nexus/contracts';

/**
 * Scenario-C linked-case identity. F43 creates exactly one ordinary A/B child
 * for the stable `(root_case_id, child_type, entity_ref)` tuple and links an
 * existing compatible active child instead of duplicating it.
 */
export type LinkedChildType = 'A' | 'B';

export interface LinkedEntityRef {
  readonly system: 'enterprise';
  readonly type: string;
  readonly id: string;
}

export const LINKED_CHILD_SCENARIO: Readonly<
  Record<LinkedChildType, 'supply' | 'reconciliation'>
> = {
  A: 'supply',
  B: 'reconciliation',
};

export const LINKED_CHILD_LINK_TYPE: Readonly<Record<LinkedChildType, string>> = {
  A: 'dependency_child_supply',
  B: 'dependency_child_reconciliation',
};

export const LINKED_ROOT_LINK_TYPE = 'dependency_root';

export interface LinkedChildIntake {
  readonly title: string;
  readonly summary: string;
  readonly scenario: 'supply' | 'reconciliation';
  readonly sourceIdentity: string;
}

export function linkedChildIdentity(input: {
  readonly rootCaseId: string;
  readonly childType: LinkedChildType;
  readonly entityRef: LinkedEntityRef;
}): string {
  return `linked:${input.rootCaseId}:${input.childType}:${input.entityRef.system}:${input.entityRef.type}:${input.entityRef.id}`;
}

/**
 * Ordinary A/B intake shape for the exact proposed child. The title/summary
 * come from the F41 `dependency_required` proposal; nothing is fabricated.
 */
export function linkedChildIntake(input: {
  readonly rootCaseId: string;
  readonly childType: LinkedChildType;
  readonly entityRef: LinkedEntityRef;
  readonly dependency: CustomerDependency;
}): LinkedChildIntake {
  const guidance =
    'An operator must attach the matching invoice/purchase-order or supplier notice document to this linked case so the A/B workflow can produce its report; the parent resumes only on the child terminal event.';
  const summary = input.dependency.proposedIntake.summary.slice(0, 4800);
  return {
    title: input.dependency.proposedIntake.title.slice(0, 200),
    summary: `${summary} ${guidance}`.slice(0, 5000),
    scenario: LINKED_CHILD_SCENARIO[input.childType],
    sourceIdentity: linkedChildIdentity(input),
  };
}

export function linkedChildEscalationReason(
  status: string,
  childCaseId: string,
): string {
  return `Linked ${status} case ${childCaseId} closed without sufficient supporting evidence; an operator must resolve the parent request explicitly.`.slice(
    0,
    500,
  );
}
