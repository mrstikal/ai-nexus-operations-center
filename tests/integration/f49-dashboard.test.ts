import { describe, expect, it } from 'vitest';
import {
  DashboardBriefingSchema,
  DashboardSnapshotSchema,
  type DashboardAttentionItem,
  type DashboardSnapshot,
} from '@nexus/contracts';
import {
  DashboardQueryService,
  type DashboardSnapshotCache,
  type DashboardStore,
} from '@nexus/application/dashboard/queries';
import { buildAttentionItems } from '@nexus/application/dashboard/alerts';
import {
  BriefingGenerationError,
  DashboardBriefingProcessor,
  ReplayBriefingGenerator,
  validateBriefingSections,
  type BriefingGenerator,
  type DashboardBriefingStore,
} from '@nexus/application/dashboard/briefing';

const SANDBOX = '00000000-0000-4000-8000-000000000001';
const CASE_ID = 'f4900000-0000-4000-8000-000000000001';
const RUN_ID = 'f4900000-0000-4000-8000-000000000002';
const DEAD_ID = 'f4900000-0000-4000-8000-000000000003';
const EXECUTION_ID = 'f4900000-0000-4000-8000-000000000004';

function snapshot(): DashboardSnapshot {
  return DashboardSnapshotSchema.parse({
    snapshotId: 'f4900000-0000-4000-8000-000000000010',
    sandboxId: SANDBOX,
    asOf: '2026-11-30T09:30:00.000Z',
    version: 'material-v1',
    counts: {
      cases: {
        new: 1,
        investigating: 1,
        needsInput: 1,
        needsApproval: 1,
        executing: 0,
        resolved: 2,
        escalated: 1,
        cancelled: 1,
      },
      runs: {
        queued: 0,
        running: 0,
        waitingInput: 0,
        waitingApproval: 1,
        waitingDependency: 0,
        blocked: 1,
        budgetExhausted: 1,
        completed: 1,
        failed: 0,
        cancelled: 0,
      },
      actions: {
        pending: 0,
        inProgress: 0,
        succeeded: 2,
        retryableFailure: 0,
        unknown: 1,
        permanentFailure: 0,
        cancelled: 0,
      },
      ai: {
        calls: 3,
        replayCalls: 1,
        liveCalls: 2,
        reservedCalls: 1,
        settledCalls: 2,
        failedCalls: 0,
        uncertainCalls: 0,
        settledMicrousd: '1200',
        reservedMicrousd: '500',
      },
      pendingApprovals: 1,
      deadLetters: 1,
    },
    metrics: [
      {
        key: 'cases.open',
        label: 'Open cases',
        value: '4',
        unit: 'count',
        sourceIds: [CASE_ID],
      },
      {
        key: 'cases.needs_input',
        label: 'Cases needing input',
        value: '1',
        unit: 'count',
        sourceIds: [CASE_ID],
      },
      {
        key: 'cases.needs_approval',
        label: 'Cases awaiting approval',
        value: '1',
        unit: 'count',
        sourceIds: [CASE_ID],
      },
      {
        key: 'cases.resolved',
        label: 'Resolved cases',
        value: '2',
        unit: 'count',
        sourceIds: [],
      },
      {
        key: 'runs.blocked',
        label: 'Blocked workflow runs',
        value: '1',
        unit: 'count',
        sourceIds: [RUN_ID],
      },
      {
        key: 'runs.budget_exhausted',
        label: 'Budget-exhausted workflow runs',
        value: '1',
        unit: 'count',
        sourceIds: [RUN_ID],
      },
      {
        key: 'events.dead_letters',
        label: 'Dead-letter events',
        value: '1',
        unit: 'count',
        sourceIds: [DEAD_ID],
      },
      {
        key: 'actions.unknown',
        label: 'Unknown action executions',
        value: '1',
        unit: 'count',
        sourceIds: [EXECUTION_ID],
      },
      {
        key: 'ai.calls',
        label: 'Model calls',
        value: '3',
        unit: 'count',
        sourceIds: [],
      },
      {
        key: 'ai.replay_calls',
        label: 'Replay model calls',
        value: '1',
        unit: 'count',
        sourceIds: [],
      },
      {
        key: 'ai.live_calls',
        label: 'Live model calls',
        value: '2',
        unit: 'count',
        sourceIds: [],
      },
      {
        key: 'ai.settled_microusd',
        label: 'Settled AI cost',
        value: '1200',
        unit: 'microusd',
        sourceIds: [],
      },
      {
        key: 'ai.reserved_microusd',
        label: 'Reserved or uncertain AI cost',
        value: '500',
        unit: 'microusd',
        sourceIds: [],
      },
    ],
    attention: [
      {
        id: `case:${CASE_ID}`,
        kind: 'case_needs_input',
        severity: 'review',
        title: 'Needs input',
        detail: null,
        caseId: CASE_ID,
        runId: null,
      },
    ],
    caseIds: [CASE_ID],
  });
}

describe('F49 dashboard query and briefing guards', () => {
  it('reads the database when the snapshot cache is unavailable', async () => {
    const store: DashboardStore = {
      getActiveSandbox: async () => SANDBOX,
      materialVersion: async () => 'material-v1',
      loadSnapshot: async () => ({
        asOf: '2026-11-30T09:30:00.000Z',
        counts: snapshot().counts,
        metrics: snapshot().metrics,
        attention: {
          needsInput: [{ id: CASE_ID, title: 'Needs input', updatedAt: '2026-11-30T09:00:00.000Z' }],
          needsApproval: [],
          escalated: [],
          blockedRuns: [],
          deadLetters: [],
          unknownActions: [],
        },
        caseIds: [CASE_ID],
      }),
    };
    const throwingCache: DashboardSnapshotCache = {
      get: async () => {
        throw new Error('cache down');
      },
      set: async () => {
        throw new Error('cache down');
      },
    };
    const service = new DashboardQueryService(store, throwingCache);
    const result = await service.getSnapshot();
    expect(result.counts.cases.needsInput).toBe(1);
    expect(result.metrics.find((metric) => metric.key === 'cases.open')?.value).toBe('4');
  });

  it('orders danger attention before review and keeps case links', () => {
    const items = buildAttentionItems({
      needsInput: [{ id: CASE_ID, title: 'Needs input', updatedAt: 'now' }],
      needsApproval: [],
      escalated: [],
      blockedRuns: [
        {
          runId: RUN_ID,
          caseId: CASE_ID,
          status: 'blocked',
          lastError: 'POLICY_BLOCK',
          updatedAt: 'now',
        },
      ],
      deadLetters: [
        {
          id: DEAD_ID,
          eventType: 'nexus.case.created.v1',
          reasonCode: 'SCHEMA_INVALID',
          reasonDetail: 'bad payload',
          receivedAt: 'now',
        },
      ],
      unknownActions: [
        {
          executionId: EXECUTION_ID,
          caseId: CASE_ID,
          commandKind: 'enterprise.post_goods_receipt',
          updatedAt: 'now',
        },
      ],
    });
    expect(items.map((item) => item.kind)).toEqual([
      'action_unknown',
      'dead_letter',
      'run_blocked',
      'case_needs_input',
    ]);
    expect(items[0]?.caseId).toBe(CASE_ID);
  });

  it('rejects a generated number that is not in the snapshot', () => {
    expect(() =>
      validateBriefingSections(snapshot(), [
        {
          title: 'Invented result',
          text: 'The operation saved 999 euros.',
          metricKeys: [],
          caseIds: [],
        },
      ]),
    ).toThrowError(/not in the snapshot/);
  });

  it('accepts the replay briefing and keeps only snapshot sources', async () => {
    const generated = await new ReplayBriefingGenerator().generate({
      briefing: {
        id: 'f4900000-0000-4000-8000-000000000030',
        sandboxId: SANDBOX,
        snapshotId: snapshot().snapshotId,
        asOf: snapshot().asOf,
        status: 'running',
        mode: 'replay',
        admissionId: null,
        configRevision: 'replay-legacy-v1',
        maxMicrousd: '0',
        sections: [],
        usage: null,
        cost: null,
        errorCode: null,
        createdAt: snapshot().asOf,
        completedAt: null,
      },
      snapshot: snapshot(),
      executionContext: null,
      budgetAccountId: null,
    });
    const sections = validateBriefingSections(snapshot(), generated.sections);
    expect(sections.length).toBeGreaterThan(0);
    expect(generated.cost.basis).toBe('replay');
    expect(generated.usage).toBeNull();
    expect(sections.flatMap((section) => section.caseIds)).toContain(CASE_ID);
  });

  it('marks a briefing failed on a budget error and on an unsupported number', async () => {
    const failures: DashboardAttentionItem[] = [];
    const store: DashboardBriefingStore = {
      getActiveSandbox: async () => SANDBOX,
      findAdmission: async () => null,
      createBriefing: async () => {
        throw new Error('not used');
      },
      getBriefing: async () => null,
      claimNextBriefing: async () => ({
        briefing: DashboardBriefingSchema.parse({
          id: 'f4900000-0000-4000-8000-000000000030',
          sandboxId: SANDBOX,
          snapshotId: snapshot().snapshotId,
          asOf: snapshot().asOf,
          status: 'running',
          mode: 'replay',
          admissionId: null,
          configRevision: 'replay-legacy-v1',
          maxMicrousd: '0',
          sections: [],
          usage: null,
          cost: null,
          errorCode: null,
          createdAt: snapshot().asOf,
          completedAt: null,
        }),
        snapshot: snapshot(),
        executionContext: null,
      }),
      ensureBudgetAccount: async () => 'f4900000-0000-4000-8000-000000000031',
      finishBriefing: async () => {
        throw new Error('should not finish');
      },
      failBriefing: async (input) => {
        failures.push({
          id: input.briefingId,
          kind: 'dead_letter',
          severity: 'danger',
          title: input.errorCode,
          detail: null,
          caseId: null,
          runId: null,
        });
        return DashboardBriefingSchema.parse({
          id: input.briefingId,
          sandboxId: SANDBOX,
          snapshotId: snapshot().snapshotId,
          asOf: snapshot().asOf,
          status: 'failed',
          mode: 'replay',
          admissionId: null,
          configRevision: 'replay-legacy-v1',
          maxMicrousd: '0',
          sections: [],
          usage: null,
          cost: null,
          errorCode: input.errorCode,
          createdAt: snapshot().asOf,
          completedAt: snapshot().asOf,
        });
      },
    };
    const budgetGenerator: BriefingGenerator = {
      requiresBudget: true,
      generate: async () => {
        throw new BriefingGenerationError('BUDGET_EXHAUSTED', 'no budget');
      },
    };
    const processor = new DashboardBriefingProcessor(store);
    expect(await processor.processNext(budgetGenerator)).toBe(true);
    expect(failures[0]?.title).toBe('BUDGET_EXHAUSTED');

    const unsupportedGenerator: BriefingGenerator = {
      requiresBudget: false,
      generate: async () => ({
        usage: null,
        cost: { amountMicrousd: '0', basis: 'replay' },
        sections: [
          {
            title: 'Unsupported',
            text: 'There are 999 cases.',
            metricKeys: [],
            caseIds: [],
          },
        ],
      }),
    };
    expect(await processor.processNext(unsupportedGenerator)).toBe(true);
    expect(failures[1]?.title).toBe('UNSUPPORTED_BRIEFING_NUMBER');

    const neverGenerator: BriefingGenerator = {
      requiresBudget: false,
      generate: () => new Promise(() => undefined),
    };
    const timeoutProcessor = new DashboardBriefingProcessor(store, 10);
    expect(await timeoutProcessor.processNext(neverGenerator)).toBe(true);
    expect(failures[2]?.title).toBe('BRIEFING_TIMEOUT');
  });
});
