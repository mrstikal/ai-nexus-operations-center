import { describe, expect, it } from 'vitest';
import {
  ActionProposalDetailSchema,
  CaseDetailSchema,
  DemoCatalogScenarioSchema,
  DemoTourSchema,
  type ActionProposalDetail,
  type CaseDetail,
  type DemoCatalogScenario,
  type DemoLaunchStatus,
  type DemoTour,
  type DemoTourStep,
  type SandboxSummary,
} from '@nexus/contracts';
import {
  DEMO_TOUR_STORAGE_KEY,
  DEMO_TOUR_STORAGE_MAX_BYTES,
  clearTourState,
  emptyTourBindings,
  getSessionStorage,
  readTourState,
  writeTourState,
  type DemoTourBindings,
  type DemoTourState,
} from '../../apps/web/src/features/tour/tour-storage.js';
import {
  applyProposalDiscovery,
  bindCustomerCaseExplicit,
  captureCustomerCandidate,
  captureLaunchBinding,
  discoverTourProposal,
  restartTourBindings,
  tourBindingsAreCompatible,
  type ProposalDiscoveryResult,
  type TourCustomerReader,
  type TourProposalPage,
  type TourProposalReader,
} from '../../apps/web/src/features/tour/tour-bindings.js';
import {
  completeManualStep,
  createEpochGuard,
  createTourState,
  finishTour,
  reconcileStoredTour,
  restartTour,
  restoredTourMatchesSandbox,
  setTourCollapsed,
  visitStep,
} from '../../apps/web/src/features/tour/tour-state.js';

const SANDBOX = '00000000-0000-4000-8000-000000000001';
const OTHER_SANDBOX = '00000000-0000-4000-8000-000000000002';
const NOW = '2026-12-06T12:00:00.000Z';
const HASH = 'a'.repeat(64);

function uuid(value: number): string {
  return `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
}

function tourStep(
  id: string,
  completion: DemoTourStep['completion'],
  target: DemoTourStep['target'] = { screen: 'dashboard' },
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
  };
}

const OVERVIEW_TOUR: DemoTour = DemoTourSchema.parse({
  id: 'overview-60s',
  title: 'Overview',
  summary: 'Overview tour.',
  durationLabel: '60 s',
  binding: { kind: 'none' },
  accounts: [{ username: 'f75.operator', role: 'operator' }],
  prerequisites: [],
  steps: [
    tourStep('orientation', { kind: 'manual' }),
    tourStep('catalog', { kind: 'manual' }),
  ],
});

const SUPPLY_TOUR: DemoTour = DemoTourSchema.parse({
  id: 'supply-5m',
  title: 'Supply',
  summary: 'Supply tour.',
  durationLabel: '5 min',
  binding: { kind: 'launch', scenarioId: 'a-supplier-delay' },
  accounts: [{ username: 'f75.operator', role: 'operator' }],
  prerequisites: [],
  steps: [
    tourStep('launch', { kind: 'launch_recorded' }, {
      screen: 'demo.catalog',
      scenarioId: 'a-supplier-delay',
    }),
    tourStep('effect', { kind: 'execution_recorded' }, {
      screen: 'case',
      tab: 'history',
    }),
  ],
});

const CUSTOMER_TOUR: DemoTour = DemoTourSchema.parse({
  id: 'customer-5m',
  title: 'Customer',
  summary: 'Customer tour.',
  durationLabel: '5 min',
  binding: { kind: 'customer_case', customerTemplateIds: ['return', 'damaged-item'] },
  accounts: [{ username: 'f75.operator', role: 'operator' }],
  prerequisites: [],
  steps: [
    tourStep('create', { kind: 'customer_case_bound' }, { screen: 'demo.customer' }),
    tourStep(
      'intake',
      { kind: 'human_input_recorded', source: 'case_input', resumeRequired: false },
      { screen: 'case', tab: 'actions' },
    ),
  ],
});

class MemoryStorage {
  private readonly entries = new Map<string, string>();

  get length(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }

  getItem(key: string): string | null {
    return this.entries.get(key) ?? null;
  }

  key(index: number): string | null {
    return [...this.entries.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    this.entries.delete(key);
  }

  setItem(key: string, value: string): void {
    this.entries.set(key, value);
  }
}

function overviewState(): DemoTourState {
  return createTourState({ sandboxId: SANDBOX, tour: OVERVIEW_TOUR, now: NOW });
}

function supplyBindings(
  overrides: Partial<DemoTourBindings> = {},
): DemoTourBindings {
  return {
    ...emptyTourBindings(),
    scenarioId: 'a-supplier-delay',
    launchId: uuid(11),
    caseId: uuid(12),
    documentId: uuid(13),
    ...overrides,
  };
}

function launchStatus(overrides: Partial<DemoLaunchStatus> = {}): DemoLaunchStatus {
  return {
    launchId: uuid(11),
    caseId: uuid(12),
    documentId: uuid(13),
    eventId: uuid(14),
    caseStatus: 'needs_approval',
    runId: null,
    runStatus: null,
    createdAt: NOW,
    ...overrides,
  };
}

function catalogWithScenario(
  scenarioId: string,
  latestLaunch: DemoLaunchStatus | null,
  sandbox: SandboxSummary | null = {
    id: SANDBOX,
    name: 'Test sandbox',
    status: 'active',
    businessEffectiveAt: NOW,
  },
): { sandbox: SandboxSummary | null; scenarios: readonly DemoCatalogScenario[] } {
  const scenario = DemoCatalogScenarioSchema.parse({
    id: scenarioId,
    family: 'A',
    variantIds: [scenarioId],
    title: 'Supplier delay',
    description: 'A bounded replay scenario.',
    expectedSituation: 'A supplier delay.',
    capabilities: ['deterministic'],
    mode: 'replay',
    cost: { basis: 'replay', amountMicrousd: '0', label: 'Replay only' },
    operationKind: 'supply',
    liveMaximumMicrousd: '200000',
    liveEstimateStatus: 'unknown',
    liveEstimateLabel: 'Tariff-date estimate is unknown.',
    document: {
      filename: 'delay.txt',
      mediaType: 'text/plain',
      sha256: HASH,
    },
    supplierName: 'Supplier',
    purchaseOrderReference: 'PO-2026-1001',
    launchable: true,
    unavailableReason: null,
    latestLaunch,
    launchState: latestLaunch === null ? 'fresh' : 'launched',
    launchMessage: null,
  });
  return { sandbox, scenarios: [scenario] };
}

function customerCase(caseId: string, sandboxId = SANDBOX): CaseDetail {
  return CaseDetailSchema.parse({
    id: caseId,
    sandboxId,
    title: 'Customer request',
    summary: null,
    status: 'needs_input',
    version: 1,
    terminalReason: null,
    entityRefs: [],
    createdAt: NOW,
    updatedAt: NOW,
  });
}

function proposalDetail(
  status: ActionProposalDetail['proposal']['status'],
  caseId = uuid(30),
  proposalId = uuid(31),
  revisionId = uuid(32),
): ActionProposalDetail {
  return ActionProposalDetailSchema.parse({
    proposal: {
      id: proposalId,
      caseId,
      sandboxId: SANDBOX,
      currentRevisionId: revisionId,
      status,
      createdAt: NOW,
      updatedAt: NOW,
    },
    revision: {
      id: revisionId,
      proposalId,
      revisionNumber: 1,
      planHash: HASH,
      state: status,
      items: [
        {
          itemId: uuid(33),
          target: { system: 'nexus', type: 'case', id: caseId, version: 0 },
          evidenceIds: [],
          payload: {
            kind: 'case.add_internal_note',
            caseId,
            text: 'Discovery fixture.',
          },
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
  });
}

function proposalReader(pages: readonly TourProposalPage[]): TourProposalReader {
  let index = 0;
  return {
    listCaseProposals: async () => {
      const page = pages[index];
      index += 1;
      return page ?? null;
    },
  };
}

function customerReader(overrides: Partial<TourCustomerReader> = {}): TourCustomerReader {
  return {
    readCase: async (caseId) => customerCase(caseId),
    readCaseRun: async () => ({ runId: uuid(21), definitionName: 'customer-v1' }),
    ...overrides,
  };
}

describe('demo tour storage', () => {
  it('round-trips a valid per-tab state', () => {
    const storage = new MemoryStorage();
    const state = overviewState();
    expect(writeTourState(storage, state)).toEqual({ ok: true, outcome: 'saved' });
    expect(readTourState(storage)).toEqual({ state, outcome: 'valid' });
  });

  it('rejects invalid JSON, versions, ids, duplicates and oversized payloads', () => {
    const storage = new MemoryStorage();
    const valid = overviewState();
    const cases: Array<[unknown, string]> = [
      ['{', 'invalid'],
      [{ ...valid, version: 2 }, 'invalid'],
      [{ ...valid, sandboxId: 'not-a-uuid' }, 'invalid'],
      [{ ...valid, tourId: 'unknown-tour' }, 'invalid'],
      [{ ...valid, stepId: 'UPPER' }, 'invalid'],
      [{ ...valid, visitedStepIds: ['orientation', 'orientation'] }, 'invalid'],
      [{ ...valid, manualDoneStepIds: ['orientation', 'orientation'] }, 'invalid'],
      [{ ...valid, startedAt: 'not-a-time' }, 'invalid'],
      [{ ...valid, unexpected: true }, 'invalid'],
    ];
    for (const [value, outcome] of cases) {
      storage.setItem(
        DEMO_TOUR_STORAGE_KEY,
        typeof value === 'string' ? value : JSON.stringify(value),
      );
      expect(readTourState(storage)).toEqual({ state: null, outcome });
    }
    storage.setItem(DEMO_TOUR_STORAGE_KEY, 'x'.repeat(DEMO_TOUR_STORAGE_MAX_BYTES + 1));
    expect(readTourState(storage)).toEqual({ state: null, outcome: 'oversized' });
  });

  it('treats absent, blocked and oversized writes as explicit outcomes', () => {
    const empty = new MemoryStorage();
    expect(readTourState(empty)).toEqual({ state: null, outcome: 'absent' });
    const blockedRead = {
      getItem: () => {
        throw new Error('storage blocked');
      },
    };
    expect(readTourState(blockedRead)).toEqual({ state: null, outcome: 'unavailable' });
    const blockedWrite = {
      setItem: () => {
        throw new Error('storage blocked');
      },
    };
    expect(writeTourState(blockedWrite, overviewState())).toEqual({
      ok: false,
      outcome: 'unavailable',
    });
    expect(writeTourState(null, overviewState())).toEqual({
      ok: false,
      outcome: 'unavailable',
    });
    expect(clearTourState(null)).toBeUndefined();
    const huge = {
      ...overviewState(),
      startedAt: 'x'.repeat(DEMO_TOUR_STORAGE_MAX_BYTES + 1),
    } as unknown as DemoTourState;
    expect(writeTourState(empty, huge)).toEqual({ ok: false, outcome: 'oversized' });
  });

  it('does not touch window or storage during SSR', () => {
    expect(typeof window).toBe('undefined');
    expect(getSessionStorage()).toBeNull();
  });

  it('keeps separate tabs isolated', () => {
    const first = new MemoryStorage();
    const second = new MemoryStorage();
    writeTourState(first, overviewState());
    expect(readTourState(second)).toEqual({ state: null, outcome: 'absent' });
    expect(readTourState(first).outcome).toBe('valid');
    clearTourState(first);
    expect(readTourState(first).outcome).toBe('absent');
  });

  it('persists only the strict id-only shape', () => {
    const serialized = JSON.stringify(overviewState());
    const parsed = JSON.parse(serialized) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(
      [
        'bindings',
        'collapsed',
        'manualDoneStepIds',
        'sandboxId',
        'stage',
        'startedAt',
        'stepId',
        'tourId',
        'version',
        'visitedStepIds',
      ].sort(),
    );
    expect(Object.keys(parsed['bindings'] as Record<string, unknown>).sort()).toEqual(
      [
        'actionRevisionId',
        'caseId',
        'customerTemplateId',
        'documentId',
        'launchId',
        'proposalId',
        'runId',
        'scenarioId',
      ].sort(),
    );
    expect(serialized).not.toMatch(/evidence|password|token|csrf|receipt/i);
  });
});

describe('demo tour state transitions', () => {
  it('separates visits from manual completion', () => {
    const initial = overviewState();
    expect(initial.visitedStepIds).toEqual(['orientation']);
    expect(initial.manualDoneStepIds).toEqual([]);

    const navigated = visitStep(initial, OVERVIEW_TOUR, 'catalog');
    expect(navigated).not.toBeNull();
    expect(navigated?.visitedStepIds).toEqual(['orientation', 'catalog']);
    expect(navigated?.manualDoneStepIds).toEqual([]);

    const completed = completeManualStep(navigated!, OVERVIEW_TOUR, 'catalog');
    expect(completed.manualDoneStepIds).toEqual(['catalog']);
  });

  it('never marks a business checkpoint done by navigation', () => {
    const state = createTourState({
      sandboxId: SANDBOX,
      tour: SUPPLY_TOUR,
      now: NOW,
      bindings: supplyBindings(),
    });
    expect(completeManualStep(state, SUPPLY_TOUR, 'launch')).toEqual(state);
    expect(completeManualStep(state, SUPPLY_TOUR, 'effect')).toEqual(state);
  });

  it('restarts at step one and clears visit/completion state', () => {
    const initial = overviewState();
    const progressed = completeManualStep(
      visitStep(initial, OVERVIEW_TOUR, 'catalog')!,
      OVERVIEW_TOUR,
      'catalog',
    );
    const restarted = restartTour({
      state: progressed,
      tour: OVERVIEW_TOUR,
      now: '2026-12-06T13:00:00.000Z',
      bindings: emptyTourBindings(),
    });
    expect(restarted.stepId).toBe('orientation');
    expect(restarted.visitedStepIds).toEqual(['orientation']);
    expect(restarted.manualDoneStepIds).toEqual([]);
    expect(restarted.startedAt).toBe('2026-12-06T13:00:00.000Z');
    expect(restarted.stage).toBe('playing');
  });

  it('collapses and finishes without changing record identity', () => {
    const initial = overviewState();
    expect(setTourCollapsed(initial, true).collapsed).toBe(true);
    expect(finishTour(initial).stage).toBe('finished');
    expect(finishTour(initial).stepId).toBe(initial.stepId);
  });

  it('reconciles only current, known, compatible records', () => {
    const state = overviewState();
    expect(
      reconcileStoredTour({ state, tours: [OVERVIEW_TOUR], sandboxId: SANDBOX }),
    ).toEqual({ state, outcome: 'ok' });
    expect(
      reconcileStoredTour({ state, tours: [OVERVIEW_TOUR], sandboxId: OTHER_SANDBOX }),
    ).toEqual({ state: null, outcome: 'sandbox-changed' });
    expect(
      reconcileStoredTour({
        state: { ...state, tourId: 'supply-5m' },
        tours: [OVERVIEW_TOUR],
        sandboxId: SANDBOX,
      }),
    ).toEqual({ state: null, outcome: 'unknown-tour' });
    expect(
      reconcileStoredTour({
        state: { ...state, stepId: 'ghost-step' },
        tours: [OVERVIEW_TOUR],
        sandboxId: SANDBOX,
      }),
    ).toEqual({ state: null, outcome: 'unknown-step' });
    expect(
      reconcileStoredTour({
        state: { ...state, manualDoneStepIds: ['catalog'] },
        tours: [OVERVIEW_TOUR],
        sandboxId: SANDBOX,
      }).outcome,
    ).toBe('ok');
    expect(
      reconcileStoredTour({
        state: { ...state, bindings: { ...emptyTourBindings(), caseId: uuid(12) } },
        tours: [OVERVIEW_TOUR],
        sandboxId: SANDBOX,
      }),
    ).toEqual({ state: null, outcome: 'incompatible-binding' });
  });

  it('rejects completions that the tour step cannot establish', () => {
    const supply = createTourState({
      sandboxId: SANDBOX,
      tour: SUPPLY_TOUR,
      now: NOW,
      bindings: supplyBindings(),
    });
    expect(
      reconcileStoredTour({
        state: { ...supply, manualDoneStepIds: ['launch'] },
        tours: [SUPPLY_TOUR],
        sandboxId: SANDBOX,
      }),
    ).toEqual({ state: null, outcome: 'incompatible-completion' });
  });

  it('advances an epoch so late reads can be ignored', () => {
    const guard = createEpochGuard();
    const first = guard.current();
    expect(guard.isCurrent(first)).toBe(true);
    guard.advance();
    expect(guard.isCurrent(first)).toBe(false);
    expect(guard.isCurrent(guard.current())).toBe(true);
  });

  it('discards a restored record only on a confirmed foreign sandbox', () => {
    const state = overviewState();
    expect(restoredTourMatchesSandbox(state, SANDBOX)).toBe(true);
    expect(restoredTourMatchesSandbox(state, OTHER_SANDBOX)).toBe(false);
    expect(restoredTourMatchesSandbox(state, null)).toBe(true);
    expect(restoredTourMatchesSandbox(null, OTHER_SANDBOX)).toBe(true);
  });
});

describe('demo tour bindings', () => {
  it('captures the exact scenario latest launch and tolerates a null run', () => {
    const result = captureLaunchBinding({
      tour: SUPPLY_TOUR,
      catalog: catalogWithScenario('a-supplier-delay', launchStatus()),
      sandboxId: SANDBOX,
      current: emptyTourBindings(),
    });
    expect(result.kind).toBe('bound');
    if (result.kind === 'bound') {
      expect(result.bindings).toMatchObject({
        scenarioId: 'a-supplier-delay',
        launchId: uuid(11),
        caseId: uuid(12),
        documentId: uuid(13),
        runId: null,
      });
    }
  });

  it('waits for a missing launch or a foreign catalog sandbox', () => {
    expect(
      captureLaunchBinding({
        tour: SUPPLY_TOUR,
        catalog: catalogWithScenario('a-supplier-delay', null),
        sandboxId: SANDBOX,
        current: emptyTourBindings(),
      }).kind,
    ).toBe('waiting');
    expect(
      captureLaunchBinding({
        tour: SUPPLY_TOUR,
        catalog: catalogWithScenario('a-supplier-delay', launchStatus(), {
          id: OTHER_SANDBOX,
          name: 'Other',
          status: 'active',
          businessEffectiveAt: NOW,
        }),
        sandboxId: SANDBOX,
        current: emptyTourBindings(),
      }).kind,
    ).toBe('waiting');
    expect(
      captureLaunchBinding({
        tour: OVERVIEW_TOUR,
        catalog: null,
        sandboxId: SANDBOX,
        current: emptyTourBindings(),
      }).kind,
    ).toBe('rejected');
  });

  it('preserves proposal identity for the same case and clears it for a new launch', () => {
    const sameCase = captureLaunchBinding({
      tour: SUPPLY_TOUR,
      catalog: catalogWithScenario('a-supplier-delay', launchStatus()),
      sandboxId: SANDBOX,
      current: supplyBindings({ proposalId: uuid(41), actionRevisionId: uuid(42) }),
    });
    expect(sameCase.kind).toBe('bound');
    if (sameCase.kind === 'bound') {
      expect(sameCase.bindings.proposalId).toBe(uuid(41));
    }

    const newLaunch = captureLaunchBinding({
      tour: SUPPLY_TOUR,
      catalog: catalogWithScenario(
        'a-supplier-delay',
        launchStatus({ launchId: uuid(51), caseId: uuid(52) }),
      ),
      sandboxId: SANDBOX,
      current: supplyBindings({ proposalId: uuid(41), actionRevisionId: uuid(42) }),
    });
    expect(newLaunch.kind).toBe('bound');
    if (newLaunch.kind === 'bound') {
      expect(newLaunch.bindings.proposalId).toBeNull();
      expect(newLaunch.bindings.actionRevisionId).toBeNull();
    }
  });

  it('restarts with only a revalidated same-launch binding', () => {
    const saved = supplyBindings({ proposalId: uuid(41), actionRevisionId: uuid(42) });
    const same = restartTourBindings({
      tour: SUPPLY_TOUR,
      catalog: catalogWithScenario('a-supplier-delay', launchStatus()),
      sandboxId: SANDBOX,
      current: saved,
    });
    expect(same.preserved).toBe(true);
    expect(same.bindings.launchId).toBe(uuid(11));
    expect(same.bindings.proposalId).toBeNull();
    expect(same.bindings.actionRevisionId).toBeNull();

    const different = restartTourBindings({
      tour: SUPPLY_TOUR,
      catalog: catalogWithScenario(
        'a-supplier-delay',
        launchStatus({ launchId: uuid(61) }),
      ),
      sandboxId: SANDBOX,
      current: saved,
    });
    expect(different.preserved).toBe(false);
    expect(different.bindings).toEqual(emptyTourBindings());

    const customer = restartTourBindings({
      tour: CUSTOMER_TOUR,
      catalog: null,
      sandboxId: SANDBOX,
      current: { ...emptyTourBindings(), caseId: uuid(70) },
    });
    expect(customer).toEqual({ bindings: emptyTourBindings(), preserved: false });
  });

  it('accepts only bindings compatible with the tour family', () => {
    expect(tourBindingsAreCompatible(SUPPLY_TOUR, supplyBindings())).toBe(true);
    expect(
      tourBindingsAreCompatible(SUPPLY_TOUR, {
        ...supplyBindings(),
        customerTemplateId: 'return',
      }),
    ).toBe(false);
    expect(
      tourBindingsAreCompatible(SUPPLY_TOUR, {
        ...supplyBindings(),
        scenarioId: 'b-invoice-reconciliation',
      }),
    ).toBe(false);
    expect(
      tourBindingsAreCompatible(CUSTOMER_TOUR, {
        ...emptyTourBindings(),
        caseId: uuid(70),
        customerTemplateId: 'return',
      }),
    ).toBe(true);
    expect(
      tourBindingsAreCompatible(CUSTOMER_TOUR, {
        ...emptyTourBindings(),
        caseId: uuid(70),
        customerTemplateId: 'address-change',
      }),
    ).toBe(false);
    expect(tourBindingsAreCompatible(OVERVIEW_TOUR, emptyTourBindings())).toBe(true);
  });

  it('captures a validated customer-v1 case with its template selector', async () => {
    const result = await captureCustomerCandidate({
      tour: CUSTOMER_TOUR,
      sandboxId: SANDBOX,
      caseId: uuid(70),
      customerTemplateId: 'return',
      current: emptyTourBindings(),
      reader: customerReader(),
    });
    expect(result.kind).toBe('bound');
    if (result.kind === 'bound') {
      expect(result.bindings).toMatchObject({
        caseId: uuid(70),
        runId: uuid(21),
        customerTemplateId: 'return',
      });
    }
  });

  it('waits for a not-yet-created run and rejects non-customer or foreign cases', async () => {
    expect(
      (
        await captureCustomerCandidate({
          tour: CUSTOMER_TOUR,
          sandboxId: SANDBOX,
          caseId: uuid(70),
          customerTemplateId: 'return',
          current: emptyTourBindings(),
          reader: customerReader({ readCaseRun: async () => null }),
        })
      ).kind,
    ).toBe('waiting');

    expect(
      (
        await captureCustomerCandidate({
          tour: CUSTOMER_TOUR,
          sandboxId: SANDBOX,
          caseId: uuid(70),
          customerTemplateId: 'return',
          current: emptyTourBindings(),
          reader: customerReader({
            readCaseRun: async () => ({ runId: uuid(21), definitionName: 'supply-v1' }),
          }),
        })
      ).kind,
    ).toBe('rejected');

    expect(
      (
        await captureCustomerCandidate({
          tour: CUSTOMER_TOUR,
          sandboxId: SANDBOX,
          caseId: uuid(70),
          customerTemplateId: 'return',
          current: emptyTourBindings(),
          reader: customerReader({
            readCase: async () => customerCase(uuid(70), OTHER_SANDBOX),
          }),
        })
      ).kind,
    ).toBe('rejected');
  });

  it('cannot silently overwrite an existing C binding from navigation', async () => {
    const result = await captureCustomerCandidate({
      tour: CUSTOMER_TOUR,
      sandboxId: SANDBOX,
      caseId: uuid(71),
      customerTemplateId: 'return',
      current: { ...emptyTourBindings(), caseId: uuid(70) },
      reader: customerReader(),
    });
    expect(result.kind).toBe('ignored');
    const missingSelector = await captureCustomerCandidate({
      tour: CUSTOMER_TOUR,
      sandboxId: SANDBOX,
      caseId: uuid(70),
      customerTemplateId: null,
      current: emptyTourBindings(),
      reader: customerReader(),
    });
    expect(missingSelector.kind).toBe('ignored');
    const supplyTour = await captureCustomerCandidate({
      tour: SUPPLY_TOUR,
      sandboxId: SANDBOX,
      caseId: uuid(70),
      customerTemplateId: 'return',
      current: emptyTourBindings(),
      reader: customerReader(),
    });
    expect(supplyTour.kind).toBe('ignored');
  });

  it('binds a customer case explicitly through the fallback control', async () => {
    const result = await bindCustomerCaseExplicit({
      tour: CUSTOMER_TOUR,
      sandboxId: SANDBOX,
      caseId: uuid(70),
      customerTemplateId: null,
      current: emptyTourBindings(),
      reader: customerReader(),
    });
    expect(result.kind).toBe('bound');
    if (result.kind === 'bound') {
      expect(result.bindings.customerTemplateId).toBeNull();
    }
  });
});

describe('demo tour proposal discovery', () => {
  const caseId = uuid(30);

  it('selects the first pending revision and stops searching', async () => {
    const pending = proposalDetail('pending_approval', caseId);
    const result = await discoverTourProposal({
      caseId,
      sandboxId: SANDBOX,
      approvalWait: null,
      reader: proposalReader([
        { items: [pending, proposalDetail('approved', caseId)], nextCursor: 'next' },
        { items: [proposalDetail('rejected', caseId)], nextCursor: null },
      ]),
    });
    expect(result.active?.proposal.id).toBe(pending.proposal.id);
    expect(result.terminal).toBeNull();
    expect(result.matchedApprovalWait).toBe(false);
  });

  it('prefers an exact approval wait and uses approved only as a fallback', async () => {
    const wait = proposalDetail('approved', caseId, uuid(51), uuid(52));
    const pending = proposalDetail('pending_approval', caseId, uuid(41), uuid(42));
    const fromWait = await discoverTourProposal({
      caseId,
      sandboxId: SANDBOX,
      approvalWait: {
        proposalId: wait.proposal.id,
        actionRevisionId: wait.revision.id,
      },
      reader: proposalReader([{ items: [pending, wait], nextCursor: null }]),
    });
    expect(fromWait.active?.proposal.id).toBe(wait.proposal.id);
    expect(fromWait.matchedApprovalWait).toBe(true);

    const fallback = await discoverTourProposal({
      caseId,
      sandboxId: SANDBOX,
      approvalWait: null,
      reader: proposalReader([{ items: [wait], nextCursor: null }]),
    });
    expect(fallback.active?.proposal.id).toBe(wait.proposal.id);
    expect(fallback.matchedApprovalWait).toBe(false);
  });

  it('finds an exact approval wait on a later page before the newest pending', async () => {
    const wait = proposalDetail('pending_approval', caseId, uuid(61), uuid(62));
    const newerPending = proposalDetail('pending_approval', caseId, uuid(41), uuid(42));
    const result = await discoverTourProposal({
      caseId,
      sandboxId: SANDBOX,
      approvalWait: {
        proposalId: wait.proposal.id,
        actionRevisionId: wait.revision.id,
      },
      reader: proposalReader([
        { items: [newerPending], nextCursor: 'next' },
        { items: [wait], nextCursor: null },
      ]),
    });
    expect(result.active?.proposal.id).toBe(wait.proposal.id);
    expect(result.matchedApprovalWait).toBe(true);
  });

  it('falls back to the newest pending when the approval wait is terminal', async () => {
    const wait = proposalDetail('superseded', caseId, uuid(71), uuid(72));
    const pending = proposalDetail('pending_approval', caseId, uuid(41), uuid(42));
    const result = await discoverTourProposal({
      caseId,
      sandboxId: SANDBOX,
      approvalWait: {
        proposalId: wait.proposal.id,
        actionRevisionId: wait.revision.id,
      },
      reader: proposalReader([{ items: [pending, wait], nextCursor: null }]),
    });
    expect(result.active?.proposal.id).toBe(pending.proposal.id);
    expect(result.matchedApprovalWait).toBe(false);
  });

  it('returns a scoped terminal diagnostic and no approvable binding', async () => {
    for (const status of ['rejected', 'expired', 'superseded'] as const) {
      const terminal = proposalDetail(status, caseId);
      const result = await discoverTourProposal({
        caseId,
        sandboxId: SANDBOX,
        approvalWait: null,
        reader: proposalReader([{ items: [terminal], nextCursor: null }]),
      });
      expect(result.active).toBeNull();
      expect(result.terminal).toEqual({
        proposalId: terminal.proposal.id,
        actionRevisionId: terminal.revision.id,
        planHash: terminal.revision.planHash,
        status,
      });
      expect(result.incomplete).toBe(false);
      expect(result.failed).toBe(false);
    }
  });

  it('ignores drafts and foreign rows', async () => {
    const result = await discoverTourProposal({
      caseId,
      sandboxId: SANDBOX,
      approvalWait: null,
      reader: proposalReader([
        {
          items: [
            proposalDetail('draft', caseId),
            proposalDetail('pending_approval', uuid(99)),
          ],
          nextCursor: null,
        },
      ]),
    });
    expect(result.active).toBeNull();
    expect(result.terminal).toBeNull();
  });

  it('treats more than five pages as an incomplete search, not an outcome', async () => {
    const page = (): TourProposalPage => ({
      items: [proposalDetail('draft', caseId)],
      nextCursor: 'next',
    });
    const result = await discoverTourProposal({
      caseId,
      sandboxId: SANDBOX,
      approvalWait: null,
      reader: proposalReader([page(), page(), page(), page(), page()]),
    });
    expect(result.incomplete).toBe(true);
    expect(result.active).toBeNull();
    expect(result.terminal).toBeNull();
    expect(result.failed).toBe(false);
  });

  it('reports a failed read without inventing an outcome', async () => {
    const result = await discoverTourProposal({
      caseId,
      sandboxId: SANDBOX,
      approvalWait: null,
      reader: {
        listCaseProposals: async () => {
          throw new Error('read failed');
        },
      },
    });
    expect(result).toEqual({
      active: null,
      terminal: null,
      incomplete: false,
      failed: true,
      matchedApprovalWait: false,
    });
  });

  it('clears a previously bound proposal that became terminal', () => {
    const terminal = proposalDetail('rejected', caseId);
    const discovery: ProposalDiscoveryResult = {
      active: null,
      terminal: {
        proposalId: terminal.proposal.id,
        actionRevisionId: terminal.revision.id,
        planHash: terminal.revision.planHash,
        status: 'rejected',
      },
      incomplete: false,
      failed: false,
      matchedApprovalWait: false,
    };
    const cleared = applyProposalDiscovery(
      {
        ...emptyTourBindings(),
        caseId,
        proposalId: terminal.proposal.id,
        actionRevisionId: terminal.revision.id,
      },
      discovery,
    );
    expect(cleared.proposalId).toBeNull();
    expect(cleared.actionRevisionId).toBeNull();
  });

  it('updates active ids, keeps ids on retryable failures and clears complete absence', () => {
    const active = proposalDetail('pending_approval', caseId);
    const base = { ...emptyTourBindings(), caseId, proposalId: uuid(88) };
    expect(
      applyProposalDiscovery(base, {
        active,
        terminal: null,
        incomplete: false,
        failed: false,
        matchedApprovalWait: false,
      }),
    ).toMatchObject({
      proposalId: active.proposal.id,
      actionRevisionId: active.revision.id,
    });
    expect(
      applyProposalDiscovery(base, {
        active: null,
        terminal: null,
        incomplete: true,
        failed: false,
        matchedApprovalWait: false,
      }).proposalId,
    ).toBe(uuid(88));
    expect(
      applyProposalDiscovery(base, {
        active: null,
        terminal: null,
        incomplete: false,
        failed: false,
        matchedApprovalWait: false,
      }).proposalId,
    ).toBeNull();
  });
});
