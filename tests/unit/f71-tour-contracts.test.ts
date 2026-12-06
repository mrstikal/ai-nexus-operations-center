import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ActionProposalProgressSchema,
  CASE_TABS,
  CUSTOMER_TEMPLATE_IDS,
  CaseTabSchema,
  CustomerTemplateIdSchema,
  DEMO_TOUR_IDS,
  DemoTourIdSchema,
  DemoTourSchema,
  DemoTourStepIdSchema,
  DemoCatalogResponseSchema,
  DemoGuidedPathSchema,
  TOUR_ANCHOR_IDS,
  TourAnchorIdSchema,
  TourCompletionSchema,
  TourNonManualCompletionSchema,
  TourTargetSchema,
  isTourAnchorAllowedForTarget,
  type TourTarget,
} from '@nexus/contracts';

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const TIMESTAMP = '2026-12-06T12:00:00.000Z';
const HASH = 'a'.repeat(64);

function uuid(value: number): string {
  return `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
}

function validStep(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'orientation',
    title: 'Where you are',
    target: { screen: 'dashboard' },
    requiredRole: 'viewer',
    actionKind: 'observe',
    action: 'Read the replay badge and the attention counts.',
    context: 'The dashboard summarizes the synthetic replay sandbox.',
    purpose: 'Operators start from attention counts instead of raw events.',
    demonstrates: { text: 'Every result is replay-only.', tags: ['safety'] },
    lookFor: ['The Replay badge'],
    anchors: ['dashboard.attention'],
    completion: { kind: 'manual' },
    ...overrides,
  };
}

function validTour(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'supply-5m',
    title: 'Supply exception',
    summary: 'Follow a supplier delay through evidence, approval and a simulated effect.',
    durationLabel: 'About 5 minutes',
    binding: { kind: 'launch', scenarioId: 'a-supplier-delay' },
    accounts: [{ username: 'operator', role: 'operator' }],
    prerequisites: ['A running worker'],
    steps: [
      validStep(),
      validStep({
        id: 'launch',
        title: 'Launch the supplier delay',
        target: { screen: 'demo.catalog', scenarioId: 'a-supplier-delay' },
        requiredRole: 'operator',
        actionKind: 'click',
        anchors: ['demo.scenario.launch'],
        completion: { kind: 'launch_recorded' },
      }),
    ],
    ...overrides,
  };
}

function approvalStep(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return validStep({
    id: 'operations-approval',
    title: 'Approve the whole plan',
    target: { screen: 'approvals.proposal' },
    requiredRole: 'approver_ops',
    actionKind: 'approve',
    action: 'Review the selected revision and approve it.',
    anchors: ['approvals.decision'],
    completion: { kind: 'proposal_status', in: ['approved'] },
    ...overrides,
  });
}

function DemoTourStepParse(overrides: Record<string, unknown>) {
  return DemoTourSchema.safeParse({
    ...validTour(),
    steps: [validStep(overrides), validStep({ id: 'second-step' })],
  });
}

function DemoTSchemaAcceptsStep(overrides: Record<string, unknown>): boolean {
  return DemoTourStepParse(overrides).success;
}

function DemoTSchemaRejectsStep(overrides: Record<string, unknown>): boolean {
  return !DemoTSchemaAcceptsStep(overrides);
}

function validProgress(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const sandboxId = uuid(10);
  const caseId = uuid(11);
  const proposalId = uuid(12);
  const revisionId = uuid(13);
  const itemId = uuid(14);
  return {
    sandboxId,
    asOf: TIMESTAMP,
    detail: {
      proposal: {
        id: proposalId,
        caseId,
        sandboxId,
        currentRevisionId: revisionId,
        status: 'pending_approval',
        createdAt: TIMESTAMP,
        updatedAt: TIMESTAMP,
      },
      revision: {
        id: revisionId,
        proposalId,
        revisionNumber: 1,
        planHash: HASH,
        state: 'pending_approval',
        items: [
          {
            itemId,
            target: { system: 'nexus', type: 'case', id: caseId, version: 0 },
            evidenceIds: [],
            payload: {
              kind: 'case.add_internal_note',
              caseId,
              text: 'Recorded during the demo tour.',
            },
            dependsOnItemIds: [],
            baseExpectedVersions: [],
          },
        ],
        requiredRoles: ['approver_ops', 'approver_finance'],
        policyRevision: 'policy-v1',
        policyContentHash: HASH,
        aggregateImpact: null,
        createdBy: { kind: 'workflow', id: 'workflow', roles: [] },
        createdAt: TIMESTAMP,
        expiresAt: '2026-12-07T12:00:00.000Z',
      },
    },
    filledRoles: ['approver_ops'],
    missingRoles: ['approver_finance'],
    approvalExpired: false,
    items: [{ itemId, kind: 'case.add_internal_note', status: null, receipt: null }],
    ...overrides,
  };
}

describe('F71 tour vocabulary', () => {
  it('accepts exactly the four tour ids and bounded step ids', () => {
    for (const tourId of DEMO_TOUR_IDS) {
      expect(DemoTourIdSchema.safeParse(tourId).success).toBe(true);
    }
    expect(DemoTourIdSchema.safeParse('overview-90s').success).toBe(false);
    expect(DemoTourStepIdSchema.safeParse('operations-approval').success).toBe(true);
    expect(DemoTourStepIdSchema.safeParse('Step-1').success).toBe(false);
    expect(DemoTourStepIdSchema.safeParse('a'.repeat(61)).success).toBe(false);
  });

  it('parses valid tours and every completion kind', () => {
    expect(DemoTourSchema.safeParse(validTour()).success).toBe(true);

    const completions: unknown[] = [
      { kind: 'manual' },
      { kind: 'launch_recorded' },
      { kind: 'customer_case_bound' },
      { kind: 'run_status', in: ['waiting_input', 'waiting_approval'] },
      {
        kind: 'run_status',
        in: ['waiting_approval'],
        waitReasonKind: 'approval',
      },
      { kind: 'case_status', in: ['resolved', 'escalated'] },
      { kind: 'proposal_status', in: ['pending_approval', 'approved'] },
      { kind: 'role_filled', role: 'approver_finance' },
      {
        kind: 'human_input_recorded',
        source: 'document_correction',
        resumeRequired: true,
      },
      { kind: 'execution_recorded' },
    ];
    for (const completion of completions) {
      expect(TourCompletionSchema.safeParse(completion).success).toBe(true);
    }
  });

  it('rejects unknown tour vocabulary values', () => {
    expect(
      DemoTSchemaRejectsStep({ requiredRole: 'root' }),
    ).toBe(true);
    expect(DemoTSchemaRejectsStep({ actionKind: 'teleport' })).toBe(true);
    expect(DemoTSchemaRejectsStep({ target: { screen: 'catalog' } })).toBe(true);
    expect(
      DemoTourSchema.safeParse(
        validTour({
          steps: [
            validStep({ target: { screen: 'case', tab: 'catalog' } }),
            validStep({ id: 'second' }),
          ],
        }),
      ).success,
    ).toBe(false);
    expect(
      DemoTourSchema.safeParse(
        validTour({
          steps: [
            validStep({ anchors: ['case.tab'] }),
            validStep({ id: 'second' }),
          ],
        }),
      ).success,
    ).toBe(false);
    expect(
      DemoTourSchema.safeParse(
        validTour({
          steps: [
            validStep({
              target: { screen: 'demo.customer', customerTemplateId: 'refund' },
            }),
            validStep({ id: 'second' }),
          ],
        }),
      ).success,
    ).toBe(false);
    expect(CustomerTemplateIdSchema.safeParse('refund').success).toBe(false);
    expect(TourAnchorIdSchema.safeParse('case.unknown').success).toBe(false);
    expect(CaseTabSchema.safeParse('catalog').success).toBe(false);
    expect(
      TourTargetSchema.safeParse({ screen: 'demo.catalog', href: '/demo' }).success,
    ).toBe(false);
  });

  it('rejects unknown object keys at every level', () => {
    expect(DemoTourSchema.safeParse({ ...validTour(), guidedPath: true }).success).toBe(
      false,
    );
    expect(
      DemoTourSchema.safeParse(
        validTour({ steps: [validStep({ href: '/cases' }), validStep({ id: 'second' })] }),
      ).success,
    ).toBe(false);
    expect(
      TourCompletionSchema.safeParse({ kind: 'manual', completedAt: TIMESTAMP }).success,
    ).toBe(false);
    expect(
      DemoTSchemaAcceptsStep({ target: { screen: 'dashboard', path: '/' } }),
    ).toBe(false);
  });

  it('rejects duplicate step ids and duplicate array entries', () => {
    expect(
      DemoTourSchema.safeParse({
        ...validTour(),
        steps: [validStep(), validStep()],
      }).success,
    ).toBe(false);
    expect(
      DemoTSchemaAcceptsStep({
        completion: { kind: 'run_status', in: ['completed', 'completed'] },
      }),
    ).toBe(false);
    expect(
      DemoTSchemaAcceptsStep({
        demonstrates: { text: 'Checks are deterministic.', tags: ['ai', 'ai'] },
      }),
    ).toBe(false);
    expect(
      DemoTSchemaAcceptsStep({
        target: { screen: 'case', tab: 'overview' },
        anchors: ['case.tab', 'case.tab'],
      }),
    ).toBe(false);
    expect(DemoTSchemaAcceptsStep({ lookFor: ['Same', 'Same'] })).toBe(false);
    expect(
      TourTargetSchema.safeParse({ screen: 'dashboard' }).success,
    ).toBe(true);
  });

  it('rejects out-of-bound tour text', () => {
    const overrides: Array<Record<string, unknown>> = [
      { title: 'x'.repeat(81) },
      { action: 'x'.repeat(301) },
      { context: 'x'.repeat(501) },
      { purpose: 'x'.repeat(401) },
      { demonstrates: { text: 'x'.repeat(401), tags: ['ai'] } },
      { lookFor: ['x'.repeat(201)] },
      { waitHint: { text: 'Waiting.', slowAfterSeconds: 30, maxWaitSeconds: 180, ifStuck: ['x'.repeat(301)] } },
    ];
    for (const override of overrides) {
      expect(DemoTSchemaAcceptsStep(override)).toBe(false);
    }
    expect(
      DemoTourSchema.safeParse({ ...validTour(), summary: 'x'.repeat(401) }).success,
    ).toBe(false);
    expect(
      DemoTourSchema.safeParse({ ...validTour(), durationLabel: 'x'.repeat(61) }).success,
    ).toBe(false);
    expect(
      DemoTourSchema.safeParse({
        ...validTour(),
        prerequisites: ['x'.repeat(201)],
      }).success,
    ).toBe(false);
  });

  it('rejects HTML, Markdown links and control characters in tour text', () => {
    const unsafeTitles = [
      'Use <strong>bold</strong> text',
      'Read 1 > 0',
      'Open [the case](https://example.test)',
      'Open ![image](asset.png)',
      'See [the source][ref]',
      'Control \u0000 here',
      'Delete \u007f here',
      'Tab\there',
      'Line\nbreak',
    ];
    for (const title of unsafeTitles) {
      expect(DemoTSchemaAcceptsStep({ title })).toBe(false);
    }
    expect(
      DemoTSchemaAcceptsStep({
        context: 'Compare the PO (PO-2026-1001), the receipt and the invoice.',
      }),
    ).toBe(true);
    expect(DemoTSchemaAcceptsStep({ title: 'Progress: 3 of 9 done' })).toBe(true);
  });

  it('rejects invalid wait hint bounds', () => {
    const waitHints: unknown[] = [
      { text: 'Waiting.', slowAfterSeconds: 5, maxWaitSeconds: 180, ifStuck: [] },
      { text: 'Waiting.', slowAfterSeconds: 601, maxWaitSeconds: 1800, ifStuck: [] },
      { text: 'Waiting.', slowAfterSeconds: 30, maxWaitSeconds: 29, ifStuck: [] },
      { text: 'Waiting.', slowAfterSeconds: 30, maxWaitSeconds: 1801, ifStuck: [] },
      { text: 'Waiting.', slowAfterSeconds: 180, maxWaitSeconds: 180, ifStuck: [] },
    ];
    for (const waitHint of waitHints) {
      expect(DemoTSchemaAcceptsStep({ waitHint })).toBe(false);
    }
    expect(
      DemoTSchemaAcceptsStep({
        waitHint: {
          text: 'The worker is extracting the notice.',
          slowAfterSeconds: 30,
          maxWaitSeconds: 180,
          ifStuck: ['Check that the worker is running.'],
        },
      }),
    ).toBe(true);
  });

  it('accepts approvalRoleSource only for a compatible whole-plan approval step', () => {
    expect(DemoTSchemaAcceptsStep(approvalStep())).toBe(true);
    expect(
      DemoTSchemaAcceptsStep(
        approvalStep({ approvalRoleSource: 'missing_roles' }),
      ),
    ).toBe(true);
    expect(
      DemoTourSchema.safeParse({
        ...validTour(),
        steps: [
          approvalStep({ approvalRoleSource: 'missing_roles' }),
          validStep({ id: 'effect' }),
        ],
      }).success,
    ).toBe(true);

    const incompatible: Array<Record<string, unknown>> = [
      { approvalRoleSource: 'fixed_role' },
      { actionKind: 'observe' },
      { requiredRole: 'viewer' },
      { target: { screen: 'approvals.queue' } },
      {
        target: { screen: 'case', tab: 'actions' },
        anchors: ['case.actions.revision'],
      },
      { completion: { kind: 'proposal_status', in: ['pending_approval'] } },
      { completion: { kind: 'proposal_status', in: ['approved', 'rejected'] } },
      { completion: { kind: 'manual' } },
    ];
    for (const override of incompatible) {
      expect(
        DemoTSchemaAcceptsStep({
          ...approvalStep({ approvalRoleSource: 'missing_roles' }),
          ...override,
        }),
      ).toBe(false);
    }
    expect(DemoTSchemaAcceptsStep({ approvalRoleSource: 'missing_roles' })).toBe(false);

    const parsed = DemoTourSchema.safeParse(validTour());
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.steps[0]?.approvalRoleSource).toBeUndefined();
    }
  });

  it('rejects manual completion for entryWhen', () => {
    expect(DemoTSchemaAcceptsStep({ entryWhen: { kind: 'manual' } })).toBe(false);
    expect(
      TourNonManualCompletionSchema.safeParse({ kind: 'manual' }).success,
    ).toBe(false);
    expect(
      DemoTSchemaAcceptsStep({
        entryWhen: { kind: 'run_status', in: ['waiting_input'] },
      }),
    ).toBe(true);
  });
});

describe('F71 target and anchor registry', () => {
  it('maps every closed anchor to at least one allowed target', () => {
    const samples: TourTarget[] = [
      { screen: 'dashboard' },
      { screen: 'demo.catalog' },
      { screen: 'demo.customer' },
      { screen: 'approvals.queue' },
      { screen: 'approvals.proposal' },
      { screen: 'document' },
      { screen: 'cases.list' },
      { screen: 'documents.list' },
      ...CASE_TABS.map((tab): TourTarget => ({ screen: 'case', tab })),
    ];
    for (const anchorId of TOUR_ANCHOR_IDS) {
      expect(
        samples.some((target) => isTourAnchorAllowedForTarget(anchorId, target)),
        anchorId,
      ).toBe(true);
    }
  });

  it('allows only the anchors owned by the target screen and case tab', () => {
    const cases: Array<[string, TourTarget, boolean]> = [
      ['dashboard.attention', { screen: 'dashboard' }, true],
      ['dashboard.runtime', { screen: 'demo.catalog' }, false],
      [
        'demo.scenario.launch',
        { screen: 'demo.catalog', scenarioId: 'a-supplier-delay' },
        true,
      ],
      ['case.tab', { screen: 'case', tab: 'overview' }, true],
      ['case.evidence.locator', { screen: 'case', tab: 'evidence' }, true],
      ['case.evidence.locator', { screen: 'case', tab: 'overview' }, false],
      ['case.history.receipt', { screen: 'case', tab: 'history' }, true],
      ['case.history.receipt', { screen: 'case', tab: 'trace' }, false],
      ['approvals.decision', { screen: 'approvals.proposal' }, true],
      ['approvals.decision', { screen: 'approvals.queue' }, false],
      ['document.resume', { screen: 'document' }, true],
    ];
    for (const [anchorId, target, expected] of cases) {
      expect(
        isTourAnchorAllowedForTarget(
          TourAnchorIdSchema.parse(anchorId),
          target,
        ),
        anchorId,
      ).toBe(expected);
    }

    expect(
      DemoTourSchema.safeParse({
        ...validTour(),
        steps: [
          validStep({
            target: { screen: 'case', tab: 'overview' },
            anchors: ['case.evidence.locator'],
          }),
          validStep({ id: 'second' }),
        ],
      }).success,
    ).toBe(false);
  });
});

describe('F71 action progress contract', () => {
  it('parses a bounded revision-scoped progress snapshot', () => {
    expect(ActionProposalProgressSchema.safeParse(validProgress()).success).toBe(true);
    const base = validProgress();
    const itemId = (base['items'] as Array<{ itemId: string }>)[0]!.itemId;
    const withReceipt = validProgress({
      items: [
        {
          itemId,
          kind: 'case.add_internal_note',
          status: 'succeeded',
          receipt: {
            id: uuid(15),
            recordedAt: TIMESTAMP,
            result: {
              system: 'enterprise',
              type: 'purchase_order',
              id: uuid(16),
              version: 1,
            },
          },
        },
      ],
    });
    expect(ActionProposalProgressSchema.safeParse(withReceipt).success).toBe(true);
  });

  it('rejects malformed ids, extra keys and more than six planned items', () => {
    expect(
      ActionProposalProgressSchema.safeParse(validProgress({ sandboxId: 'not-a-uuid' }))
        .success,
    ).toBe(false);
    expect(
      ActionProposalProgressSchema.safeParse(validProgress({ actor: 'operator' })).success,
    ).toBe(false);
    const items = Array.from({ length: 7 }, (_, index) => ({
      itemId: uuid(20 + index),
      kind: 'case.add_internal_note',
      status: null,
      receipt: null,
    }));
    expect(ActionProposalProgressSchema.safeParse(validProgress({ items })).success).toBe(
      false,
    );
    const base = validProgress();
    const itemId = (base['items'] as Array<{ itemId: string }>)[0]!.itemId;
    expect(
      ActionProposalProgressSchema.safeParse(
        validProgress({
          items: [
            {
              itemId,
              kind: 'case.add_internal_note',
              status: 'succeeded',
              receipt: {
                id: 'receipt-1',
                recordedAt: TIMESTAMP,
                result: { system: 'enterprise', type: 'purchase_order', id: uuid(16), version: 1 },
              },
            },
          ],
        }),
      ).success,
    ).toBe(false);
  });

  it('rejects duplicate or unordered role lists', () => {
    expect(
      ActionProposalProgressSchema.safeParse(
        validProgress({ filledRoles: ['approver_ops', 'approver_ops'] }),
      ).success,
    ).toBe(false);
    expect(
      ActionProposalProgressSchema.safeParse(
        validProgress({ filledRoles: ['approver_finance', 'approver_ops'] }),
      ).success,
    ).toBe(false);
    expect(
      ActionProposalProgressSchema.safeParse(
        validProgress({ missingRoles: ['approver_finance', 'approver_ops'] }),
      ).success,
    ).toBe(false);
  });
});

describe('F71 compatibility with existing demo content', () => {
  it('accepts the version-3 tours and the legacy guided-path projection', () => {
    const manifest = JSON.parse(
      readFileSync(path.join(root, 'fixtures/scenarios/manifest.json'), 'utf8'),
    ) as { version: number; tours: unknown[]; guidedPaths?: unknown[] };
    expect(manifest.version).toBe(3);
    expect('guidedPaths' in manifest).toBe(false);
    expect(manifest.tours).toHaveLength(4);
    for (const tour of manifest.tours) {
      expect(DemoTourSchema.safeParse(tour).success).toBe(true);
    }

    const legacyGuidedPaths = [
      {
        id: 'overview-60s',
        title: '60-second overview',
        durationLabel: 'About 1 minute',
        steps: [
          {
            label: 'Where you are',
            href: '/',
            description: 'The operations dashboard for the replay sandbox.',
          },
          {
            label: 'What can be demonstrated',
            href: '/demo',
            description: 'The demo catalog of scenarios and variants.',
          },
        ],
      },
      {
        id: 'supply-5m',
        title: 'Supply exception',
        durationLabel: 'About 5 minutes',
        steps: [
          {
            label: 'Launch the supplier delay',
            href: '/demo',
            description: 'Launch the supplier notice replay.',
          },
          {
            label: 'The simulated effect',
            href: '/cases',
            description: 'Confirm the recorded enterprise receipt.',
          },
        ],
      },
    ];
    for (const guidedPath of legacyGuidedPaths) {
      expect(DemoGuidedPathSchema.safeParse(guidedPath).success).toBe(true);
    }

    const response = {
      mode: 'replay',
      businessDate: '2026-11-02T09:00:00.000Z',
      sandbox: null,
      scenarios: [],
      variants: [],
      tours: manifest.tours,
      guidedPaths: legacyGuidedPaths,
      cost: {
        replayActualMicrousd: '0',
        replayLabel: 'Replay: zero inference cost',
        live: {
          enabled: false,
          maximumUsdMicrousd: '5000000',
          maximumLabel: 'USD 5.00 hard ceiling per live evaluation invocation',
          tariffDate: '2026-11-26',
          pricingSnapshotPath: 'config/pricing.snapshot.json',
          pricingSnapshotRevision: 'pricing-snapshot-2026-11-26',
          estimateStatus: 'unknown',
          estimateLabel: 'No paid run is enabled in this build.',
          disabledReasons: ['The demo launcher is replay-only in this build.'],
        },
      },
      fixtureProvenance: {
        kind: 'synthetic_authored',
        license: 'Repository-owned synthetic fixtures',
        note: 'Authored replay fixtures for this repository.',
      },
      securityVariants: [],
    };
    expect(DemoCatalogResponseSchema.safeParse(response).success).toBe(true);
  });
});

describe('F71 customer template parity', () => {
  it('keeps the shared template ids in exact parity with the web templates', () => {
    const source = readFileSync(
      path.join(root, 'apps/web/src/features/customer/request-intake.tsx'),
      'utf8',
    );
    const start = source.indexOf('export const CUSTOMER_CLAIM_TEMPLATES');
    expect(start).toBeGreaterThanOrEqual(0);
    const end = source.indexOf('];', start);
    expect(end).toBeGreaterThan(start);
    const block = source.slice(start, end);
    const ids = [...block.matchAll(/\bid:\s*'([a-z0-9-]+)'/g)].map(
      (match) => match[1],
    );
    expect(ids.length).toBe(CUSTOMER_TEMPLATE_IDS.length);
    expect([...ids].sort()).toEqual([...CUSTOMER_TEMPLATE_IDS].sort());
    expect(new Set(ids).size).toBe(ids.length);
    for (const templateId of CUSTOMER_TEMPLATE_IDS) {
      expect(CustomerTemplateIdSchema.safeParse(templateId).success).toBe(true);
    }
  });
});
