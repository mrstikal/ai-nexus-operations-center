import type {
  ActionProposalDetail,
  ActionProposalStatus,
  CaseDetail,
  CustomerTemplateId,
  DemoCatalogScenario,
  DemoTour,
  SandboxSummary,
} from '@nexus/contracts';
import { CustomerTemplateIdSchema } from '@nexus/contracts';
import {
  emptyTourBindings,
  type DemoTourBindings,
} from '@tour/tour-storage';

/** The validated catalog facts a binding may read; never a private snapshot. */
export interface TourCatalogView {
  readonly sandbox: SandboxSummary | null;
  readonly scenarios: readonly DemoCatalogScenario[];
}

/**
 * Binding rules for the demo tour player. All server facts arrive through
 * injectable readers; this module never fetches, writes storage or decides
 * business outcomes. A binding is a validated record identity, never a claim
 * that the bound work succeeded.
 */

export function tourBindingsAreCompatible(
  tour: DemoTour,
  bindings: DemoTourBindings,
): boolean {
  if (tour.binding.kind === 'none') {
    return Object.values(bindings).every((value) => value === null);
  }
  if (tour.binding.kind === 'launch') {
    if (bindings.customerTemplateId !== null) {
      return false;
    }
    const hasLaunchRecords =
      bindings.launchId !== null ||
      bindings.caseId !== null ||
      bindings.documentId !== null ||
      bindings.runId !== null;
    if (hasLaunchRecords) {
      return (
        bindings.scenarioId === tour.binding.scenarioId &&
        bindings.launchId !== null &&
        bindings.caseId !== null &&
        bindings.documentId !== null
      );
    }
    return (
      bindings.scenarioId === null &&
      bindings.proposalId === null &&
      bindings.actionRevisionId === null
    );
  }
  if (
    bindings.scenarioId !== null ||
    bindings.launchId !== null ||
    bindings.documentId !== null
  ) {
    return false;
  }
  if (
    bindings.customerTemplateId !== null &&
    !tour.binding.customerTemplateIds.includes(bindings.customerTemplateId)
  ) {
    return false;
  }
  if (bindings.caseId === null) {
    return (
      bindings.runId === null &&
      bindings.proposalId === null &&
      bindings.actionRevisionId === null
    );
  }
  return true;
}

export type TourLaunchBindingResult =
  | { readonly kind: 'bound'; readonly bindings: DemoTourBindings }
  | { readonly kind: 'waiting'; readonly reason: string }
  | { readonly kind: 'rejected'; readonly reason: string };

function findScenario(
  catalog: TourCatalogView,
  scenarioId: string,
): DemoCatalogScenario | null {
  return catalog.scenarios.find((scenario) => scenario.id === scenarioId) ?? null;
}

/**
 * A/B binding: the catalog sandbox must match the shell and the scenario's
 * latestLaunch must belong to the tour's exact scenario. A null runId only
 * means event intake has not scheduled the run yet.
 */
export function captureLaunchBinding(input: {
  readonly tour: DemoTour;
  readonly catalog: TourCatalogView | null;
  readonly sandboxId: string;
  readonly current: DemoTourBindings;
}): TourLaunchBindingResult {
  if (input.tour.binding.kind !== 'launch') {
    return { kind: 'rejected', reason: 'This tour does not use a demo launch.' };
  }
  if (input.catalog === null) {
    return { kind: 'waiting', reason: 'The demo catalog is not available yet.' };
  }
  if (input.catalog.sandbox?.id !== input.sandboxId) {
    return {
      kind: 'waiting',
      reason: 'The demo catalog belongs to a different sandbox.',
    };
  }
  const scenario = findScenario(input.catalog, input.tour.binding.scenarioId);
  if (scenario === null) {
    return {
      kind: 'rejected',
      reason: 'The tour scenario is not registered in the demo catalog.',
    };
  }
  const launch = scenario.latestLaunch;
  if (launch === null) {
    return { kind: 'waiting', reason: 'This tour scenario has not been launched yet.' };
  }
  const sameCase = input.current.caseId === launch.caseId;
  return {
    kind: 'bound',
    bindings: {
      ...emptyTourBindings(),
      scenarioId: scenario.id,
      launchId: launch.launchId,
      caseId: launch.caseId,
      documentId: launch.documentId,
      runId: launch.runId,
      proposalId: sameCase ? input.current.proposalId : null,
      actionRevisionId: sameCase ? input.current.actionRevisionId : null,
      customerTemplateId: null,
    },
  };
}

/**
 * Restart keeps record identities only for a revalidated launch of the same
 * sandbox and launch id. Visit/manual completion and derived proposal/
 * revision identities are cleared. Customer tours rebind explicitly.
 */
export function restartTourBindings(input: {
  readonly tour: DemoTour;
  readonly catalog: TourCatalogView | null;
  readonly sandboxId: string;
  readonly current: DemoTourBindings;
}): { readonly bindings: DemoTourBindings; readonly preserved: boolean } {
  if (input.tour.binding.kind !== 'launch') {
    return { bindings: emptyTourBindings(), preserved: false };
  }
  const captured = captureLaunchBinding(input);
  if (captured.kind !== 'bound' || captured.bindings.launchId !== input.current.launchId) {
    return { bindings: emptyTourBindings(), preserved: false };
  }
  return {
    bindings: {
      ...emptyTourBindings(),
      scenarioId: captured.bindings.scenarioId,
      launchId: captured.bindings.launchId,
      caseId: captured.bindings.caseId,
      documentId: captured.bindings.documentId,
      runId: captured.bindings.runId,
    },
    preserved: true,
  };
}

export interface TourCustomerRun {
  readonly runId: string;
  readonly definitionName: string;
}

export interface TourCustomerReader {
  readonly readCase: (caseId: string) => Promise<CaseDetail | null>;
  readonly readCaseRun: (caseId: string) => Promise<TourCustomerRun | null>;
}

export type CustomerCaseBindingResult =
  | { readonly kind: 'bound'; readonly bindings: DemoTourBindings }
  | { readonly kind: 'waiting'; readonly reason: string }
  | { readonly kind: 'rejected'; readonly reason: string }
  | { readonly kind: 'ignored'; readonly reason: string };

async function validateCustomerCase(input: {
  readonly tour: DemoTour;
  readonly sandboxId: string;
  readonly caseId: string;
  readonly customerTemplateId: CustomerTemplateId | null;
  readonly current: DemoTourBindings;
  readonly reader: TourCustomerReader;
}): Promise<CustomerCaseBindingResult> {
  if (input.tour.binding.kind !== 'customer_case') {
    return { kind: 'ignored', reason: 'This tour does not bind a customer case.' };
  }
  if (
    input.customerTemplateId !== null &&
    !input.tour.binding.customerTemplateIds.includes(input.customerTemplateId)
  ) {
    return {
      kind: 'ignored',
      reason: 'The customer template is not part of this tour.',
    };
  }
  let caseDetail: CaseDetail | null;
  let run: TourCustomerRun | null;
  try {
    caseDetail = await input.reader.readCase(input.caseId);
    run = caseDetail === null ? null : await input.reader.readCaseRun(input.caseId);
  } catch {
    return {
      kind: 'waiting',
      reason: 'The customer case could not be validated yet.',
    };
  }
  if (caseDetail === null) {
    return { kind: 'waiting', reason: 'The customer case is not available yet.' };
  }
  if (caseDetail.id !== input.caseId || caseDetail.sandboxId !== input.sandboxId) {
    return {
      kind: 'rejected',
      reason: 'The case does not belong to the active sandbox.',
    };
  }
  if (run === null) {
    return {
      kind: 'waiting',
      reason: 'The customer workflow has not scheduled a run yet.',
    };
  }
  if (run.definitionName !== 'customer-v1') {
    return {
      kind: 'rejected',
      reason: 'The case is not a customer-v1 workflow.',
    };
  }
  const sameCase = input.current.caseId === input.caseId;
  return {
    kind: 'bound',
    bindings: {
      ...emptyTourBindings(),
      caseId: input.caseId,
      runId: run.runId,
      proposalId: sameCase ? input.current.proposalId : null,
      actionRevisionId: sameCase ? input.current.actionRevisionId : null,
      customerTemplateId: input.customerTemplateId ?? input.current.customerTemplateId,
    },
  };
}

/**
 * Automatic C capture happens only from a tour-navigation candidate that
 * carries a validated selector and cannot overwrite an existing binding.
 */
export async function captureCustomerCandidate(input: {
  readonly tour: DemoTour;
  readonly sandboxId: string;
  readonly caseId: string;
  readonly customerTemplateId: string | null;
  readonly current: DemoTourBindings;
  readonly reader: TourCustomerReader;
}): Promise<CustomerCaseBindingResult> {
  if (input.tour.binding.kind !== 'customer_case') {
    return { kind: 'ignored', reason: 'This tour does not bind a customer case.' };
  }
  if (input.current.caseId !== null && input.current.caseId !== input.caseId) {
    return {
      kind: 'ignored',
      reason: 'A customer case is already bound to this tour.',
    };
  }
  const template = CustomerTemplateIdSchema.safeParse(input.customerTemplateId);
  if (!template.success) {
    return {
      kind: 'ignored',
      reason: 'Automatic capture requires a validated customer template selector.',
    };
  }
  return validateCustomerCase({
    ...input,
    customerTemplateId: template.data,
  });
}

/** The explicit "Use this case for the tour" action may bind without a selector. */
export async function bindCustomerCaseExplicit(input: {
  readonly tour: DemoTour;
  readonly sandboxId: string;
  readonly caseId: string;
  readonly customerTemplateId: CustomerTemplateId | null;
  readonly current: DemoTourBindings;
  readonly reader: TourCustomerReader;
}): Promise<CustomerCaseBindingResult> {
  return validateCustomerCase(input);
}

export interface TerminalProposalDiagnostic {
  readonly proposalId: string;
  readonly actionRevisionId: string;
  readonly planHash: string;
  readonly status: Extract<
    ActionProposalStatus,
    'rejected' | 'expired' | 'superseded'
  >;
}

export interface ProposalDiscoveryResult {
  readonly active: ActionProposalDetail | null;
  readonly terminal: TerminalProposalDiagnostic | null;
  readonly incomplete: boolean;
  readonly failed: boolean;
  readonly matchedApprovalWait: boolean;
}

export interface TourProposalPage {
  readonly items: readonly ActionProposalDetail[];
  readonly nextCursor: string | null;
}

export interface TourProposalReader {
  readonly listCaseProposals: (
    caseId: string,
    cursor: string | null,
  ) => Promise<TourProposalPage | null>;
}

const TERMINAL_STATUSES = new Set(['rejected', 'expired', 'superseded'] as const);
const MAX_PROPOSAL_PAGES = 5;

function terminalDiagnostic(
  detail: ActionProposalDetail,
): TerminalProposalDiagnostic | null {
  const status = detail.proposal.status;
  if (!TERMINAL_STATUSES.has(status as 'rejected' | 'expired' | 'superseded')) {
    return null;
  }
  if (detail.proposal.currentRevisionId !== detail.revision.id) {
    return null;
  }
  return {
    proposalId: detail.proposal.id,
    actionRevisionId: detail.revision.id,
    planHash: detail.revision.planHash,
    status: status as TerminalProposalDiagnostic['status'],
  };
}

/**
 * Resolve the active proposal for a bound case from the existing newest-first
 * proposal list. An exact approval wait wins; otherwise the first pending
 * revision is chosen, with the first approved revision only as a fallback on
 * the final page. Rejected/expired/superseded current revisions become a
 * transient diagnostic and never an approvable binding.
 */
export async function discoverTourProposal(input: {
  readonly caseId: string;
  readonly sandboxId: string;
  readonly approvalWait: {
    readonly proposalId: string;
    readonly actionRevisionId: string;
  } | null;
  readonly reader: TourProposalReader;
}): Promise<ProposalDiscoveryResult> {
  let cursor: string | null = null;
  let firstPending: ActionProposalDetail | null = null;
  let approvedFallback: ActionProposalDetail | null = null;
  let terminal: TerminalProposalDiagnostic | null = null;
  let pages = 0;

  while (pages < MAX_PROPOSAL_PAGES) {
    let page: TourProposalPage | null;
    try {
      page = await input.reader.listCaseProposals(input.caseId, cursor);
    } catch {
      return {
        active: null,
        terminal: null,
        incomplete: false,
        failed: true,
        matchedApprovalWait: false,
      };
    }
    if (page === null) {
      return {
        active: null,
        terminal: null,
        incomplete: false,
        failed: true,
        matchedApprovalWait: false,
      };
    }
    for (const detail of page.items) {
      if (
        detail.proposal.caseId !== input.caseId ||
        detail.proposal.sandboxId !== input.sandboxId
      ) {
        continue;
      }
      const waitMatches =
        input.approvalWait !== null &&
        detail.proposal.id === input.approvalWait.proposalId &&
        detail.revision.id === input.approvalWait.actionRevisionId;
      const status = detail.proposal.status;
      if (waitMatches && (status === 'pending_approval' || status === 'approved')) {
        return {
          active: detail,
          terminal: null,
          incomplete: false,
          failed: false,
          matchedApprovalWait: true,
        };
      }
      if (status === 'pending_approval') {
        if (firstPending === null) {
          firstPending = detail;
        }
        // Without a wait target the newest-first order decides immediately.
        if (input.approvalWait === null) {
          return {
            active: detail,
            terminal: null,
            incomplete: false,
            failed: false,
            matchedApprovalWait: false,
          };
        }
      }
      if (status === 'approved' && approvedFallback === null) {
        approvedFallback = detail;
      }
      const candidate = terminalDiagnostic(detail);
      if (candidate !== null && terminal === null) {
        terminal = candidate;
      }
    }
    pages += 1;
    if (page.nextCursor === null) {
      break;
    }
    cursor = page.nextCursor;
    if (pages >= MAX_PROPOSAL_PAGES) {
      return {
        active: null,
        terminal: null,
        incomplete: true,
        failed: false,
        matchedApprovalWait: false,
      };
    }
  }

  if (firstPending !== null) {
    return {
      active: firstPending,
      terminal: null,
      incomplete: false,
      failed: false,
      matchedApprovalWait: false,
    };
  }
  if (approvedFallback !== null) {
    return {
      active: approvedFallback,
      terminal: null,
      incomplete: false,
      failed: false,
      matchedApprovalWait: false,
    };
  }
  return {
    active: null,
    terminal,
    incomplete: false,
    failed: false,
    matchedApprovalWait: false,
  };
}

/**
 * Apply a discovery result to persisted ids. Only a validated active revision
 * updates the binding; a terminal or complete absence clears it. Failed or
 * truncated searches keep the last validated identity for a later retry.
 */
export function applyProposalDiscovery(
  current: DemoTourBindings,
  result: ProposalDiscoveryResult,
): DemoTourBindings {
  if (result.active !== null) {
    return {
      ...current,
      proposalId: result.active.proposal.id,
      actionRevisionId: result.active.revision.id,
    };
  }
  if (result.failed || result.incomplete) {
    return current;
  }
  return { ...current, proposalId: null, actionRevisionId: null };
}
