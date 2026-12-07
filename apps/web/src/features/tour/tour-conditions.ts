import type {
  ActionProposalProgress,
  CaseDetail,
  DemoTour,
  DemoTourStep,
  Role,
  RunDetail,
} from '@nexus/contracts';
import type { DemoTourBindings, DemoTourState } from '@tour/tour-storage';
import type {
  TerminalProposalDiagnostic,
  TourCatalogView,
} from '@tour/tour-bindings';

/**
 * Pure evaluation of one authored tour step against a bounded snapshot of
 * existing read endpoints. Nothing here fetches, navigates, persists or
 * treats a workflow status as a business receipt.
 */

export const TOUR_STEP_STATES = [
  'prerequisite_missing',
  'role_mismatch',
  'waiting_system',
  'ready',
  'done',
  'different_outcome',
  'status_unavailable',
] as const;
export type TourStepState = (typeof TOUR_STEP_STATES)[number];

export type TourFact =
  | 'sandbox'
  | 'catalog'
  | 'case'
  | 'run'
  | 'proposal'
  | 'document'
  | 'input'
  | 'links';

export interface TourDocumentCorrectionEvidence {
  readonly documentId: string;
  readonly caseId: string;
  readonly versionId: string;
  readonly extractedDocumentId: string;
  readonly extractedVersionId: string;
  readonly authoredByKind: 'model' | 'human';
  readonly revisionStatus: 'extracted' | 'corrected';
  readonly invoiceNumber: string | null;
  readonly reviewRequired: boolean;
}

export interface TourCustomerInputEvidence {
  readonly caseId: string;
  readonly runId: string;
  readonly artifact: string;
  readonly fields: Readonly<Record<string, unknown>>;
}

export interface TourSnapshot {
  readonly sandboxId: string | null;
  readonly catalog: TourCatalogView | null;
  readonly caseDetail: CaseDetail | null;
  readonly run: RunDetail | null;
  readonly proposal: ActionProposalProgress | null;
  readonly document: TourDocumentCorrectionEvidence | null;
  readonly customerInput: TourCustomerInputEvidence | null;
  readonly linksPresent: boolean;
  readonly terminalProposal: TerminalProposalDiagnostic | null;
  readonly failedFacts: readonly TourFact[];
  readonly failedStatuses: ReadonlyArray<{
    readonly fact: TourFact;
    readonly status: number | null;
  }>;
  readonly consecutiveFailures: number;
  readonly observedAt: string;
}

export interface StepEvaluation {
  readonly applicability: 'true' | 'false' | 'unknown';
  readonly state: TourStepState;
  readonly completed: boolean;
  readonly status: string;
  readonly action: string;
  readonly prerequisiteStepId: string | null;
  readonly effectiveRequiredRole: Role | null;
  readonly filledRoles: readonly Role[];
  readonly missingRoles: readonly Role[];
  readonly receiptCount: number;
  readonly terminalProposal: TerminalProposalDiagnostic | null;
}

export interface TourCompletionHold {
  readonly holds: boolean;
  readonly unknown: boolean;
}

const RUNNING_STATUSES = new Set(['queued', 'running']);
const NON_HAPPY_RUN_STATUSES = new Set([
  'failed',
  'blocked',
  'budget_exhausted',
  'cancelled',
]);
const ENTERPRISE_KIND_PREFIX = 'enterprise.';
const FAILURE_EXECUTION_STATUSES = new Set([
  'permanent_failure',
  'cancelled',
  'unknown',
]);
const TERMINAL_PROPOSAL_STATUSES = new Set(['rejected', 'expired', 'superseded']);

export function emptyTourSnapshot(input: {
  readonly sandboxId: string | null;
  readonly observedAt: string;
}): TourSnapshot {
  return {
    sandboxId: input.sandboxId,
    catalog: null,
    caseDetail: null,
    run: null,
    proposal: null,
    document: null,
    customerInput: null,
    linksPresent: false,
    terminalProposal: null,
    failedFacts: [],
    failedStatuses: [],
    consecutiveFailures: 0,
    observedAt: input.observedAt,
  };
}

export function factsFailed(snapshot: TourSnapshot, facts: readonly TourFact[]): boolean {
  return facts.some((fact) => snapshot.failedFacts.includes(fact));
}

function matchesBindingCase(
  snapshot: TourSnapshot,
  bindings: DemoTourBindings,
  sandboxId: string,
): CaseDetail | null {
  const detail = snapshot.caseDetail;
  if (
    detail === null ||
    detail.sandboxId !== sandboxId ||
    (bindings.caseId !== null && detail.id !== bindings.caseId)
  ) {
    return null;
  }
  return detail;
}

function matchesBindingRun(
  snapshot: TourSnapshot,
  bindings: DemoTourBindings,
  sandboxId: string,
): RunDetail | null {
  const run = snapshot.run;
  if (
    run === null ||
    run.sandboxId !== sandboxId ||
    (bindings.caseId !== null && run.caseId !== bindings.caseId) ||
    (bindings.runId !== null && run.id !== bindings.runId)
  ) {
    return null;
  }
  return run;
}

function matchesBindingProposal(
  snapshot: TourSnapshot,
  bindings: DemoTourBindings,
  sandboxId: string,
): ActionProposalProgress | null {
  const progress = snapshot.proposal;
  if (
    progress === null ||
    progress.sandboxId !== sandboxId ||
    (bindings.caseId !== null &&
      progress.detail.proposal.caseId !== bindings.caseId) ||
    (bindings.proposalId !== null &&
      progress.detail.proposal.id !== bindings.proposalId) ||
    (bindings.actionRevisionId !== null &&
      progress.detail.revision.id !== bindings.actionRevisionId)
  ) {
    return null;
  }
  return progress;
}

function documentCorrectionValid(
  snapshot: TourSnapshot,
  bindings: DemoTourBindings,
  sandboxId: string,
): boolean {
  const document = snapshot.document;
  if (document === null || bindings.documentId === null) {
    return false;
  }
  const caseId = bindings.caseId;
  return (
    document.documentId === bindings.documentId &&
    document.extractedDocumentId === bindings.documentId &&
    document.versionId === document.extractedVersionId &&
    (caseId === null || document.caseId === caseId) &&
    document.authoredByKind === 'human' &&
    document.revisionStatus === 'corrected' &&
    document.reviewRequired === false &&
    document.invoiceNumber !== null &&
    document.invoiceNumber.trim() !== '' &&
    snapshot.sandboxId === sandboxId
  );
}

function customerInputRecorded(
  snapshot: TourSnapshot,
  bindings: DemoTourBindings,
): boolean {
  const input = snapshot.customerInput;
  if (input === null || bindings.caseId === null) {
    return false;
  }
  if (input.caseId !== bindings.caseId) {
    return false;
  }
  if (bindings.runId !== null && input.runId !== bindings.runId) {
    return false;
  }
  if (input.artifact !== 'supply_human_input') {
    return false;
  }
  const intent = input.fields['intent'];
  const message = input.fields['message'];
  const reference = input.fields['customer_reference'];
  return (
    typeof intent === 'string' &&
    intent.trim() !== '' &&
    typeof message === 'string' &&
    message.trim() !== '' &&
    typeof reference === 'string' &&
    reference.trim() !== ''
  );
}

export function enterpriseReceiptCount(progress: ActionProposalProgress | null): number {
  if (progress === null) {
    return 0;
  }
  return progress.items.filter(
    (item) =>
      item.kind.startsWith(ENTERPRISE_KIND_PREFIX) && item.receipt !== null,
  ).length;
}

function executionRecorded(progress: ActionProposalProgress): boolean {
  const enterpriseItems = progress.items.filter((item) =>
    item.kind.startsWith(ENTERPRISE_KIND_PREFIX),
  );
  if (enterpriseItems.length === 0) {
    return false;
  }
  return enterpriseItems.every(
    (item) => item.status === 'succeeded' && item.receipt !== null,
  );
}

function executionUncertainOrFailed(progress: ActionProposalProgress): boolean {
  return progress.items.some(
    (item) =>
      item.status !== null && FAILURE_EXECUTION_STATUSES.has(item.status),
  );
}

/**
 * Completion facts only; a false result never distinguishes "not yet" from
 * "cannot be read". The evaluator handles the latter through failed facts.
 */
export function completionHolds(input: {
  readonly step: DemoTourStep;
  readonly snapshot: TourSnapshot;
  readonly state: DemoTourState;
  readonly bindings: DemoTourBindings;
}): TourCompletionHold {
  const { step, snapshot, state, bindings } = input;
  const sandboxId = state.sandboxId;
  const completion = step.completion;

  if (completion.kind === 'manual') {
    return { holds: state.manualDoneStepIds.includes(step.id), unknown: false };
  }
  if (completion.kind === 'launch_recorded') {
    if (snapshot.catalog === null) {
      return { holds: false, unknown: true };
    }
    if (snapshot.catalog.sandbox?.id !== sandboxId || bindings.scenarioId === null) {
      return { holds: false, unknown: false };
    }
    const scenario = snapshot.catalog.scenarios.find(
      (candidate) => candidate.id === bindings.scenarioId,
    );
    if (scenario === undefined || scenario.latestLaunch === null) {
      return { holds: false, unknown: false };
    }
    return {
      holds:
        bindings.launchId === null ||
        scenario.latestLaunch.launchId === bindings.launchId,
      unknown: false,
    };
  }
  if (completion.kind === 'customer_case_bound') {
    if (bindings.caseId === null) {
      return { holds: false, unknown: false };
    }
    if (snapshot.caseDetail === null) {
      return { holds: false, unknown: snapshot.failedFacts.includes('case') };
    }
    return {
      holds:
        snapshot.caseDetail.id === bindings.caseId &&
        snapshot.caseDetail.sandboxId === sandboxId,
      unknown: false,
    };
  }
  if (completion.kind === 'run_status') {
    const run = matchesBindingRun(snapshot, bindings, sandboxId);
    if (run === null) {
      return { holds: false, unknown: false };
    }
    return {
      holds:
        (completion.in as readonly string[]).includes(run.status) &&
        (completion.waitReasonKind === undefined ||
          run.waitReason?.kind === completion.waitReasonKind),
      unknown: false,
    };
  }
  if (completion.kind === 'case_status') {
    const detail = matchesBindingCase(snapshot, bindings, sandboxId);
    if (detail === null) {
      return { holds: false, unknown: false };
    }
    return { holds: completion.in.includes(detail.status), unknown: false };
  }
  if (completion.kind === 'proposal_status') {
    const progress = matchesBindingProposal(snapshot, bindings, sandboxId);
    if (progress === null) {
      return { holds: false, unknown: snapshot.failedFacts.includes('proposal') };
    }
    return {
      holds: completion.in.includes(progress.detail.proposal.status),
      unknown: false,
    };
  }
  if (completion.kind === 'role_filled') {
    const progress = matchesBindingProposal(snapshot, bindings, sandboxId);
    if (progress === null) {
      return { holds: false, unknown: snapshot.failedFacts.includes('proposal') };
    }
    return {
      holds: progress.filledRoles.includes(completion.role),
      unknown: false,
    };
  }
  if (completion.kind === 'human_input_recorded') {
    if (completion.source === 'document_correction') {
      if (!documentCorrectionValid(snapshot, bindings, sandboxId)) {
        return { holds: false, unknown: snapshot.failedFacts.includes('document') };
      }
      if (!completion.resumeRequired) {
        return { holds: true, unknown: false };
      }
      const run = matchesBindingRun(snapshot, bindings, sandboxId);
      if (run === null) {
        return { holds: false, unknown: snapshot.failedFacts.includes('run') };
      }
      return {
        holds: ['queued', 'running', 'waiting_approval', 'waiting_dependency', 'completed'].includes(
          run.status,
        ),
        unknown: false,
      };
    }
    return {
      holds: customerInputRecorded(snapshot, bindings),
      unknown: snapshot.failedFacts.includes('input'),
    };
  }
  if (completion.kind === 'execution_recorded') {
    const progress = matchesBindingProposal(snapshot, bindings, sandboxId);
    if (progress === null) {
      return { holds: false, unknown: snapshot.failedFacts.includes('proposal') };
    }
    return { holds: executionRecorded(progress), unknown: false };
  }
  return { holds: false, unknown: false };
}

export function evaluateApplicability(input: {
  readonly step: DemoTourStep;
  readonly snapshot: TourSnapshot;
  readonly bindings: DemoTourBindings;
  readonly state: DemoTourState;
}): 'true' | 'false' | 'unknown' {
  const applicability = input.step.appliesWhen;
  if (applicability === undefined) {
    return 'true';
  }
  if (applicability.kind === 'role_required_by_revision') {
    const progress = matchesBindingProposal(
      input.snapshot,
      input.bindings,
      input.state.sandboxId,
    );
    if (progress === null) {
      return 'unknown';
    }
    return progress.detail.revision.requiredRoles.includes(applicability.role)
      ? 'true'
      : 'false';
  }
  if (applicability.kind === 'variant_is') {
    if (input.bindings.customerTemplateId === null) {
      return 'unknown';
    }
    return applicability.customerTemplateIds.includes(
      input.bindings.customerTemplateId,
    )
      ? 'true'
      : 'false';
  }
  if (input.snapshot.caseDetail === null) {
    return 'unknown';
  }
  return input.snapshot.linksPresent ? 'true' : 'false';
}

type EffectiveRole =
  | { readonly kind: 'known'; readonly role: Role }
  | { readonly kind: 'none' }
  | { readonly kind: 'unknown' };

function resolveEffectiveRole(
  step: DemoTourStep,
  snapshot: TourSnapshot,
  bindings: DemoTourBindings,
  sandboxId: string,
): EffectiveRole {
  if (step.approvalRoleSource !== 'missing_roles') {
    return { kind: 'known', role: step.requiredRole };
  }
  const progress = matchesBindingProposal(snapshot, bindings, sandboxId);
  if (progress === null) {
    return { kind: 'unknown' };
  }
  if (progress.detail.revision.state === 'pending_approval') {
    const firstMissing = progress.missingRoles[0];
    if (firstMissing === undefined) {
      return { kind: 'unknown' };
    }
    return { kind: 'known', role: firstMissing };
  }
  return { kind: 'none' };
}

function isInteractive(step: DemoTourStep): boolean {
  return (
    step.actionKind === 'click' ||
    step.actionKind === 'fill' ||
    step.actionKind === 'approve'
  );
}

function needsProposalResource(step: DemoTourStep): boolean {
  return (
    step.completion.kind === 'proposal_status' ||
    step.completion.kind === 'role_filled' ||
    step.completion.kind === 'execution_recorded' ||
    step.approvalRoleSource !== undefined
  );
}

export function requiredFactsForStep(step: DemoTourStep): readonly TourFact[] {
  if (step.completion.kind === 'launch_recorded') {
    return ['catalog'];
  }
  if (step.completion.kind === 'human_input_recorded') {
    return step.completion.source === 'document_correction'
      ? ['document']
      : ['input'];
  }
  if (step.completion.kind === 'proposal_status' || step.completion.kind === 'role_filled') {
    return ['proposal'];
  }
  if (step.completion.kind === 'execution_recorded') {
    return ['proposal'];
  }
  if (step.completion.kind === 'run_status') {
    return ['run'];
  }
  if (step.completion.kind === 'case_status') {
    return ['case'];
  }
  if (step.completion.kind === 'customer_case_bound') {
    return ['case'];
  }
  if (step.appliesWhen?.kind === 'link_present') {
    return ['case'];
  }
  return [];
}

function evaluationBase(
  input: {
    readonly applicability: 'true' | 'false' | 'unknown';
    readonly state: TourStepState;
    readonly completed: boolean;
    readonly status: string;
    readonly action: string;
    readonly effectiveRequiredRole: Role | null;
    readonly filledRoles: readonly Role[];
    readonly missingRoles: readonly Role[];
    readonly receiptCount: number;
    readonly terminalProposal: TerminalProposalDiagnostic | null;
    readonly prerequisiteStepId?: string | null;
  },
): StepEvaluation {
  return {
    applicability: input.applicability,
    state: input.state,
    completed: input.completed,
    status: input.status,
    action: input.action,
    prerequisiteStepId: input.prerequisiteStepId ?? null,
    effectiveRequiredRole: input.effectiveRequiredRole,
    filledRoles: input.filledRoles,
    missingRoles: input.missingRoles,
    receiptCount: input.receiptCount,
    terminalProposal: input.terminalProposal,
  };
}

function waitCopy(step: DemoTourStep, fallback: string): string {
  return step.waitHint?.text ?? fallback;
}

/**
 * Evaluation precedence from plan §6.5: safe failure is never green
 * completion, unknown facts never skip a step and a role change never hides
 * evidence that already exists.
 */
export function evaluateStep(
  step: DemoTourStep,
  snapshot: TourSnapshot,
  state: DemoTourState,
  roles: readonly string[],
  now: string,
): StepEvaluation {
  void now;
  const bindings = state.bindings;
  const progress = matchesBindingProposal(snapshot, bindings, state.sandboxId);
  const effective = resolveEffectiveRole(step, snapshot, bindings, state.sandboxId);
  const base = {
    effectiveRequiredRole: effective.kind === 'known' ? effective.role : null,
    filledRoles: progress?.filledRoles ?? [],
    missingRoles: progress?.missingRoles ?? [],
    receiptCount: enterpriseReceiptCount(progress),
    terminalProposal: snapshot.terminalProposal,
  };

  const applicability = evaluateApplicability({ step, snapshot, bindings, state });
  if (applicability === 'false') {
    return evaluationBase({
      ...base,
      applicability,
      state: 'ready',
      completed: false,
      status: 'This step does not apply to the current run variant.',
      action: 'Continue to the next applicable step.',
    });
  }

  if (factsFailed(snapshot, ['sandbox'])) {
    return snapshot.consecutiveFailures >= 3
      ? evaluationBase({
          ...base,
          applicability,
          state: 'status_unavailable',
          completed: false,
          status: 'The active sandbox could not be verified.',
          action: 'Retry status when the server is available.',
        })
      : evaluationBase({
          ...base,
          applicability,
          state: 'waiting_system',
          completed: false,
          status: 'Verifying the active sandbox.',
          action: 'No action is required yet.',
        });
  }
  if (snapshot.sandboxId !== null && snapshot.sandboxId !== state.sandboxId) {
    return evaluationBase({
      ...base,
      applicability,
      state: 'prerequisite_missing',
      completed: false,
      status: 'The active sandbox changed since this tour was saved.',
      action: 'Restart the tour in the current sandbox.',
    });
  }

  const caseDetail = matchesBindingCase(snapshot, bindings, state.sandboxId);
  if (
    bindings.caseId !== null &&
    snapshot.caseDetail !== null &&
    (caseDetail === null || caseDetail.id !== bindings.caseId)
  ) {
    return evaluationBase({
      ...base,
      applicability,
      state: 'prerequisite_missing',
      completed: false,
      status: 'The bound case no longer matches this sandbox.',
      action: 'Return to the tour start and bind the current record.',
    });
  }
  const run = matchesBindingRun(snapshot, bindings, state.sandboxId);
  if (run !== null && NON_HAPPY_RUN_STATUSES.has(run.status)) {
    return evaluationBase({
      ...base,
      applicability,
      state: 'different_outcome',
      completed: false,
      status: `This run reached a different outcome (${run.status.replaceAll('_', ' ')}).`,
      action: 'Review the run trace. Next stays available.',
    });
  }
  if (
    caseDetail !== null &&
    (caseDetail.status === 'escalated' || caseDetail.status === 'cancelled')
  ) {
    return evaluationBase({
      ...base,
      applicability,
      state: 'different_outcome',
      completed: false,
      status: `The case reached a different outcome (${caseDetail.status}).`,
      action: 'Review the case and its trace. Next stays available.',
    });
  }
  if (snapshot.terminalProposal !== null) {
    return evaluationBase({
      ...base,
      applicability,
      state: 'different_outcome',
      completed: false,
      status: `The current proposal is ${snapshot.terminalProposal.status} and cannot be approved again.`,
      action: 'Inspect the case and run trace. Next stays available.',
    });
  }
  if (
    progress !== null &&
    TERMINAL_PROPOSAL_STATUSES.has(progress.detail.proposal.status)
  ) {
    return evaluationBase({
      ...base,
      applicability,
      state: 'different_outcome',
      completed: false,
      status: `The current proposal is ${progress.detail.proposal.status} and cannot be approved again.`,
      action: 'Inspect the case and run trace. Next stays available.',
    });
  }
  if (
    progress !== null &&
    progress.approvalExpired &&
    !executionRecorded(progress)
  ) {
    return evaluationBase({
      ...base,
      applicability,
      state: 'different_outcome',
      completed: false,
      status: 'The current approval plan expired before execution.',
      action: 'Inspect the case and its trace. Next stays available.',
    });
  }
  if (progress !== null && executionUncertainOrFailed(progress)) {
    return evaluationBase({
      ...base,
      applicability,
      state: 'different_outcome',
      completed: false,
      status: 'An effect failed or is uncertain; recorded receipts remain visible.',
      action: 'Inspect the run trace and case history. Next stays available.',
    });
  }

  const failedRequired = requiredFactsForStep(step).filter((fact) =>
    snapshot.failedFacts.includes(fact),
  );
  const requiredStatuses = snapshot.failedStatuses.filter((entry) =>
    requiredFactsForStep(step).includes(entry.fact),
  );
  if (requiredStatuses.some((entry) => entry.status === 403)) {
    return evaluationBase({
      ...base,
      applicability,
      state: 'status_unavailable',
      completed: false,
      status: 'The server denied access to a record this step needs.',
      action: 'Confirm the signed-in role, then retry status.',
    });
  }
  if (requiredStatuses.some((entry) => entry.status === 404)) {
    return evaluationBase({
      ...base,
      applicability,
      state: 'prerequisite_missing',
      completed: false,
      status: 'A record this step needs no longer exists in the active sandbox.',
      action: 'Return to the tour start and bind the current record.',
    });
  }
  if (failedRequired.length > 0) {
    if (snapshot.consecutiveFailures >= 3) {
      return evaluationBase({
        ...base,
        applicability,
        state: 'status_unavailable',
        completed: false,
        status: 'Status updates are unavailable after repeated read failures.',
        action: 'Retry status when ready.',
      });
    }
    return evaluationBase({
      ...base,
      applicability,
      state: 'waiting_system',
      completed: false,
      status: waitCopy(step, 'Waiting for the server to return the current state.'),
      action: 'No action is required yet.',
    });
  }

  if (applicability === 'unknown' && step.appliesWhen?.kind === 'variant_is') {
    return evaluationBase({
      ...base,
      applicability,
      state: 'status_unavailable',
      completed: false,
      status: 'The current run variant could not be established.',
      action: 'Retry status before continuing.',
    });
  }
  if (applicability === 'unknown' && step.appliesWhen?.kind === 'link_present') {
    return evaluationBase({
      ...base,
      applicability,
      state: 'prerequisite_missing',
      completed: false,
      status: 'The bound case could not be read to establish its links.',
      action: 'Return to the bound case and retry.',
    });
  }

  const completion = completionHolds({ step, snapshot, state, bindings });
  if (completion.holds) {
    return evaluationBase({
      ...base,
      applicability,
      state: 'done',
      completed: true,
      status: 'Done — the checkpoint was observed on the server.',
      action: 'Continue to the next step.',
    });
  }

  if (bindings.caseId !== null) {
    const caseFailure = snapshot.failedStatuses.find(
      (entry) => entry.fact === 'case',
    );
    if (caseFailure !== undefined) {
      // Verified outcomes and completion take precedence above; otherwise a
      // failed primary case read cannot be treated as an established state.
      if (caseFailure.status === 404) {
        return evaluationBase({
          ...base,
          applicability,
          state: 'prerequisite_missing',
          completed: false,
          status: 'The bound case no longer exists in the active sandbox.',
          action: 'Return to the tour start and bind the current record.',
        });
      }
      if (caseFailure.status === 403) {
        return evaluationBase({
          ...base,
          applicability,
          state: 'status_unavailable',
          completed: false,
          status: 'The server denied access to the bound case.',
          action: 'Confirm the signed-in role, then retry status.',
        });
      }
      return snapshot.consecutiveFailures >= 3
        ? evaluationBase({
            ...base,
            applicability,
            state: 'status_unavailable',
            completed: false,
            status: 'The bound case could not be read after repeated attempts.',
            action: 'Retry status when the server is available.',
          })
        : evaluationBase({
            ...base,
            applicability,
            state: 'waiting_system',
            completed: false,
            status: waitCopy(step, 'Waiting for the bound case to be readable.'),
            action: 'No action is required yet.',
          });
    }
  }

  if (
    step.completion.kind === 'human_input_recorded' &&
    step.completion.source === 'document_correction' &&
    documentCorrectionValid(snapshot, bindings, state.sandboxId) &&
    run !== null &&
    run.status === 'waiting_input'
  ) {
    return evaluationBase({
      ...base,
      applicability,
      state: 'ready',
      completed: false,
      status: 'The correction is saved; the workflow is still waiting for input.',
      action: 'Resume workflow.',
    });
  }

  if (step.completion.kind === 'execution_recorded' && progress !== null) {
    return evaluationBase({
      ...base,
      applicability,
      state: 'waiting_system',
      completed: false,
      status: waitCopy(step, 'Effect receipts are still being recorded.'),
      action: 'No action is required yet.',
    });
  }

  if (
    needsProposalResource(step) &&
    bindings.proposalId === null &&
    run !== null &&
    RUNNING_STATUSES.has(run.status)
  ) {
    return evaluationBase({
      ...base,
      applicability,
      state: 'waiting_system',
      completed: false,
      status: waitCopy(
        step,
        'The workflow is still preparing the next resource for this step.',
      ),
      action: 'No action is required yet.',
    });
  }

  if (
    step.completion.kind === 'run_status' &&
    bindings.runId === null &&
    bindings.caseId !== null
  ) {
    // A verified launch can exist before the worker schedules its run. That is
    // an honest system wait, never a ready or completed checkpoint.
    return evaluationBase({
      ...base,
      applicability,
      state: 'waiting_system',
      completed: false,
      status: waitCopy(step, 'The workflow run has not been scheduled yet.'),
      action: 'No action is required yet.',
    });
  }

  const requiresCaseTarget = step.target.screen === 'case';
  const requiresProposalTarget = step.target.screen === 'approvals.proposal';
  const requiresDocumentTarget = step.target.screen === 'document';
  if (
    (requiresCaseTarget && bindings.caseId === null) ||
    (requiresProposalTarget && bindings.proposalId === null) ||
    (requiresDocumentTarget && bindings.documentId === null)
  ) {
    return evaluationBase({
      ...base,
      applicability,
      state: 'prerequisite_missing',
      completed: false,
      status: 'A required record is not bound to this tour yet.',
      action: 'Return to the tour start or the matching launch screen.',
    });
  }

  if (isInteractive(step)) {
    if (effective.kind === 'unknown') {
      return evaluationBase({
        ...base,
        applicability,
        state: 'status_unavailable',
        completed: false,
        status: 'The required approval role could not be established.',
        action: 'Retry status before acting.',
      });
    }
    if (effective.kind === 'known' && !roles.includes(effective.role)) {
      return evaluationBase({
        ...base,
        applicability,
        state: 'role_mismatch',
        completed: false,
        status: `This step needs the ${effective.role} role.`,
        action: `Switch to an account holding ${effective.role}. The server enforces the role.`,
      });
    }
    const missing = progress?.missingRoles ?? [];
    if (step.approvalRoleSource !== undefined && missing.length > 0) {
      return evaluationBase({
        ...base,
        applicability,
        state: 'ready',
        completed: false,
        status: `Still missing: ${missing.join(', ')}.`,
        action: `The current whole-plan approval needs ${effective.kind === 'known' ? effective.role : missing[0]}.`,
      });
    }
    return evaluationBase({
      ...base,
      applicability,
      state: 'ready',
      completed: false,
      status: 'The screen is ready for your action.',
      action: step.action,
    });
  }

  if (
    run !== null &&
    (run.status === 'queued' || run.status === 'running')
  ) {
    return evaluationBase({
      ...base,
      applicability,
      state: 'waiting_system',
      completed: false,
      status: waitCopy(step, 'The workflow is still working on this checkpoint.'),
      action: 'No action is required yet.',
    });
  }
  if (run !== null && run.status === 'cancel_requested') {
    return evaluationBase({
      ...base,
      applicability,
      state: 'waiting_system',
      completed: false,
      status: 'Cancellation is in progress; this is not a success.',
      action: 'No action is required yet.',
    });
  }

  return evaluationBase({
    ...base,
    applicability,
    state: 'ready',
    completed: false,
    status: 'The screen is in the state this step explains.',
    action: step.action,
  });
}

export interface ResumeSuggestion {
  readonly stepId: string | null;
  readonly reason: string;
}

function findStep(
  tour: DemoTour,
  predicate: (step: DemoTourStep) => boolean,
): DemoTourStep | null {
  return tour.steps.find(predicate) ?? null;
}

/**
 * Smart resume never mutates the step or URL. It scans ordered entry
 * conditions first and then maps known wait reasons to their exact step.
 */
export function findResumeSuggestion(input: {
  readonly tour: DemoTour;
  readonly snapshot: TourSnapshot;
  readonly state: DemoTourState;
  readonly roles: readonly string[];
  readonly now: string;
}): ResumeSuggestion {
  const { tour, snapshot, state } = input;
  if (snapshot.terminalProposal !== null) {
    const trace = findStep(
      tour,
      (step) =>
        step.target.screen === 'case' &&
        (step.target.tab === 'trace' || step.target.tab === 'history'),
    );
    return {
      stepId: trace?.id ?? state.stepId,
      reason:
        'The current proposal reached a terminal outcome. Inspect the case; do not submit another approval.',
    };
  }
  if (snapshot.failedFacts.length > 0) {
    return {
      stepId: state.stepId,
      reason: 'Stored progress is kept until the current state can be verified.',
    };
  }
  const run = snapshot.run;
  const bindings = state.bindings;
  if (run !== null) {
    if (run.status === 'waiting_input') {
      const source = tour.binding.kind === 'customer_case' ? 'case_input' : 'document_correction';
      const step = findStep(
        tour,
        (candidate) =>
          candidate.completion.kind === 'human_input_recorded' &&
          candidate.completion.source === source,
      );
      if (step !== null) {
        return {
          stepId: step.id,
          reason: 'The workflow is waiting for human input.',
        };
      }
    }
    if (run.status === 'waiting_approval') {
      const step = findStep(
        tour,
        (candidate) =>
          candidate.target.screen === 'approvals.proposal' &&
          (candidate.completion.kind === 'proposal_status' ||
            candidate.completion.kind === 'role_filled'),
      );
      if (step !== null) {
        return {
          stepId: step.id,
          reason: 'The current plan is waiting for approval roles.',
        };
      }
    }
    if (run.status === 'waiting_dependency' && tour.binding.kind === 'customer_case') {
      const step = findStep(
        tour,
        (candidate) =>
          candidate.target.screen === 'case' && candidate.target.tab === 'links',
      );
      if (step !== null) {
        return {
          stepId: step.id,
          reason: 'The workflow is waiting for a linked child case.',
        };
      }
    }
    if (run.status === 'queued' || run.status === 'running') {
      const step = findStep(
        tour,
        (candidate) =>
          candidate.target.screen === 'case' &&
          candidate.target.tab === 'overview',
      );
      if (step !== null) {
        return {
          stepId: step.id,
          reason: 'The workflow is still running; follow its checkpoint.',
        };
      }
    }
  }
  const effect = [...tour.steps]
    .reverse()
    .find((candidate) => candidate.completion.kind === 'execution_recorded');
  if (
    effect !== undefined &&
    completionHolds({ step: effect, snapshot, state, bindings }).holds
  ) {
    return {
      stepId: effect.id,
      reason: 'Execution receipts already exist; inspect the effect.',
    };
  }
  for (const step of tour.steps) {
    if (step.entryWhen === undefined) {
      continue;
    }
    const entry = completionHolds({
      step: { ...step, completion: step.entryWhen },
      snapshot,
      state,
      bindings,
    });
    if (!entry.holds) {
      continue;
    }
    const completion = completionHolds({ step, snapshot, state, bindings });
    if (!completion.holds) {
      return {
        stepId: step.id,
        reason: 'The observed state matches this step and it is not complete.',
      };
    }
  }
  if (tour.steps.length === 0) {
    return { stepId: null, reason: 'Canonical content is unavailable.' };
  }
  const current = tour.steps.find((step) => step.id === state.stepId);
  return {
    stepId: current?.id ?? tour.steps[0]?.id ?? null,
    reason: 'No checkpoint currently matches; stored progress is kept.',
  };
}

/** Manual ready steps need no periodic read; everything else has a cadence. */
export function pollingIntervalForEvaluation(
  step: DemoTourStep,
  evaluation: StepEvaluation,
): 4000 | 15000 | null {
  if (evaluation.state === 'done' || evaluation.state === 'different_outcome') {
    return null;
  }
  if (
    evaluation.state === 'waiting_system' ||
    evaluation.state === 'prerequisite_missing' ||
    evaluation.state === 'status_unavailable'
  ) {
    return 4000;
  }
  if (step.completion.kind === 'manual') {
    return null;
  }
  if (
    evaluation.state === 'ready' ||
    evaluation.state === 'role_mismatch'
  ) {
    return 15000;
  }
  return null;
}
