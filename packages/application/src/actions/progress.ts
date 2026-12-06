import {
  ActionProposalProgressSchema,
  ROLE_VALUES,
  UuidSchema,
  type ActionProgressItem,
  type ActionProposalDetail,
  type ActionProposalProgress,
  type Role,
} from '@nexus/contracts';
import { SandboxUnavailableError } from '../cases/context.js';

export interface ActionProgressSnapshot {
  readonly sandboxId: string;
  readonly asOf: string;
  readonly detail: ActionProposalDetail;
  readonly filledRoles: readonly Role[];
  readonly approvalExpired: boolean;
  readonly items: readonly ActionProgressItem[];
}

/**
 * One consistent read resolves the active sandbox together with the proposal
 * detail, decisions, executions and receipts. The result discriminates a
 * missing sandbox pointer from an inactive sandbox and a missing proposal.
 */
export type ActionProgressReadResult =
  | { readonly status: 'ok'; readonly snapshot: ActionProgressSnapshot }
  | { readonly status: 'sandbox_unavailable' }
  | { readonly status: 'sandbox_inactive' }
  | { readonly status: 'not_found' };

export interface ActionProgressStore {
  readProgress(proposalId: string): Promise<ActionProgressReadResult>;
}

export class ActionProgressValidationError extends Error {
  constructor(message = 'Proposal id is invalid') {
    super(message);
    this.name = 'ActionProgressValidationError';
  }
}

export class ActionProgressNotFoundError extends Error {
  constructor(message = 'Proposal was not found in the active sandbox') {
    super(message);
    this.name = 'ActionProgressNotFoundError';
  }
}

function orderedRoles(values: readonly Role[]): Role[] {
  const seen = new Set<Role>();
  return ROLE_VALUES.filter((role) => {
    if (values.includes(role) && !seen.has(role)) {
      seen.add(role);
      return true;
    }
    return false;
  });
}

/**
 * Viewer-scoped, revision-specific approval and execution facts. This is
 * observational information only and never grants execution authority.
 */
export class ActionProgressService {
  constructor(private readonly store: ActionProgressStore) {}

  async get(proposalId: string): Promise<ActionProposalProgress> {
    if (!UuidSchema.safeParse(proposalId).success) {
      throw new ActionProgressValidationError();
    }
    const result = await this.store.readProgress(proposalId);
    if (result.status === 'sandbox_unavailable') {
      throw new SandboxUnavailableError();
    }
    if (result.status === 'sandbox_inactive' || result.status === 'not_found') {
      throw new ActionProgressNotFoundError();
    }
    const { snapshot } = result;
    const filledRoles = orderedRoles(snapshot.filledRoles);
    const missingRoles = orderedRoles(snapshot.detail.revision.requiredRoles)
      .filter((role) => !filledRoles.includes(role));
    return ActionProposalProgressSchema.parse({
      sandboxId: snapshot.sandboxId,
      asOf: snapshot.asOf,
      detail: snapshot.detail,
      filledRoles,
      missingRoles,
      approvalExpired: snapshot.approvalExpired,
      items: snapshot.items,
    });
  }
}
