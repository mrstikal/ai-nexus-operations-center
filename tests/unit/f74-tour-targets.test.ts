import { describe, expect, it } from 'vitest';
import {
  DemoTourStepSchema,
  TourTargetSchema,
  type DemoTourStep,
  type TourTarget,
} from '@nexus/contracts';
import {
  resolveTourTarget,
  type TourTargetBinding,
} from '../../apps/web/src/features/tour/tour-targets.js';

const CASE_ID = '00000000-0000-4000-8000-0000000000aa';
const DOCUMENT_ID = '00000000-0000-4000-8000-0000000000bb';
const PROPOSAL_ID = '00000000-0000-4000-8000-0000000000cc';

function step(
  target: TourTarget,
  anchors: readonly string[] = [],
  id = 'step',
): DemoTourStep {
  return DemoTourStepSchema.parse({
    id,
    title: 'Resolve a destination',
    target,
    requiredRole: 'viewer',
    actionKind: 'observe',
    action: 'Open the exact screen.',
    context: 'Tour target resolution is symbolic.',
    purpose: 'Prove the destination before the player navigates.',
    demonstrates: { text: 'Exact deep links', tags: ['deterministic'] },
    lookFor: ['The exact panel'],
    anchors,
    completion: { kind: 'manual' },
  });
}

function binding(
  overrides: Partial<TourTargetBinding> = {},
): TourTargetBinding {
  return {
    caseId: null,
    documentId: null,
    proposalId: null,
    customerTemplateId: null,
    customerTemplateIds: [],
    ...overrides,
  };
}

function expectAvailable(result: ReturnType<typeof resolveTourTarget>) {
  expect(result.kind).toBe('available');
  if (result.kind !== 'available') {
    throw new Error('Expected an available target');
  }
  return result;
}

describe('resolveTourTarget', () => {
  it('maps a dashboard step to the root path and keeps its screen anchor', () => {
    const result = expectAvailable(
      resolveTourTarget(
        step({ screen: 'dashboard' }, ['dashboard.runtime']),
        binding(),
      ),
    );
    expect(result.path).toBe('/');
    expect(result.anchorId).toBe('dashboard.runtime');
    expect(result.anchorKey).toBeNull();

    const bare = expectAvailable(
      resolveTourTarget(step({ screen: 'dashboard' }), binding()),
    );
    expect(bare.anchorId).toBeNull();
  });

  it('maps the unkeyed demo catalog to a stable root hash', () => {
    const result = expectAvailable(
      resolveTourTarget(
        step({ screen: 'demo.catalog' }, ['demo.catalog']),
        binding(),
      ),
    );
    expect(result.path).toBe('/demo#demo-catalog');
    expect(result.anchorId).toBe('demo.catalog');
    expect(result.anchorKey).toBeNull();
  });

  it('maps a keyed demo scenario to its registered card hash', () => {
    const result = expectAvailable(
      resolveTourTarget(
        step({ screen: 'demo.catalog', scenarioId: 'a-supplier-delay' }, [
          'demo.scenario.launch',
        ]),
        binding(),
      ),
    );
    expect(result.path).toBe('/demo#demo-scenario-a-supplier-delay');
    expect(result.anchorId).toBe('demo.scenario.launch');
    expect(result.anchorKey).toBe('a-supplier-delay');
  });

  it('maps a customer launcher target and keeps its template key', () => {
    const result = expectAvailable(
      resolveTourTarget(
        step({ screen: 'demo.customer', customerTemplateId: 'return' }, [
          'demo.customer.template',
        ]),
        binding(),
      ),
    );
    expect(result.path).toBe('/demo#customer-launch-panel');
    expect(result.anchorId).toBe('demo.customer.template');
    expect(result.anchorKey).toBe('return');
  });

  it('maps the approval queue without query parameters', () => {
    const result = expectAvailable(
      resolveTourTarget(
        step({ screen: 'approvals.queue' }, ['approvals.queue']),
        binding(),
      ),
    );
    expect(result.path).toBe('/approvals');
    expect(result.anchorId).toBe('approvals.queue');
  });

  it('builds a validated proposal deep link from the bound proposal id', () => {
    const result = expectAvailable(
      resolveTourTarget(
        step({ screen: 'approvals.proposal' }, ['approvals.decision']),
        binding({ proposalId: PROPOSAL_ID }),
      ),
    );
    expect(result.path).toBe(`/approvals?proposal=${PROPOSAL_ID}`);
    expect(result.anchorId).toBe('approvals.decision');
  });

  it('refuses a missing or malformed proposal binding', () => {
    for (const proposalId of [null, '../proposal', 'not-a-uuid']) {
      const result = resolveTourTarget(
        step({ screen: 'approvals.proposal' }),
        binding({ proposalId }),
      );
      expect(result.kind).toBe('unavailable');
      if (result.kind === 'unavailable') {
        expect(result.reason).toMatch(/proposal/i);
        expect(result.prerequisiteStepId).toBeNull();
      }
    }
  });

  it('builds an exact case tab link and a tab anchor key', () => {
    const result = expectAvailable(
      resolveTourTarget(
        step({ screen: 'case', tab: 'overview' }, ['case.tab']),
        binding({ caseId: CASE_ID }),
      ),
    );
    expect(result.path).toBe(`/cases/${CASE_ID}?tab=overview`);
    expect(result.anchorId).toBe('case.tab');
    expect(result.anchorKey).toBe('overview');
  });

  it('prefers the first specific anchor over the tab bar anchor', () => {
    const history = expectAvailable(
      resolveTourTarget(
        step({ screen: 'case', tab: 'history' }, [
          'case.tab',
          'case.history.receipt',
        ]),
        binding({ caseId: CASE_ID }),
      ),
    );
    expect(history.anchorId).toBe('case.history.receipt');
    expect(history.anchorKey).toBeNull();

    const actions = expectAvailable(
      resolveTourTarget(
        step({ screen: 'case', tab: 'actions' }, [
          'case.tab',
          'case.actions.revision',
          'case.input',
        ]),
        binding({ caseId: CASE_ID }),
      ),
    );
    expect(actions.anchorId).toBe('case.actions.revision');
  });

  it('retains a validated customer template on every C case tab', () => {
    for (const tab of ['overview', 'actions', 'history'] as const) {
      const result = expectAvailable(
        resolveTourTarget(
          step({ screen: 'case', tab }),
          binding({
            caseId: CASE_ID,
            customerTemplateId: 'return',
            customerTemplateIds: ['return', 'damaged-item'],
          }),
        ),
      );
      expect(result.path).toBe(
        `/cases/${CASE_ID}?tab=${tab}&customerTemplate=return`,
      );
    }
  });

  it('never generates customerTemplate from an unvalidated value', () => {
    for (const customerTemplateId of ['bogus', '../return', 'return&tab=history']) {
      const result = expectAvailable(
        resolveTourTarget(
          step({ screen: 'case', tab: 'actions' }),
          binding({
            caseId: CASE_ID,
            customerTemplateId,
            customerTemplateIds: ['return'],
          }),
        ),
      );
      expect(result.path).toBe(`/cases/${CASE_ID}?tab=actions`);
    }
  });

  it('drops a valid template that the active tour does not admit', () => {
    const result = expectAvailable(
      resolveTourTarget(
        step({ screen: 'case', tab: 'overview' }),
        binding({
          caseId: CASE_ID,
          customerTemplateId: 'address-change',
          customerTemplateIds: ['return'],
        }),
      ),
    );
    expect(result.path).toBe(`/cases/${CASE_ID}?tab=overview`);
  });

  it('refuses missing or malformed case and document bindings', () => {
    for (const caseId of [null, '../../cases', 'x']) {
      const result = resolveTourTarget(
        step({ screen: 'case', tab: 'overview' }),
        binding({ caseId }),
      );
      expect(result.kind).toBe('unavailable');
    }
    for (const documentId of [null, '/documents/../x', 'x']) {
      const result = resolveTourTarget(
        step({ screen: 'document' }),
        binding({ documentId }),
      );
      expect(result.kind).toBe('unavailable');
    }
  });

  it('builds a document link from the bound logical document id', () => {
    const result = expectAvailable(
      resolveTourTarget(
        step({ screen: 'document' }, ['document.correction']),
        binding({ documentId: DOCUMENT_ID }),
      ),
    );
    expect(result.path).toBe(`/documents/${DOCUMENT_ID}`);
    expect(result.anchorId).toBe('document.correction');
  });

  it('maps list targets without identifiers', () => {
    expect(
      resolveTourTarget(step({ screen: 'cases.list' }), binding()).kind,
    ).toBe('available');
    expect(
      expectAvailable(
        resolveTourTarget(step({ screen: 'cases.list' }), binding()),
      ).path,
    ).toBe('/cases');
    expect(
      expectAvailable(
        resolveTourTarget(step({ screen: 'documents.list' }), binding()),
      ).path,
    ).toBe('/documents');
  });

  it('distinguishes same-path steps by their validated query', () => {
    const bindingWithCase = binding({ caseId: CASE_ID });
    const overview = expectAvailable(
      resolveTourTarget(step({ screen: 'case', tab: 'overview' }), bindingWithCase),
    );
    const history = expectAvailable(
      resolveTourTarget(step({ screen: 'case', tab: 'history' }), bindingWithCase),
    );
    expect(overview.path).not.toBe(history.path);
    const again = expectAvailable(
      resolveTourTarget(step({ screen: 'case', tab: 'overview' }), bindingWithCase),
    );
    expect(again.path).toBe(overview.path);
  });

  it('rejects an unknown case tab injected past the schema', () => {
    const valid = step({ screen: 'case', tab: 'overview' });
    const injected = {
      ...valid,
      target: { screen: 'case', tab: 'overview&proposal=x' },
    } as unknown as DemoTourStep;
    const result = resolveTourTarget(injected, binding({ caseId: CASE_ID }));
    expect(result.kind).toBe('unavailable');
  });

  it('only emits closed application paths', () => {
    const targets: TourTarget[] = [
      { screen: 'dashboard' },
      { screen: 'demo.catalog' },
      { screen: 'demo.catalog', scenarioId: 'a-supplier-delay' },
      { screen: 'demo.customer' },
      { screen: 'approvals.queue' },
      { screen: 'approvals.proposal' },
      { screen: 'case', tab: 'evidence' },
      { screen: 'document' },
      { screen: 'cases.list' },
      { screen: 'documents.list' },
    ];
    const ids = binding({
      caseId: CASE_ID,
      documentId: DOCUMENT_ID,
      proposalId: PROPOSAL_ID,
      customerTemplateId: 'return',
      customerTemplateIds: ['return'],
    });
    for (const target of targets) {
      const result = expectAvailable(resolveTourTarget(step(target), ids));
      expect(result.path.startsWith('/')).toBe(true);
      expect(result.path).not.toContain('\\');
      expect(result.path).not.toContain('//');
      expect(result.path).not.toMatch(/^\/[a-z]+:/i);
    }
  });

  it('accepts only the closed target schema for manifest data', () => {
    expect(
      TourTargetSchema.safeParse({ screen: 'case', tab: 'unknown' }).success,
    ).toBe(false);
    expect(
      TourTargetSchema.safeParse({ screen: 'demo.catalog', href: '//evil' }).success,
    ).toBe(false);
    expect(
      TourTargetSchema.safeParse({ screen: 'approvals.proposal', query: 'x=1' })
        .success,
    ).toBe(false);
  });
});
