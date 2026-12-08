import { describe, expect, it } from 'vitest';
import {
  ActionProposalProgressSchema,
  CaseDetailSchema,
  DemoTourSchema,
  RunDetailSchema,
  type ActionProposalProgress,
  type CaseDetail,
  type DemoTourStep,
  type RunDetail,
} from '@nexus/contracts';
import { emptyTourBindings, type DemoTourState } from '@tour/tour-storage';
import { createTourState } from '@tour/tour-state';
import {
  createTourPoller,
  type TourCycleResult,
  type TourPollingClock,
} from '../../apps/web/src/features/tour/tour-polling.js';
import {
  createTourReader,
  loadTourSnapshot,
  planTourReads,
} from '../../apps/web/src/features/tour/tour-reader.js';
import { evaluateStep } from '../../apps/web/src/features/tour/tour-conditions.js';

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
      {
        id,
        title: `Step ${id}`,
        target,
        requiredRole: 'viewer',
        actionKind: 'observe',
        action: 'Observe the screen.',
        context: 'Context.',
        purpose: 'Purpose.',
        demonstrates: { text: 'Behavior', tags: ['deterministic'] },
        lookFor: ['Something'],
        anchors: [],
        completion,
        ...extra,
      },
      {
        id: `${id}-tail`,
        title: 'Tail',
        target: { screen: 'dashboard' },
        requiredRole: 'viewer',
        actionKind: 'observe',
        action: 'Observe.',
        context: 'Context.',
        purpose: 'Purpose.',
        demonstrates: { text: 'Behavior', tags: ['deterministic'] },
        lookFor: ['Something'],
        anchors: [],
        completion: { kind: 'manual' },
      },
    ],
  }).steps[0]!;
}

const LAUNCH_STEP = step('launch', { kind: 'launch_recorded' }, {
  screen: 'demo.catalog',
  scenarioId: 'a-supplier-delay',
});
const EFFECT_STEP = step('effect', { kind: 'execution_recorded' }, {
  screen: 'case',
  tab: 'history',
});
const OPS_STEP = step(
  'ops',
  { kind: 'role_filled', role: 'approver_ops' },
  { screen: 'approvals.proposal' },
  { actionKind: 'approve', requiredRole: 'approver_ops' },
);
const CORRECTION_STEP = step(
  'correction',
  { kind: 'human_input_recorded', source: 'document_correction', resumeRequired: true },
  { screen: 'document' },
  { actionKind: 'fill', requiredRole: 'operator' },
);
const INTAKE_STEP = step(
  'intake',
  { kind: 'human_input_recorded', source: 'case_input', resumeRequired: false },
  { screen: 'case', tab: 'actions' },
  { actionKind: 'fill', requiredRole: 'operator' },
);
const MANUAL_STEP = step('orientation', { kind: 'manual' });

const SUPPLY_TOUR_ID = 'supply-5m';
const TOUR_FOR_STATE = DemoTourSchema.parse({
  id: SUPPLY_TOUR_ID,
  title: 'Supply',
  summary: 'Supply tour.',
  durationLabel: '5 min',
  binding: { kind: 'launch', scenarioId: 'a-supplier-delay' },
  accounts: [{ username: 'f76.operator', role: 'operator' }],
  prerequisites: [],
  steps: [LAUNCH_STEP, EFFECT_STEP],
});

function stateFor(stepId: string): DemoTourState {
  return createTourState({
    sandboxId: SANDBOX,
    tour: TOUR_FOR_STATE,
    now: NOW,
    stepId,
    bindings: {
      ...emptyTourBindings(),
      scenarioId: 'a-supplier-delay',
      launchId: uuid(11),
      caseId: uuid(20),
      documentId: uuid(22),
      runId: uuid(21),
      proposalId: uuid(31),
      actionRevisionId: uuid(32),
    },
  });
}

function caseJson(): CaseDetail {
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
  });
}

function runJson(): RunDetail {
  return RunDetailSchema.parse({
    id: uuid(21),
    sandboxId: SANDBOX,
    caseId: uuid(20),
    caseStatus: 'needs_approval',
    caseVersion: 2,
    definitionName: 'supply-v1',
    definitionVersion: 'v1',
    status: 'waiting_approval',
    waitReason: null,
    effectiveAt: NOW,
    activeMsLimit: 300_000,
    activeMsUsed: 1000,
    deadlineAt: '2026-12-07T12:00:00.000Z',
    createdAt: NOW,
    updatedAt: NOW,
    steps: [],
  });
}

function progressJson(): ActionProposalProgress {
  return ActionProposalProgressSchema.parse({
    sandboxId: SANDBOX,
    asOf: NOW,
    detail: {
      proposal: {
        id: uuid(31),
        caseId: uuid(20),
        sandboxId: SANDBOX,
        currentRevisionId: uuid(32),
        status: 'pending_approval',
        createdAt: NOW,
        updatedAt: NOW,
      },
      revision: {
        id: uuid(32),
        proposalId: uuid(31),
        revisionNumber: 1,
        planHash: HASH,
        state: 'pending_approval',
        items: [
          {
            itemId: uuid(33),
            target: { system: 'nexus', type: 'case', id: uuid(20), version: 0 },
            evidenceIds: [],
            payload: { kind: 'case.add_internal_note', caseId: uuid(20), text: 'Note.' },
            dependsOnItemIds: [],
            baseExpectedVersions: [],
          },
        ],
        requiredRoles: ['approver_ops'],
        policyRevision: 'northstar-v1',
        policyContentHash: HASH,
        aggregateImpact: null,
        createdBy: { kind: 'workflow', id: 'supply-v1', roles: ['operator'] },
        createdAt: NOW,
        expiresAt: '2026-12-07T12:00:00.000Z',
      },
    },
    filledRoles: [],
    missingRoles: ['approver_ops'],
    approvalExpired: false,
    items: [
      {
        itemId: uuid(34),
        kind: 'enterprise.create_purchase_order',
        status: null,
        receipt: null,
      },
    ],
  });
}

interface FakeResponse {
  readonly status: number;
  readonly body: unknown;
}

function fakeFetch(routes: Readonly<Record<string, FakeResponse>>): {
  fetchImpl: typeof fetch;
  calls: Array<{ method: string; path: string }>;
} {
  const calls: Array<{ method: string; path: string }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    calls.push({ method: init?.method ?? 'GET', path });
    const route = routes[path];
    const status = route?.status ?? 404;
    const body = route?.body ?? { type: 'about:blank', title: 'Not found', status };
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    };
  }) as typeof fetch;
  return { fetchImpl, calls };
}

class FakeClock implements TourPollingClock {
  time = 0;
  private nextId = 1;
  private readonly timers = new Map<number, { at: number; callback: () => void }>();

  now(): number {
    return this.time;
  }

  setTimeout(callback: () => void, delayMs: number): unknown {
    const id = this.nextId;
    this.nextId += 1;
    this.timers.set(id, { at: this.time + delayMs, callback });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(Number(handle));
  }

  nextAt(): number | null {
    const values = [...this.timers.values()].map((timer) => timer.at);
    return values.length === 0 ? null : Math.min(...values);
  }

  advance(ms: number): void {
    const target = this.time + ms;
    for (let guard = 0; guard < 100; guard += 1) {
      let dueId: number | null = null;
      let dueAt = Number.POSITIVE_INFINITY;
      for (const [id, timer] of this.timers) {
        if (timer.at <= target && timer.at < dueAt) {
          dueAt = timer.at;
          dueId = id;
        }
      }
      if (dueId === null) {
        break;
      }
      const timer = this.timers.get(dueId);
      this.timers.delete(dueId);
      if (timer === undefined) {
        continue;
      }
      this.time = timer.at;
      timer.callback();
    }
    this.time = target;
  }
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function advance(clock: FakeClock, ms: number): Promise<void> {
  clock.advance(ms);
  await flush();
  await flush();
}

describe('tour reader request paths', () => {
  it('reads the active sandbox with one same-origin GET', async () => {
    const sandbox = {
      id: SANDBOX,
      name: 'Sandbox',
      status: 'active',
      businessEffectiveAt: NOW,
    };
    const { fetchImpl, calls } = fakeFetch({
      '/api/v1/sandbox': { status: 200, body: sandbox },
    });
    const reader = createTourReader({ fetchImpl });
    const result = await reader.readSandbox();
    expect(result).toEqual({ ok: true, value: sandbox });
    expect(calls).toEqual([{ method: 'GET', path: '/api/v1/sandbox' }]);
  });

  it('stops after one read when the sandbox changed', async () => {
    const { fetchImpl, calls } = fakeFetch({
      '/api/v1/sandbox': {
        status: 200,
        body: { id: OTHER_SANDBOX, name: 'Other', status: 'active', businessEffectiveAt: NOW },
      },
    });
    const reader = createTourReader({ fetchImpl });
    const loaded = await loadTourSnapshot({
      step: EFFECT_STEP,
      state: stateFor('effect'),
      reader,
      now: NOW,
    });
    expect(loaded.sandboxChanged).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.path).toBe('/api/v1/sandbox');
  });

  it('plans only the facts a step needs', () => {
    expect(planTourReads(LAUNCH_STEP, stateFor('launch'))).toEqual([
      'sandbox',
      'catalog',
      'case',
    ]);
    expect(planTourReads(MANUAL_STEP, stateFor('launch'))).toEqual(['sandbox', 'case']);
    expect(planTourReads(OPS_STEP, stateFor('effect'))).toEqual([
      'sandbox',
      'case',
      'proposal',
      'run',
    ]);
  });

  it('reads sandbox, case, run and progress with bounded exact paths', async () => {
    const { fetchImpl, calls } = fakeFetch({
      '/api/v1/sandbox': {
        status: 200,
        body: { id: SANDBOX, name: 'Sandbox', status: 'active', businessEffectiveAt: NOW },
      },
      [`/api/v1/cases/${uuid(20)}`]: { status: 200, body: caseJson() },
      [`/api/v1/cases/${uuid(20)}/run`]: { status: 200, body: runJson() },
      [`/api/v1/proposals/${uuid(31)}/progress`]: { status: 200, body: progressJson() },
    });
    const reader = createTourReader({ fetchImpl });
    const loaded = await loadTourSnapshot({
      step: OPS_STEP,
      state: stateFor('effect'),
      reader,
      now: NOW,
    });
    expect(loaded.sandboxChanged).toBe(false);
    expect(loaded.snapshot.proposal?.detail.proposal.id).toBe(uuid(31));
    expect(calls).toHaveLength(4);
    expect(new Set(calls.map((call) => call.method))).toEqual(new Set(['GET']));
    expect(new Set(calls.map((call) => call.path))).toEqual(
      new Set([
        '/api/v1/sandbox',
        `/api/v1/cases/${uuid(20)}`,
        `/api/v1/cases/${uuid(20)}/run`,
        `/api/v1/proposals/${uuid(31)}/progress`,
      ]),
    );
  });

  it('reads a bound document and its extraction with two GETs', async () => {
    const version = {
      id: uuid(23),
      documentId: uuid(22),
      sandboxId: SANDBOX,
      caseId: uuid(20),
      blobHash: HASH,
      mediaType: 'application/pdf',
      originalFilename: 'invoice.pdf',
      sizeBytes: 10,
      pageCount: 1,
      sourceEventId: null,
      status: 'ready',
      parserVersion: 'f16-v1',
      createdAt: NOW,
    };
    const extraction = {
      latest: {
        id: uuid(25),
        documentId: uuid(22),
        documentVersionId: uuid(23),
        revisionNumber: 1,
        kind: 'invoice',
        revisionStatus: 'corrected',
        authoredByKind: 'human',
        authoredById: 'operator',
        supersedesRevisionId: null,
        fields: [
          { field: 'invoice_number', value: 'INV-42', source: null, status: 'corrected', evidenceId: null },
        ],
        reviewRequired: false,
        reviewReason: null,
        requestReason: null,
        createdAt: NOW,
      },
      previous: null,
      pages: [],
    };
    const { fetchImpl, calls } = fakeFetch({
      '/api/v1/sandbox': {
        status: 200,
        body: { id: SANDBOX, name: 'Sandbox', status: 'active', businessEffectiveAt: NOW },
      },
      [`/api/v1/cases/${uuid(20)}`]: { status: 200, body: caseJson() },
      [`/api/v1/documents/${uuid(22)}`]: { status: 200, body: version },
      [`/api/v1/documents/${uuid(22)}/extraction`]: { status: 200, body: extraction },
    });
    const reader = createTourReader({ fetchImpl });
    const loaded = await loadTourSnapshot({
      step: CORRECTION_STEP,
      state: stateFor('effect'),
      reader,
      now: NOW,
    });
    expect(calls).toHaveLength(5);
    expect(new Set(calls.map((call) => call.path))).toEqual(
      new Set([
        '/api/v1/sandbox',
        `/api/v1/cases/${uuid(20)}`,
        `/api/v1/cases/${uuid(20)}/run`,
        `/api/v1/documents/${uuid(22)}`,
        `/api/v1/documents/${uuid(22)}/extraction`,
      ]),
    );
    expect(loaded.snapshot.document?.invoiceNumber).toBe('INV-42');
    expect(loaded.snapshot.failedFacts).toEqual([]);
  });

  it('reads bounded C input evidence from the case evidence endpoint', async () => {
    const evidence = {
      items: [
        {
          id: uuid(26),
          sandboxId: SANDBOX,
          caseId: uuid(20),
          kind: 'human_input',
          sourceRef: null,
          sourceStatus: 'available',
          missingReason: null,
          contentHash: HASH,
          locator: null,
          capturedFacts: {
            artifact: 'supply_human_input',
            runId: uuid(21),
            fields: {
              intent: 'return',
              message: 'Return six units.',
              customer_reference: 'CUS-HARBORVIEW',
            },
          },
          capturedAt: NOW,
        },
      ],
    };
    const { fetchImpl, calls } = fakeFetch({
      '/api/v1/sandbox': {
        status: 200,
        body: { id: SANDBOX, name: 'Sandbox', status: 'active', businessEffectiveAt: NOW },
      },
      [`/api/v1/cases/${uuid(20)}/evidence?limit=50`]: { status: 200, body: evidence },
    });
    const reader = createTourReader({ fetchImpl });
    const loaded = await loadTourSnapshot({
      step: INTAKE_STEP,
      state: stateFor('effect'),
      reader,
      now: NOW,
    });
    expect(loaded.snapshot.customerInput?.runId).toBe(uuid(21));
    expect(calls.map((call) => call.path)).toContain(
      `/api/v1/cases/${uuid(20)}/evidence?limit=50`,
    );
  });

  it('turns a terminal bound proposal into a cleared binding and different_outcome', async () => {
    const rejected = progressJson();
    const terminalProgress = ActionProposalProgressSchema.parse({
      ...rejected,
      detail: {
        proposal: { ...rejected.detail.proposal, status: 'rejected' },
        revision: { ...rejected.detail.revision, state: 'rejected' },
      },
    });
    const { fetchImpl } = fakeFetch({
      '/api/v1/sandbox': {
        status: 200,
        body: { id: SANDBOX, name: 'Sandbox', status: 'active', businessEffectiveAt: NOW },
      },
      [`/api/v1/cases/${uuid(20)}`]: { status: 200, body: caseJson() },
      [`/api/v1/cases/${uuid(20)}/run`]: { status: 200, body: runJson() },
      [`/api/v1/proposals/${uuid(31)}/progress`]: {
        status: 200,
        body: terminalProgress,
      },
    });
    const state = stateFor('effect');
    const loaded = await loadTourSnapshot({
      step: OPS_STEP,
      state,
      reader: createTourReader({ fetchImpl }),
      now: NOW,
    });
    expect(loaded.snapshot.terminalProposal).toEqual({
      proposalId: uuid(31),
      actionRevisionId: uuid(32),
      planHash: HASH,
      status: 'rejected',
    });
    expect(loaded.bindings.proposalId).toBeNull();
    expect(loaded.bindings.actionRevisionId).toBeNull();
    const evaluation = evaluateStep(
      OPS_STEP,
      loaded.snapshot,
      state,
      ['approver_ops', 'viewer'],
      NOW,
    );
    expect(evaluation.state).toBe('different_outcome');
    expect(evaluation.completed).toBe(false);
  });

  it('discovers an eligible replacement when the bound proposal became terminal', async () => {
    const terminal = progressJson();
    const rejected = ActionProposalProgressSchema.parse({
      ...terminal,
      detail: {
        proposal: { ...terminal.detail.proposal, status: 'rejected' },
        revision: { ...terminal.detail.revision, state: 'rejected' },
      },
    });
    const replacementProposalId = uuid(41);
    const replacementRevisionId = uuid(42);
    const replacement = ActionProposalProgressSchema.parse({
      ...terminal,
      detail: {
        proposal: {
          ...terminal.detail.proposal,
          id: replacementProposalId,
          currentRevisionId: replacementRevisionId,
        },
        revision: {
          ...terminal.detail.revision,
          id: replacementRevisionId,
          proposalId: replacementProposalId,
        },
      },
    });
    const { fetchImpl } = fakeFetch({
      '/api/v1/sandbox': {
        status: 200,
        body: { id: SANDBOX, name: 'Sandbox', status: 'active', businessEffectiveAt: NOW },
      },
      [`/api/v1/cases/${uuid(20)}`]: { status: 200, body: caseJson() },
      [`/api/v1/cases/${uuid(20)}/run`]: { status: 200, body: runJson() },
      [`/api/v1/proposals/${uuid(31)}/progress`]: {
        status: 200,
        body: rejected,
      },
      [`/api/v1/cases/${uuid(20)}/proposals?limit=50`]: {
        status: 200,
        body: { items: [replacement.detail], nextCursor: null },
      },
      [`/api/v1/proposals/${replacementProposalId}/progress`]: {
        status: 200,
        body: replacement,
      },
    });
    const loaded = await loadTourSnapshot({
      step: OPS_STEP,
      state: stateFor('effect'),
      reader: createTourReader({ fetchImpl }),
      now: NOW,
    });
    expect(loaded.snapshot.terminalProposal).toBeNull();
    expect(loaded.snapshot.proposal?.detail.proposal.id).toBe(replacementProposalId);
    expect(loaded.bindings.proposalId).toBe(replacementProposalId);
    expect(loaded.bindings.actionRevisionId).toBe(replacementRevisionId);
  });

  it('reads the progress-union facts needed by other tour steps', async () => {
    const { fetchImpl, calls } = fakeFetch({
      '/api/v1/sandbox': {
        status: 200,
        body: { id: SANDBOX, name: 'Sandbox', status: 'active', businessEffectiveAt: NOW },
      },
      [`/api/v1/cases/${uuid(20)}`]: { status: 200, body: caseJson() },
      [`/api/v1/cases/${uuid(20)}/run`]: { status: 200, body: runJson() },
      [`/api/v1/proposals/${uuid(31)}/progress`]: {
        status: 200,
        body: progressJson(),
      },
    });
    const loaded = await loadTourSnapshot({
      step: MANUAL_STEP,
      state: stateFor('launch'),
      reader: createTourReader({ fetchImpl }),
      now: NOW,
      progressFacts: ['run', 'proposal'],
    });
    expect(loaded.snapshot.run?.id).toBe(uuid(21));
    expect(loaded.snapshot.proposal?.detail.proposal.id).toBe(uuid(31));
    expect(calls.map((call) => call.path)).toEqual(
      expect.arrayContaining([
        `/api/v1/cases/${uuid(20)}/run`,
        `/api/v1/proposals/${uuid(31)}/progress`,
      ]),
    );
  });

  it('surfaces a 401 so the poller can suspend instead of retrying silently', async () => {
    const { fetchImpl } = fakeFetch({
      '/api/v1/sandbox': {
        status: 200,
        body: { id: SANDBOX, name: 'Sandbox', status: 'active', businessEffectiveAt: NOW },
      },
      [`/api/v1/cases/${uuid(20)}`]: { status: 401, body: {} },
      [`/api/v1/cases/${uuid(20)}/run`]: { status: 401, body: {} },
      [`/api/v1/proposals/${uuid(31)}/progress`]: { status: 401, body: {} },
    });
    const loaded = await loadTourSnapshot({
      step: OPS_STEP,
      state: stateFor('effect'),
      reader: createTourReader({ fetchImpl }),
      now: NOW,
    });
    expect(loaded.loginRequired).toBe(true);
    expect(loaded.failedStatuses).toEqual(
      expect.arrayContaining([
        { fact: 'case', status: 401 },
        { fact: 'run', status: 401 },
        { fact: 'proposal', status: 401 },
      ]),
    );
  });

  it('treats an absent run as a null fact and a failed read as a failure', async () => {
    const sandbox = {
      id: SANDBOX,
      name: 'Sandbox',
      status: 'active',
      businessEffectiveAt: NOW,
    };
    const absent = fakeFetch({
      '/api/v1/sandbox': { status: 200, body: sandbox },
      [`/api/v1/cases/${uuid(20)}`]: { status: 200, body: caseJson() },
    });
    const absentLoaded = await loadTourSnapshot({
      step: OPS_STEP,
      state: stateFor('effect'),
      reader: createTourReader({ fetchImpl: absent.fetchImpl }),
      now: NOW,
    });
    expect(absentLoaded.snapshot.run).toBeNull();
    expect(absentLoaded.snapshot.failedFacts).not.toContain('run');

    const failing = fakeFetch({
      '/api/v1/sandbox': { status: 200, body: sandbox },
      [`/api/v1/cases/${uuid(20)}`]: { status: 500, body: {} },
      [`/api/v1/cases/${uuid(20)}/run`]: { status: 500, body: {} },
    });
    const failedLoaded = await loadTourSnapshot({
      step: OPS_STEP,
      state: stateFor('effect'),
      reader: createTourReader({ fetchImpl: failing.fetchImpl }),
      now: NOW,
    });
    expect(failedLoaded.snapshot.failedFacts).toEqual(
      expect.arrayContaining(['case', 'run', 'proposal']),
    );
  });
});

describe('tour polling scheduler', () => {
  function poller(
    clock: FakeClock,
    runCycle: (signal: AbortSignal) => Promise<TourCycleResult>,
    options: Partial<Parameters<typeof createTourPoller>[0]> = {},
  ) {
    return createTourPoller({ clock, runCycle, intervalMs: 4000, ...options });
  }

  it('runs immediately and then on the exact cadence without overlapping', async () => {
    const clock = new FakeClock();
    let inFlight = 0;
    let maxInFlight = 0;
    const pollerInstance = poller(clock, async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      inFlight -= 1;
      return { ok: true };
    });
    pollerInstance.start();
    await advance(clock, 0);
    expect(pollerInstance.stats().cycles).toBe(1);
    expect(pollerInstance.nextDelayMs()).toBe(4000);
    await advance(clock, 4000);
    expect(pollerInstance.stats().cycles).toBe(2);
    await advance(clock, 4000);
    expect(pollerInstance.stats().cycles).toBe(3);
    expect(maxInFlight).toBe(1);
    pollerInstance.stop();
  });

  it('backs off 8/16/32/60 s, caps and resets after success', async () => {
    const clock = new FakeClock();
    let fail = true;
    const pollerInstance = poller(clock, async () => ({ ok: !fail }));
    pollerInstance.start();
    await advance(clock, 0);
    expect(pollerInstance.nextDelayMs()).toBe(8000);
    await advance(clock, 8000);
    expect(pollerInstance.nextDelayMs()).toBe(16000);
    await advance(clock, 16000);
    expect(pollerInstance.nextDelayMs()).toBe(32000);
    await advance(clock, 32000);
    expect(pollerInstance.nextDelayMs()).toBe(60000);
    await advance(clock, 60000);
    expect(pollerInstance.nextDelayMs()).toBe(60000);
    expect(pollerInstance.stats().statusUnavailable).toBe(true);
    fail = false;
    await advance(clock, 60000);
    expect(pollerInstance.stats().consecutiveFailures).toBe(0);
    expect(pollerInstance.nextDelayMs()).toBe(4000);
    pollerInstance.stop();
  });

  it('pauses while hidden and validates immediately on visible return', async () => {
    const clock = new FakeClock();
    let visible = false;
    const pollerInstance = poller(clock, async () => ({ ok: true }), {
      isVisible: () => visible,
    });
    pollerInstance.start();
    await advance(clock, 5000);
    expect(pollerInstance.stats().cycles).toBe(0);
    expect(pollerInstance.stats().visibleWaitMs).toBe(0);
    visible = true;
    pollerInstance.visibilityChanged();
    await advance(clock, 0);
    expect(pollerInstance.stats().cycles).toBe(1);
    pollerInstance.stop();
  });

  it('stops at the finite wait window and restarts on retry', async () => {
    const clock = new FakeClock();
    const pollerInstance = poller(clock, async () => ({ ok: true }), {
      maxWaitMs: 8000,
      slowAfterMs: 4000,
    });
    pollerInstance.start();
    await advance(clock, 0);
    await advance(clock, 4000);
    await advance(clock, 4000);
    expect(pollerInstance.stats().cycles).toBe(2);
    expect(pollerInstance.stats().timedOut).toBe(true);
    expect(pollerInstance.nextDelayMs()).toBeNull();
    expect(pollerInstance.stats().slow).toBe(true);

    pollerInstance.retry();
    await advance(clock, 0);
    expect(pollerInstance.stats().cycles).toBe(3);
    expect(pollerInstance.stats().timedOut).toBe(false);
    expect(pollerInstance.stats().visibleWaitMs).toBe(0);
    pollerInstance.stop();
  });

  it('projects slow and timed-out stats and refreshes once after a stopped poll', async () => {
    const clock = new FakeClock();
    const projected: Array<{ slow: boolean; timedOut: boolean }> = [];
    const pollerInstance = poller(clock, async () => ({ ok: true }), {
      maxWaitMs: 8000,
      slowAfterMs: 4000,
      onStats: (stats) =>
        projected.push({ slow: stats.slow, timedOut: stats.timedOut }),
    });
    pollerInstance.start();
    await advance(clock, 0);
    await advance(clock, 4000);
    await advance(clock, 4000);
    expect(projected).toContainEqual({ slow: true, timedOut: false });
    expect(projected.at(-1)).toEqual({ slow: true, timedOut: true });

    pollerInstance.stop();
    pollerInstance.refreshOnce();
    await advance(clock, 0);
    expect(pollerInstance.stats().cycles).toBe(3);
    expect(pollerInstance.nextDelayMs()).toBeNull();
  });

  it('re-arms a stopped poller when a refresh needs a periodic cadence', async () => {
    const clock = new FakeClock();
    const pollerInstance = poller(clock, async () => ({ ok: true }));
    pollerInstance.stop();
    pollerInstance.updateInterval(4000);
    await advance(clock, 0);
    expect(pollerInstance.stats().cycles).toBe(1);
    expect(pollerInstance.nextDelayMs()).toBe(4000);
    pollerInstance.stop();
  });

  it('suspends on a required login and ignores a stale epoch', async () => {
    const clock = new FakeClock();
    const loginPoller = poller(clock, async () => ({ ok: false, loginRequired: true }));
    loginPoller.start();
    await advance(clock, 0);
    expect(loginPoller.stats().loginRequired).toBe(true);
    expect(loginPoller.isRunning()).toBe(false);
    expect(loginPoller.nextDelayMs()).toBeNull();
    await advance(clock, 60000);
    expect(loginPoller.stats().cycles).toBe(1);

    const staleClock = new FakeClock();
    let current = true;
    const stalePoller = poller(staleClock, async () => ({ ok: true }), {
      isCurrent: () => current,
    });
    stalePoller.start();
    await advance(staleClock, 0);
    expect(stalePoller.stats().cycles).toBe(1);
    current = false;
    await advance(staleClock, 4000);
    expect(stalePoller.stats().cycles).toBe(1);
    expect(stalePoller.isRunning()).toBe(false);
  });

  it('honours a retry requested during an in-flight cycle with an immediate re-read', async () => {
    const clock = new FakeClock();
    const releaseRef: { current: (() => void) | null } = { current: null };
    let calls = 0;
    const pollerInstance = poller(clock, async () => {
      calls += 1;
      if (calls === 1) {
        await new Promise<void>((resolve) => {
          releaseRef.current = resolve;
        });
      }
      return { ok: true };
    });
    pollerInstance.start();
    await advance(clock, 0);
    expect(calls).toBe(1);
    pollerInstance.retry();
    expect(pollerInstance.nextDelayMs()).toBeNull();
    releaseRef.current?.();
    await flush();
    await flush();
    expect(pollerInstance.nextDelayMs()).toBe(0);
    await advance(clock, 0);
    expect(calls).toBe(2);
    pollerInstance.stop();
  });

  it('aborts an in-flight cycle when the tab becomes hidden without counting a failure', async () => {
    const clock = new FakeClock();
    let visible = true;
    let observedSignal: AbortSignal | null = null;
    let aborted = false;
    const pollerInstance = poller(
      clock,
      async (signal) => {
        observedSignal = signal;
        await new Promise<void>((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              aborted = true;
              resolve();
            },
            { once: true },
          );
        });
        return { ok: false };
      },
      { isVisible: () => visible },
    );
    pollerInstance.start();
    await advance(clock, 0);
    expect(observedSignal).not.toBeNull();
    expect((observedSignal as AbortSignal | null)?.aborted).toBe(false);

    visible = false;
    pollerInstance.visibilityChanged();
    await flush();
    await flush();

    expect(aborted).toBe(true);
    expect(pollerInstance.stats().failures).toBe(0);
    expect(pollerInstance.stats().consecutiveFailures).toBe(0);
    expect(pollerInstance.stats().cycles).toBe(1);
    expect(pollerInstance.nextDelayMs()).toBe(1000);
    pollerInstance.stop();
  });

  it('aborts an in-flight cycle on stop', async () => {
    const clock = new FakeClock();
    let observedSignal: AbortSignal | null = null;
    const pollerInstance = poller(clock, async (signal) => {
      observedSignal = signal;
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return { ok: false };
    });
    pollerInstance.start();
    await advance(clock, 0);
    expect(observedSignal).not.toBeNull();

    pollerInstance.stop();
    await flush();
    await flush();

    expect((observedSignal as AbortSignal | null)?.aborted).toBe(true);
    expect(pollerInstance.stats().failures).toBe(0);
  });

  it('re-arms the immediate visible validation when an aborted cycle settles', async () => {
    const clock = new FakeClock();
    let visible = true;
    let release: (() => void) | null = null;
    const pollerInstance = poller(
      clock,
      async (signal) => {
        await new Promise<void>((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              release = resolve;
            },
            { once: true },
          );
        });
        return { ok: false };
      },
      { isVisible: () => visible },
    );
    pollerInstance.start();
    await advance(clock, 0);
    visible = false;
    pollerInstance.visibilityChanged();
    expect(release).not.toBeNull();

    visible = true;
    pollerInstance.visibilityChanged();
    expect(pollerInstance.nextDelayMs()).toBe(0);

    (release as (() => void) | null)?.();
    await flush();
    await flush();

    expect(pollerInstance.nextDelayMs()).toBe(0);
    pollerInstance.stop();
  });

  it('aborts a one-shot refresh when hidden while the poller is stopped', async () => {
    const clock = new FakeClock();
    let visible = true;
    let observedSignal: AbortSignal | null = null;
    const pollerInstance = poller(
      clock,
      async (signal) => {
        observedSignal = signal;
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return { ok: true };
      },
      { isVisible: () => visible },
    );
    pollerInstance.stop();
    pollerInstance.refreshOnce();
    await flush();
    expect(observedSignal).not.toBeNull();

    visible = false;
    pollerInstance.visibilityChanged();
    await flush();
    await flush();

    expect((observedSignal as AbortSignal | null)?.aborted).toBe(true);
  });

  it('keeps a shared cycle running when the caller defers the hidden abort', async () => {
    const clock = new FakeClock();
    let visible = true;
    let observedSignal: AbortSignal | null = null;
    let release: (() => void) | null = null;
    const pollerInstance = poller(
      clock,
      async (signal) => {
        observedSignal = signal;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { ok: true };
      },
      { isVisible: () => visible, shouldAbortCycle: () => false },
    );
    pollerInstance.start();
    await advance(clock, 0);
    visible = false;
    pollerInstance.visibilityChanged();

    expect((observedSignal as AbortSignal | null)?.aborted).toBe(false);
    (release as (() => void) | null)?.();
    await flush();
    await flush();
    expect(pollerInstance.stats().cycles).toBe(1);
    pollerInstance.stop();
  });

  it('makes zero cycles while no tour is active', async () => {
    const clock = new FakeClock();
    const pollerInstance = poller(clock, async () => ({ ok: true }));
    await advance(clock, 120_000);
    expect(pollerInstance.stats().cycles).toBe(0);
    expect(pollerInstance.nextDelayMs()).toBeNull();
    expect(pollerInstance.isRunning()).toBe(false);
  });
});
