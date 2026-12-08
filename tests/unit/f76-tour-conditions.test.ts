import { describe, expect, it } from 'vitest';
import {
  ActionProposalDetailSchema,
  ActionProposalProgressSchema,
  CaseDetailSchema,
  DemoTourSchema,
  RunDetailSchema,
  type ActionProposalDetail,
  type ActionProposalProgress,
  type CaseDetail,
  type DemoTour,
  type DemoTourStep,
  type RunDetail,
} from '@nexus/contracts';
import { emptyTourBindings, type DemoTourBindings, type DemoTourState } from '@tour/tour-storage';
import { createTourState } from '@tour/tour-state';
import type { TerminalProposalDiagnostic, TourCatalogView } from '@tour/tour-bindings';
import {
  emptyTourSnapshot,
  evaluateStep,
  findResumeSuggestion,
  pollingIntervalForEvaluation,
  type TourSnapshot,
} from '../../apps/web/src/features/tour/tour-conditions.js';

const SANDBOX = '00000000-0000-4000-8000-000000000001';
const OTHER_SANDBOX = '00000000-0000-4000-8000-000000000002';
const NOW = '2026-12-06T12:00:00.000Z';
const HASH = 'a'.repeat(64);

function uuid(value: number): string {
  return `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
}

function step(
  id: string,
  completion: DemoTourStep['completion'],
  target: DemoTourStep['target'] = { screen: 'dashboard' },
  extra: Partial<DemoTourStep> = {},
): DemoTourStep {
  return DemoTourSchema.parse({
    id: 'supply-5m',
    title: `Step ${id}`,
    summary: 'Tour',
    durationLabel: '5 min',
    binding: { kind: 'none' },
    accounts: [{ username: 'f76.operator', role: 'operator' }],
    prerequisites: [],
    steps: [
      completionStep(id, completion, target, extra),
      completionStep(`${id}-tail`, { kind: 'manual' }, { screen: 'dashboard' }),
    ],
  }).steps[0]!;
}

function completionStep(
  id: string,
  completion: DemoTourStep['completion'],
  target: DemoTourStep['target'],
  extra: Partial<DemoTourStep> = {},
): unknown {
  return {
    id,
    title: `Step ${id}`,
    target,
    requiredRole: 'viewer',
    actionKind: 'observe',
    action: 'Observe the screen.',
    context: 'Context for the step.',
    purpose: 'Purpose of the step.',
    demonstrates: { text: 'A bounded behavior', tags: ['deterministic'] },
    lookFor: ['Something visible'],
    anchors: [],
    completion,
    ...extra,
  };
}

function tourOf(id: DemoTour['id'], binding: DemoTour['binding'], steps: readonly unknown[], setup: Partial<DemoTour> = {}): DemoTour {
  return DemoTourSchema.parse({
    id,
    title: id,
    summary: 'Tour summary.',
    durationLabel: '5 min',
    binding,
    accounts: [{ username: 'f76.operator', role: 'operator' }],
    prerequisites: [],
    steps,
    ...setup,
  });
}

const MANUAL_STEP = step('orientation', { kind: 'manual' });
const LAUNCH_STEP = step(
  'launch',
  { kind: 'launch_recorded' },
  { screen: 'demo.catalog', scenarioId: 'a-supplier-delay' },
);
const INVESTIGATE_STEP = step(
  'investigate',
  { kind: 'run_status', in: ['waiting_approval', 'waiting_input', 'completed'] },
  { screen: 'case', tab: 'overview' },
);
const APPROVE_STEP = step(
  'approve',
  { kind: 'proposal_status', in: ['approved'] },
  { screen: 'approvals.proposal' },
  {
    actionKind: 'approve',
    requiredRole: 'approver_ops',
    appliesWhen: { kind: 'role_required_by_revision', role: 'approver_ops' },
  },
);
const OPS_ROLE_STEP = step(
  'ops-approval',
  { kind: 'role_filled', role: 'approver_ops' },
  { screen: 'approvals.proposal' },
  { actionKind: 'approve', requiredRole: 'approver_ops' },
);
const EFFECT_STEP = step(
  'effect',
  { kind: 'execution_recorded' },
  { screen: 'case', tab: 'history' },
);
const PLAN_STEP = step(
  'plan-approval',
  { kind: 'proposal_status', in: ['approved'] },
  { screen: 'approvals.proposal' },
  {
    actionKind: 'approve',
    requiredRole: 'approver_ops',
    approvalRoleSource: 'missing_roles',
  },
);
const CORRECTION_STEP = step(
  'correction',
  { kind: 'human_input_recorded', source: 'document_correction', resumeRequired: true },
  { screen: 'document' },
  { actionKind: 'fill', requiredRole: 'operator' },
);
const C_INPUT_STEP = step(
  'intake',
  { kind: 'human_input_recorded', source: 'case_input', resumeRequired: false },
  { screen: 'case', tab: 'actions' },
  { actionKind: 'fill', requiredRole: 'operator' },
);
const CREATE_STEP = step('create', { kind: 'customer_case_bound' }, { screen: 'demo.customer' });
const LINKS_STEP = step(
  'links',
  { kind: 'manual' },
  { screen: 'case', tab: 'links' },
  { appliesWhen: { kind: 'link_present' } },
);
const TRACE_STEP = step('trace', { kind: 'manual' }, { screen: 'case', tab: 'trace' });
const VARIANTS_STEP = step(
  'variant',
  { kind: 'manual' },
  { screen: 'case', tab: 'resolution' },
  { appliesWhen: { kind: 'variant_is', customerTemplateIds: ['return'] } },
);

const SUPPLY_TOUR = tourOf(
  'supply-5m',
  { kind: 'launch', scenarioId: 'a-supplier-delay' },
  [LAUNCH_STEP, INVESTIGATE_STEP, APPROVE_STEP, OPS_ROLE_STEP, EFFECT_STEP, PLAN_STEP],
);
const RECON_TOUR = tourOf(
  'reconciliation-5m',
  { kind: 'launch', scenarioId: 'b-invoice-reconciliation' },
  [CORRECTION_STEP, EFFECT_STEP],
);
const CUSTOMER_TOUR = tourOf(
  'customer-5m',
  { kind: 'customer_case', customerTemplateIds: ['return', 'damaged-item'] },
  [CREATE_STEP, C_INPUT_STEP, LINKS_STEP, VARIANTS_STEP, TRACE_STEP, EFFECT_STEP],
);
const OVERVIEW_TOUR = tourOf('overview-60s', { kind: 'none' }, [MANUAL_STEP, TRACE_STEP]);

function stateWith(
  tour: DemoTour,
  bindings: Partial<DemoTourBindings> = {},
  stepId?: string,
): DemoTourState {
  return createTourState({
    sandboxId: SANDBOX,
    tour,
    now: NOW,
    ...(stepId === undefined ? {} : { stepId }),
    bindings: { ...emptyTourBindings(), ...bindings },
  });
}

function snapshot(overrides: Partial<TourSnapshot> = {}): TourSnapshot {
  return {
    ...emptyTourSnapshot({ sandboxId: SANDBOX, observedAt: NOW }),
    ...overrides,
  };
}

function run(status: RunDetail['status'], overrides: Partial<RunDetail> = {}): RunDetail {
  return RunDetailSchema.parse({
    id: uuid(21),
    sandboxId: SANDBOX,
    caseId: uuid(20),
    caseStatus: 'needs_approval',
    caseVersion: 2,
    definitionName: 'supply-v1',
    definitionVersion: 'v1',
    status,
    waitReason: null,
    effectiveAt: NOW,
    activeMsLimit: 300_000,
    activeMsUsed: 1000,
    deadlineAt: '2026-12-07T12:00:00.000Z',
    createdAt: NOW,
    updatedAt: NOW,
    steps: [],
    ...overrides,
  });
}

function caseDetail(overrides: Partial<CaseDetail> = {}): CaseDetail {
  return CaseDetailSchema.parse({
    id: uuid(20),
    sandboxId: SANDBOX,
    title: 'Toured case',
    summary: null,
    status: 'needs_approval',
    version: 2,
    terminalReason: null,
    entityRefs: [],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  });
}

function proposalDetail(
  status: ActionProposalDetail['proposal']['status'] = 'pending_approval',
  requiredRoles: ActionProposalDetail['revision']['requiredRoles'] = ['approver_ops'],
): ActionProposalDetail {
  return ActionProposalDetailSchema.parse({
    proposal: {
      id: uuid(31),
      caseId: uuid(20),
      sandboxId: SANDBOX,
      currentRevisionId: uuid(32),
      status,
      createdAt: NOW,
      updatedAt: NOW,
    },
    revision: {
      id: uuid(32),
      proposalId: uuid(31),
      revisionNumber: 1,
      planHash: HASH,
      state: status,
      items: [
        {
          itemId: uuid(33),
          target: { system: 'nexus', type: 'case', id: uuid(20), version: 0 },
          evidenceIds: [],
          payload: {
            kind: 'case.add_internal_note',
            caseId: uuid(20),
            text: 'Rendered internally.',
          },
          dependsOnItemIds: [],
          baseExpectedVersions: [],
        },
      ],
      requiredRoles,
      policyRevision: 'northstar-v1',
      policyContentHash: HASH,
      aggregateImpact: null,
      createdBy: { kind: 'workflow', id: 'supply-v1', roles: ['operator'] },
      createdAt: NOW,
      expiresAt: '2026-12-07T12:00:00.000Z',
    },
  });
}

function progress(
  overrides: {
    readonly status?: ActionProposalDetail['proposal']['status'];
    readonly requiredRoles?: ActionProposalDetail['revision']['requiredRoles'];
    readonly filledRoles?: ActionProposalProgress['filledRoles'];
    readonly missingRoles?: ActionProposalProgress['missingRoles'];
    readonly approvalExpired?: boolean;
    readonly items?: ActionProposalProgress['items'];
  } = {},
): ActionProposalProgress {
  const status = overrides.status ?? 'pending_approval';
  const requiredRoles = overrides.requiredRoles ?? ['approver_ops'];
  return ActionProposalProgressSchema.parse({
    sandboxId: SANDBOX,
    asOf: NOW,
    detail: proposalDetail(status, requiredRoles),
    filledRoles: overrides.filledRoles ?? [],
    missingRoles: overrides.missingRoles ?? requiredRoles,
    approvalExpired: overrides.approvalExpired ?? false,
    items:
      overrides.items ??
      [
        {
          itemId: uuid(34),
          kind: 'case.add_internal_note',
          status: null,
          receipt: null,
        },
      ],
  });
}

function enterpriseItem(
  index: number,
  status: ActionProposalProgress['items'][number]['status'],
  withReceipt = false,
): ActionProposalProgress['items'][number] {
  return {
    itemId: uuid(40 + index),
    kind: 'enterprise.create_purchase_order',
    status,
    receipt: withReceipt
      ? {
          id: uuid(60 + index),
          recordedAt: NOW,
          result: { system: 'enterprise', type: 'purchase_order', id: uuid(80 + index), version: 1 },
        }
      : null,
  };
}

const SUPPLY_BINDING = {
  scenarioId: 'a-supplier-delay',
  launchId: uuid(11),
  caseId: uuid(20),
  documentId: uuid(22),
  runId: uuid(21),
  proposalId: uuid(31),
  actionRevisionId: uuid(32),
};

const OPERATOR_ROLES = ['operator', 'viewer'];
const OPS_ROLES = ['approver_ops', 'viewer'];

describe('tour checkpoint evaluation', () => {
  it('keeps a manual observation ready until Next records it', () => {
    const state = stateWith(OVERVIEW_TOUR, {}, 'orientation');
    const ready = evaluateStep(MANUAL_STEP, snapshot(), state, ['viewer'], NOW);
    expect(ready.state).toBe('ready');
    expect(ready.completed).toBe(false);
    expect(ready.applicability).toBe('true');

    const done = evaluateStep(
      MANUAL_STEP,
      snapshot(),
      { ...state, manualDoneStepIds: ['orientation'] },
      ['viewer'],
      NOW,
    );
    expect(done.state).toBe('done');
    expect(done.completed).toBe(true);
  });

  it('waits for a launch and completes it from the exact latest launch', () => {
    const state = stateWith(SUPPLY_TOUR, { scenarioId: 'a-supplier-delay' }, 'launch');
    const noLaunch = evaluateStep(LAUNCH_STEP, snapshot(), state, OPS_ROLES, NOW);
    expect(noLaunch.state).toBe('ready');
    expect(noLaunch.completed).toBe(false);

    const catalog: TourCatalogView = {
      sandbox: { id: SANDBOX, name: 'Sandbox', status: 'active', businessEffectiveAt: NOW },
      scenarios: [
        {
          id: 'a-supplier-delay',
          family: 'A',
          variantIds: ['a-supplier-delay'],
          title: 'Supplier delay',
          description: 'Replay.',
          expectedSituation: 'A supplier delay.',
          capabilities: ['deterministic'],
          mode: 'replay',
          cost: { basis: 'replay', amountMicrousd: '0', label: 'Replay' },
          operationKind: 'supply',
          liveMaximumMicrousd: '200000',
          liveEstimateStatus: 'unknown',
          liveEstimateLabel: 'Tariff-date estimate is unknown.',
          document: { filename: 'a.txt', mediaType: 'text/plain', sha256: HASH },
          supplierName: 'Supplier',
          purchaseOrderReference: 'PO-1',
          launchable: true,
          unavailableReason: null,
          latestLaunch: {
            launchId: uuid(11),
            caseId: uuid(20),
            documentId: uuid(22),
            eventId: uuid(23),
            caseStatus: 'needs_approval',
            runId: uuid(21),
            runStatus: 'queued',
            createdAt: NOW,
          },
          launchState: 'launched',
          launchMessage: null,
        },
      ],
    };
    const done = evaluateStep(
      LAUNCH_STEP,
      snapshot({ catalog }),
      { ...state, bindings: { ...state.bindings, launchId: uuid(11) } },
      OPS_ROLES,
      NOW,
    );
    expect(done.state).toBe('done');
    expect(done.completed).toBe(true);
  });

  it('shows waiting, done and safe different outcomes from the run', () => {
    const state = stateWith(SUPPLY_TOUR, SUPPLY_BINDING, 'investigate');
    const queued = evaluateStep(
      INVESTIGATE_STEP,
      snapshot({ caseDetail: caseDetail(), run: run('queued') }),
      state,
      OPS_ROLES,
      NOW,
    );
    expect(queued.state).toBe('waiting_system');
    expect(queued.completed).toBe(false);

    const waiting = evaluateStep(
      INVESTIGATE_STEP,
      snapshot({
        caseDetail: caseDetail(),
        run: run('waiting_approval', {
          waitReason: {
            kind: 'approval',
            proposalId: uuid(31),
            actionRevisionId: uuid(32),
          },
        }),
      }),
      state,
      OPS_ROLES,
      NOW,
    );
    expect(waiting.state).toBe('done');

    const failed = evaluateStep(
      INVESTIGATE_STEP,
      snapshot({ caseDetail: caseDetail(), run: run('failed') }),
      state,
      OPS_ROLES,
      NOW,
    );
    expect(failed.state).toBe('different_outcome');
    expect(failed.completed).toBe(false);

    const escalated = evaluateStep(
      INVESTIGATE_STEP,
      snapshot({ caseDetail: caseDetail({ status: 'escalated' }) }),
      state,
      OPS_ROLES,
      NOW,
    );
    expect(escalated.state).toBe('different_outcome');
  });

  it('rejects proposal facts whose case does not match the binding', () => {
    const state = stateWith(SUPPLY_TOUR, SUPPLY_BINDING, 'approve');
    const foreign = progress();
    const evaluation = evaluateStep(
      APPROVE_STEP,
      snapshot({
        caseDetail: caseDetail(),
        proposal: {
          ...foreign,
          detail: {
            ...foreign.detail,
            proposal: { ...foreign.detail.proposal, caseId: uuid(99) },
          },
        },
      }),
      state,
      OPS_ROLES,
      NOW,
    );
    expect(evaluation.completed).toBe(false);
    expect(evaluation.state).toBe('ready');
  });

  it('never treats absent or failed proposal reads as a false condition', () => {
    const state = stateWith(SUPPLY_TOUR, SUPPLY_BINDING, 'approve');
    const failedOnce = evaluateStep(
      APPROVE_STEP,
      snapshot({ caseDetail: caseDetail(), failedFacts: ['proposal'], consecutiveFailures: 1 }),
      state,
      OPS_ROLES,
      NOW,
    );
    expect(failedOnce.state).toBe('waiting_system');
    expect(failedOnce.completed).toBe(false);

    const failedThrice = evaluateStep(
      APPROVE_STEP,
      snapshot({ caseDetail: caseDetail(), failedFacts: ['proposal'], consecutiveFailures: 3 }),
      state,
      OPS_ROLES,
      NOW,
    );
    expect(failedThrice.state).toBe('status_unavailable');
  });

  it('enters waiting_system for a pending secondary proposal on a running workflow', () => {
    const state = stateWith(
      SUPPLY_TOUR,
      { scenarioId: 'a-supplier-delay', launchId: uuid(11), caseId: uuid(20), documentId: uuid(22), runId: uuid(21) },
      'approve',
    );
    const evaluation = evaluateStep(
      APPROVE_STEP,
      snapshot({ caseDetail: caseDetail(), run: run('running') }),
      state,
      OPS_ROLES,
      NOW,
    );
    expect(evaluation.state).toBe('waiting_system');
    expect(evaluation.completed).toBe(false);
  });

  it('completes role steps from filled decisions independent of queue membership', () => {
    const state = stateWith(SUPPLY_TOUR, SUPPLY_BINDING, 'ops-approval');
    const filled = evaluateStep(
      OPS_ROLE_STEP,
      snapshot({
        caseDetail: caseDetail(),
        run: run('waiting_approval'),
        proposal: progress({ filledRoles: ['approver_ops'], missingRoles: [] }),
      }),
      state,
      ['viewer'],
      NOW,
    );
    expect(filled.state).toBe('done');
    expect(filled.completed).toBe(true);
    expect(filled.filledRoles).toEqual(['approver_ops']);
  });

  it('computes applicability without skipping on unknown facts', () => {
    const state = stateWith(CUSTOMER_TOUR, { caseId: uuid(20) }, 'variant');
    expect(
      evaluateStep(VARIANTS_STEP, snapshot(), state, ['viewer'], NOW).applicability,
    ).toBe('unknown');
    expect(
      evaluateStep(VARIANTS_STEP, snapshot(), state, ['viewer'], NOW).state,
    ).toBe('status_unavailable');
    expect(
      evaluateStep(
        VARIANTS_STEP,
        snapshot(),
        { ...state, bindings: { ...state.bindings, customerTemplateId: 'damaged-item' } },
        ['viewer'],
        NOW,
      ).applicability,
    ).toBe('false');
    expect(
      evaluateStep(
        VARIANTS_STEP,
        snapshot(),
        { ...state, bindings: { ...state.bindings, customerTemplateId: 'return' } },
        ['viewer'],
        NOW,
      ).applicability,
    ).toBe('true');

    const links = evaluateStep(LINKS_STEP, snapshot(), state, ['viewer'], NOW);
    expect(links.applicability).toBe('unknown');
    const noLinks = evaluateStep(
      LINKS_STEP,
      snapshot({ caseDetail: caseDetail() }),
      state,
      ['viewer'],
      NOW,
    );
    expect(noLinks.applicability).toBe('false');
    const linksPresent = evaluateStep(
      LINKS_STEP,
      snapshot({ caseDetail: caseDetail(), linksPresent: true }),
      state,
      ['viewer'],
      NOW,
    );
    expect(linksPresent.applicability).toBe('true');
  });

  it('distinguishes a role mismatch from an already recorded completion', () => {
    const state = stateWith(SUPPLY_TOUR, SUPPLY_BINDING, 'ops-approval');
    const mismatch = evaluateStep(
      OPS_ROLE_STEP,
      snapshot({ caseDetail: caseDetail(), run: run('waiting_approval') }),
      state,
      ['viewer'],
      NOW,
    );
    expect(mismatch.state).toBe('role_mismatch');
    expect(mismatch.effectiveRequiredRole).toBe('approver_ops');

    const done = evaluateStep(
      OPS_ROLE_STEP,
      snapshot({
        caseDetail: caseDetail(),
        run: run('waiting_approval'),
        proposal: progress({ filledRoles: ['approver_ops'], missingRoles: [] }),
      }),
      state,
      ['viewer'],
      NOW,
    );
    expect(done.state).toBe('done');
  });

  it('derives a whole-plan effective role from fresh missingRoles', () => {
    const state = stateWith(SUPPLY_TOUR, SUPPLY_BINDING, 'plan-approval');
    const financeMissing = evaluateStep(
      PLAN_STEP,
      snapshot({
        caseDetail: caseDetail(),
        run: run('waiting_approval'),
        proposal: progress({
          requiredRoles: ['approver_ops', 'approver_finance'],
          filledRoles: ['approver_ops'],
          missingRoles: ['approver_finance'],
        }),
      }),
      state,
      OPS_ROLES,
      NOW,
    );
    expect(financeMissing.state).toBe('role_mismatch');
    expect(financeMissing.effectiveRequiredRole).toBe('approver_finance');
    expect(financeMissing.missingRoles).toEqual(['approver_finance']);
    expect(financeMissing.completed).toBe(false);

    const withFinance = evaluateStep(
      PLAN_STEP,
      snapshot({
        caseDetail: caseDetail(),
        run: run('waiting_approval'),
        proposal: progress({
          requiredRoles: ['approver_ops', 'approver_finance'],
          filledRoles: ['approver_ops'],
          missingRoles: ['approver_finance'],
        }),
      }),
      state,
      ['approver_finance', 'viewer'],
      NOW,
    );
    expect(withFinance.state).toBe('ready');
    expect(withFinance.status).toContain('approver_finance');

    const approved = evaluateStep(
      PLAN_STEP,
      snapshot({
        caseDetail: caseDetail(),
        run: run('waiting_approval'),
        proposal: progress({
          status: 'approved',
          requiredRoles: ['approver_ops', 'approver_finance'],
          filledRoles: ['approver_ops', 'approver_finance'],
          missingRoles: [],
        }),
      }),
      state,
      OPS_ROLES,
      NOW,
    );
    expect(approved.state).toBe('done');
  });

  it('never guesses a role when a pending plan has no missing role', () => {
    const state = stateWith(SUPPLY_TOUR, SUPPLY_BINDING, 'plan-approval');
    const evaluation = evaluateStep(
      PLAN_STEP,
      snapshot({
        caseDetail: caseDetail(),
        run: run('waiting_approval'),
        proposal: progress({
          requiredRoles: ['approver_ops'],
          filledRoles: [],
          missingRoles: [],
        }),
      }),
      state,
      OPS_ROLES,
      NOW,
    );
    expect(evaluation.effectiveRequiredRole).toBeNull();
    expect(evaluation.state).toBe('status_unavailable');
    expect(evaluation.completed).toBe(false);
  });

  it('treats expiry and terminal proposals as different outcomes', () => {
    const state = stateWith(SUPPLY_TOUR, SUPPLY_BINDING, 'approve');
    const expired = evaluateStep(
      APPROVE_STEP,
      snapshot({
        caseDetail: caseDetail(),
        proposal: progress({ approvalExpired: true }),
      }),
      state,
      OPS_ROLES,
      NOW,
    );
    expect(expired.state).toBe('different_outcome');

    const terminal: TerminalProposalDiagnostic = {
      proposalId: uuid(31),
      actionRevisionId: uuid(32),
      planHash: HASH,
      status: 'rejected',
    };
    const rejected = evaluateStep(
      APPROVE_STEP,
      snapshot({
        caseDetail: caseDetail(),
        run: run('waiting_input', {
          waitReason: { kind: 'human_input', prompt: 'Enter the invoice correction.' },
        }),
        terminalProposal: terminal,
      }),
      state,
      OPS_ROLES,
      NOW,
    );
    expect(rejected.state).toBe('different_outcome');
    expect(rejected.terminalProposal).toEqual(terminal);
  });

  it('treats a terminal current revision as different_outcome even without a diagnostic', () => {
    const state = stateWith(SUPPLY_TOUR, SUPPLY_BINDING, 'approve');
    const evaluation = evaluateStep(
      APPROVE_STEP,
      snapshot({
        caseDetail: caseDetail(),
        run: run('waiting_approval'),
        proposal: progress({
          status: 'superseded',
          filledRoles: [],
          missingRoles: ['approver_ops'],
        }),
      }),
      state,
      OPS_ROLES,
      NOW,
    );
    expect(evaluation.state).toBe('different_outcome');
    expect(evaluation.completed).toBe(false);
  });

  it('does not claim readiness when a customer binding case read fails', () => {
    const state = stateWith(CUSTOMER_TOUR, { caseId: uuid(20) }, 'create');
    const failedOnce = evaluateStep(
      CREATE_STEP,
      snapshot({ failedFacts: ['case'], consecutiveFailures: 1 }),
      state,
      OPERATOR_ROLES,
      NOW,
    );
    expect(failedOnce.state).toBe('waiting_system');
    expect(failedOnce.completed).toBe(false);

    const failedThrice = evaluateStep(
      CREATE_STEP,
      snapshot({ failedFacts: ['case'], consecutiveFailures: 3 }),
      state,
      OPERATOR_ROLES,
      NOW,
    );
    expect(failedThrice.state).toBe('status_unavailable');
  });

  it('lets a verified completion outrank a failed case read', () => {
    const state = stateWith(SUPPLY_TOUR, SUPPLY_BINDING, 'ops-approval');
    const evaluation = evaluateStep(
      OPS_ROLE_STEP,
      snapshot({
        failedFacts: ['case'],
        failedStatuses: [{ fact: 'case', status: 500 }],
        run: run('waiting_approval'),
        proposal: progress({ filledRoles: ['approver_ops'], missingRoles: [] }),
      }),
      state,
      ['viewer'],
      NOW,
    );
    expect(evaluation.state).toBe('done');
    expect(evaluation.completed).toBe(true);
  });

  it('lets a verified non-happy run outrank a failed case read', () => {
    const state = stateWith(SUPPLY_TOUR, SUPPLY_BINDING, 'investigate');
    const evaluation = evaluateStep(
      INVESTIGATE_STEP,
      snapshot({
        failedFacts: ['case'],
        failedStatuses: [{ fact: 'case', status: 404 }],
        run: run('failed'),
      }),
      state,
      OPS_ROLES,
      NOW,
    );
    expect(evaluation.state).toBe('different_outcome');
    expect(evaluation.completed).toBe(false);
  });

  it('treats a missing bound case as a prerequisite even when the step needs only the run', () => {
    const state = stateWith(SUPPLY_TOUR, SUPPLY_BINDING, 'investigate');
    const evaluation = evaluateStep(
      INVESTIGATE_STEP,
      snapshot({
        failedFacts: ['case'],
        failedStatuses: [{ fact: 'case', status: 404 }],
      }),
      state,
      OPS_ROLES,
      NOW,
    );
    expect(evaluation.state).toBe('prerequisite_missing');
    expect(evaluation.completed).toBe(false);
    expect(evaluation.action).toContain('tour start');
  });

  it('explains denied and missing record reads without offering readiness', () => {
    const state = stateWith(SUPPLY_TOUR, SUPPLY_BINDING, 'ops-approval');
    const denied = evaluateStep(
      OPS_ROLE_STEP,
      snapshot({
        caseDetail: caseDetail(),
        failedFacts: ['proposal'],
        failedStatuses: [{ fact: 'proposal', status: 403 }],
      }),
      state,
      OPS_ROLES,
      NOW,
    );
    expect(denied.state).toBe('status_unavailable');
    expect(denied.action).toContain('role');
    expect(denied.completed).toBe(false);

    const missing = evaluateStep(
      OPS_ROLE_STEP,
      snapshot({
        caseDetail: caseDetail(),
        failedFacts: ['proposal'],
        failedStatuses: [{ fact: 'proposal', status: 404 }],
      }),
      state,
      OPS_ROLES,
      NOW,
    );
    expect(missing.state).toBe('prerequisite_missing');
    expect(missing.action).toContain('tour start');
    expect(missing.completed).toBe(false);
  });

  it('requires explicit resume for B corrections and accepts the exact C input', () => {
    const correctionState = stateWith(
      RECON_TOUR,
      {
        scenarioId: 'b-invoice-reconciliation',
        launchId: uuid(11),
        caseId: uuid(20),
        documentId: uuid(22),
        runId: uuid(21),
      },
      'correction',
    );
    const document = {
      documentId: uuid(22),
      caseId: uuid(20),
      versionId: uuid(23),
      extractedDocumentId: uuid(22),
      extractedVersionId: uuid(23),
      authoredByKind: 'human' as const,
      revisionStatus: 'corrected' as const,
      invoiceNumber: 'INV-42',
      reviewRequired: false,
    };
    const saved = evaluateStep(
      CORRECTION_STEP,
      snapshot({
        caseDetail: caseDetail(),
        run: run('waiting_input', {
          waitReason: { kind: 'human_input', prompt: 'Correct the invoice.' },
        }),
        document,
      }),
      correctionState,
      OPERATOR_ROLES,
      NOW,
    );
    expect(saved.state).toBe('ready');
    expect(saved.action).toContain('Resume workflow');
    expect(saved.completed).toBe(false);

    const resumed = evaluateStep(
      CORRECTION_STEP,
      snapshot({
        caseDetail: caseDetail(),
        run: run('queued'),
        document,
      }),
      correctionState,
      OPERATOR_ROLES,
      NOW,
    );
    expect(resumed.state).toBe('done');

    const intakeState = stateWith(
      CUSTOMER_TOUR,
      { caseId: uuid(20), runId: uuid(21), customerTemplateId: 'return' },
      'intake',
    );
    const input = evaluateStep(
      C_INPUT_STEP,
      snapshot({
        caseDetail: caseDetail(),
        run: run('waiting_approval'),
        customerInput: {
          caseId: uuid(20),
          runId: uuid(21),
          artifact: 'supply_human_input',
          fields: {
            intent: 'return',
            message: 'Return six units.',
            customer_reference: 'CUS-HARBORVIEW',
          },
        },
      }),
      intakeState,
      OPERATOR_ROLES,
      NOW,
    );
    expect(input.state).toBe('done');

    const missingFields = evaluateStep(
      C_INPUT_STEP,
      snapshot({
        caseDetail: caseDetail(),
        customerInput: {
          caseId: uuid(20),
          runId: uuid(21),
          artifact: 'supply_human_input',
          fields: { intent: 'return' },
        },
      }),
      intakeState,
      OPERATOR_ROLES,
      NOW,
    );
    expect(missingFields.completed).toBe(false);
  });

  it('keeps partial receipts waiting and surfaces failed receipts honestly', () => {
    const state = stateWith(SUPPLY_TOUR, SUPPLY_BINDING, 'effect');
    const partial = evaluateStep(
      EFFECT_STEP,
      snapshot({
        caseDetail: caseDetail(),
        proposal: progress({ items: [enterpriseItem(1, 'succeeded', true), enterpriseItem(2, 'pending')] }),
      }),
      state,
      ['viewer'],
      NOW,
    );
    expect(partial.state).toBe('waiting_system');
    expect(partial.completed).toBe(false);
    expect(partial.receiptCount).toBe(1);

    const complete = evaluateStep(
      EFFECT_STEP,
      snapshot({
        caseDetail: caseDetail(),
        proposal: progress({
          status: 'approved',
          items: [enterpriseItem(1, 'succeeded', true), enterpriseItem(2, 'succeeded', true)],
        }),
      }),
      state,
      ['viewer'],
      NOW,
    );
    expect(complete.state).toBe('done');
    expect(complete.receiptCount).toBe(2);

    const failed = evaluateStep(
      EFFECT_STEP,
      snapshot({
        proposal: progress({
          items: [enterpriseItem(1, 'succeeded', true), enterpriseItem(2, 'permanent_failure')],
        }),
      }),
      state,
      ['viewer'],
      NOW,
    );
    expect(failed.state).toBe('different_outcome');
    expect(failed.receiptCount).toBe(1);
  });

  it('reports a sandbox mismatch as a missing prerequisite', () => {
    const state = stateWith(SUPPLY_TOUR, SUPPLY_BINDING, 'effect');
    const evaluation = evaluateStep(
      EFFECT_STEP,
      snapshot({ sandboxId: OTHER_SANDBOX }),
      state,
      ['viewer'],
      NOW,
    );
    expect(evaluation.state).toBe('prerequisite_missing');
  });
});

describe('smart resume suggestions', () => {
  it('routes waiting input, waiting dependency and running workflows to exact steps', () => {
    const customerState = stateWith(
      CUSTOMER_TOUR,
      { caseId: uuid(20), runId: uuid(21), customerTemplateId: 'return' },
      'intake',
    );
    const waitingInput = findResumeSuggestion({
      tour: CUSTOMER_TOUR,
      snapshot: snapshot({
        caseDetail: caseDetail(),
        run: run('waiting_input', {
          waitReason: { kind: 'human_input', prompt: 'Enter the request.' },
        }),
      }),
      state: customerState,
      roles: OPERATOR_ROLES,
      now: NOW,
    });
    expect(waitingInput.stepId).toBe('intake');

    const waitingDependency = findResumeSuggestion({
      tour: CUSTOMER_TOUR,
      snapshot: snapshot({
        caseDetail: caseDetail(),
        run: run('waiting_dependency'),
      }),
      state: customerState,
      roles: OPERATOR_ROLES,
      now: NOW,
    });
    expect(waitingDependency.stepId).toBe('links');

    const running = findResumeSuggestion({
      tour: SUPPLY_TOUR,
      snapshot: snapshot({
        caseDetail: caseDetail(),
        run: run('running'),
      }),
      state: stateWith(SUPPLY_TOUR, SUPPLY_BINDING, 'approve'),
      roles: OPS_ROLES,
      now: NOW,
    });
    expect(running.stepId).toBe('investigate');
  });

  it('suggests the B correction step while the workflow waits for input', () => {
    const suggestion = findResumeSuggestion({
      tour: RECON_TOUR,
      snapshot: snapshot({
        caseDetail: caseDetail(),
        run: run('waiting_input', {
          waitReason: { kind: 'human_input', prompt: 'Correct the invoice.' },
        }),
      }),
      state: stateWith(
        RECON_TOUR,
        {
          scenarioId: 'b-invoice-reconciliation',
          launchId: uuid(11),
          caseId: uuid(20),
          documentId: uuid(22),
          runId: uuid(21),
        },
        'correction',
      ),
      roles: OPERATOR_ROLES,
      now: NOW,
    });
    expect(suggestion.stepId).toBe('correction');
  });

  it('does not suggest another approval after a terminal proposal', () => {
    const terminal: TerminalProposalDiagnostic = {
      proposalId: uuid(31),
      actionRevisionId: uuid(32),
      planHash: HASH,
      status: 'expired',
    };
    const suggestion = findResumeSuggestion({
      tour: CUSTOMER_TOUR,
      snapshot: snapshot({ terminalProposal: terminal }),
      state: stateWith(CUSTOMER_TOUR, { caseId: uuid(20) }, 'intake'),
      roles: OPS_ROLES,
      now: NOW,
    });
    expect(suggestion.stepId).toBe('trace');
    expect(suggestion.reason).toContain('terminal');
  });

  it('keeps stored progress when facts are unknown and suggests the effect when executed', () => {
    const unknown = findResumeSuggestion({
      tour: SUPPLY_TOUR,
      snapshot: snapshot({ failedFacts: ['run'] }),
      state: stateWith(SUPPLY_TOUR, SUPPLY_BINDING, 'ops-approval'),
      roles: OPS_ROLES,
      now: NOW,
    });
    expect(unknown.stepId).toBe('ops-approval');

    const executed = findResumeSuggestion({
      tour: SUPPLY_TOUR,
      snapshot: snapshot({
        caseDetail: caseDetail(),
        proposal: progress({
          status: 'approved',
          items: [enterpriseItem(1, 'succeeded', true)],
        }),
      }),
      state: stateWith(SUPPLY_TOUR, SUPPLY_BINDING, 'launch'),
      roles: OPS_ROLES,
      now: NOW,
    });
    expect(executed.stepId).toBe('effect');
  });
});

describe('polling cadence', () => {
  it('uses 4 s for system waits, 15 s for ready role steps and none for manual/done', () => {
    const waiting = evaluateStep(
      LAUNCH_STEP,
      snapshot({ failedFacts: ['catalog'], consecutiveFailures: 1 }),
      stateWith(SUPPLY_TOUR, { scenarioId: 'a-supplier-delay' }, 'launch'),
      OPS_ROLES,
      NOW,
    );
    expect(pollingIntervalForEvaluation(LAUNCH_STEP, waiting)).toBe(4000);

    const role = evaluateStep(
      OPS_ROLE_STEP,
      snapshot({ caseDetail: caseDetail(), run: run('waiting_approval') }),
      stateWith(SUPPLY_TOUR, SUPPLY_BINDING, 'ops-approval'),
      OPS_ROLES,
      NOW,
    );
    expect(pollingIntervalForEvaluation(OPS_ROLE_STEP, role)).toBe(15000);

    const manual = evaluateStep(
      MANUAL_STEP,
      snapshot(),
      stateWith(OVERVIEW_TOUR, {}, 'orientation'),
      ['viewer'],
      NOW,
    );
    expect(pollingIntervalForEvaluation(MANUAL_STEP, manual)).toBeNull();

    const done = evaluateStep(
      MANUAL_STEP,
      snapshot(),
      stateWith(OVERVIEW_TOUR, {}, 'orientation'),
      ['viewer'],
      NOW,
    );
    expect(pollingIntervalForEvaluation(MANUAL_STEP, { ...done, state: 'done' })).toBeNull();
  });
});
