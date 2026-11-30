import type { UiAction } from '@nexus/contracts';

/**
 * Host context for resolving a descriptor action. Only the current case is
 * supplied; a descriptor can never contribute a URL, host or protocol.
 */
export interface DescriptorActionContext {
  readonly caseId: string | null;
}

export const APPROVAL_CENTER_HREF = '/approvals';

/**
 * Maps the closed UiAction set to a fixed server route. Unknown kinds are
 * rejected by the contract before they reach this helper, and the helper never
 * accepts a caller-provided URL. `request_clarification` and `cancel_run` are
 * host callbacks, not navigations, and therefore have no href.
 */
export function descriptorActionHref(
  action: UiAction,
  context: DescriptorActionContext,
): string | null {
  switch (action.action) {
    case 'open_case':
      return `/cases/${action.targetId}`;
    case 'open_evidence':
      return context.caseId === null
        ? null
        : `/cases/${context.caseId}?evidence=${action.targetId}`;
    case 'approve':
    case 'reject':
      // The real approval screen owns role checks, revision checks and the
      // decision. A descriptor never approves from generated content.
      return APPROVAL_CENTER_HREF;
    case 'request_clarification':
    case 'cancel_run':
      return null;
    default:
      return null;
  }
}

export function descriptorActionLabel(action: UiAction): string {
  switch (action.action) {
    case 'open_case':
      return 'Open case';
    case 'open_evidence':
      return 'Open evidence';
    case 'approve':
    case 'reject':
      return 'Open the approval center';
    case 'request_clarification':
      return 'Request clarification';
    case 'cancel_run':
      return 'Cancel run';
    default:
      return 'Unavailable action';
  }
}
