import { describe, expect, it } from 'vitest';
import type { AdmittedOperationRecord } from '@nexus/application/admission/operations';
import {
  assertAdmissionInput,
  assertOperationAdmission,
  executionInputHashFromParts,
  operationExecutionContext,
} from '@nexus/application/admission/operations';
import { AssistantService } from '@nexus/application/assistant/service';
import type {
  AssistantCaseContext,
  AssistantStore,
} from '@nexus/application/assistant/definition';
import {
  AssistantConflictError,
  AssistantValidationError,
} from '@nexus/application/assistant/errors';
import {
  DashboardBriefingError,
  DashboardBriefingService,
  ReplayBriefingGenerator,
  briefingGenerationKind,
  type DashboardBriefingStore,
} from '@nexus/application/dashboard/briefing';
import {
  AssistantRunSchema,
  DashboardBriefingRequestSchema,
  DashboardBriefingSchema,
  DashboardSnapshotSchema,
  type AssistantRun,
  type DashboardBriefing,
} from '@nexus/contracts';

const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const ADMISSION_ID = '00000000-0000-4000-8000-0000000000b1';
const CASE_ID = 'f8700000-0000-4000-8000-000000000001';
const RUN_ID = 'f8700000-0000-4000-8000-000000000002';
const CONVERSATION_ID = 'f8700000-0000-4000-8000-000000000003';
const HASH = 'a'.repeat(64);

const CASE_CONTEXT: AssistantCaseContext = {
  caseId: CASE_ID,
  title: 'F87 case',
  summary: null,
  status: 'resolved',
  version: 1,
  terminalReason: 'resolved',
  verifiedDiscrepancyMinor: null,
  discrepancyEvidenceId: null,
};

function admission(
  input: Partial<AdmittedOperationRecord> = {},
): AdmittedOperationRecord {
  return {
    admissionId: ADMISSION_ID,
    sandboxId: SANDBOX_ID,
    operationKind: 'assistant',
    mode: 'live',
    state: 'admitted',
    maxMicrousd: '50000',
    inputHash: executionInputHashFromParts([
      'assistant',
      CASE_ID,
      '',
      'Summarize the case.',
    ]),
    provenance: 'explicit-live-admission',
    admittedAt: '2026-12-08T00:00:00.000Z',
    expiresAt: '2026-12-09T00:00:00.000Z',
    config: {
      revisionId: '00000000-0000-4000-8000-0000000000c1',
      configRevision: 'models-live-f87',
      configHash: HASH,
      configContent: { revision: 'models-live-f87' },
      promptHashes: [HASH],
      priceIdentity: 'pricing:f87',
      expiresAt: null,
    },
    ...input,
  };
}

function assistantRun(input: Partial<AssistantRun> = {}): AssistantRun {
  return AssistantRunSchema.parse({
    id: RUN_ID,
    sandboxId: SANDBOX_ID,
    conversationId: CONVERSATION_ID,
    caseId: CASE_ID,
    status: 'queued',
    mode: 'live',
    admissionId: ADMISSION_ID,
    configRevision: 'models-live-f87',
    maxMicrousd: '50000',
    question: 'Summarize the case.',
    answer: null,
    citations: [],
    cost: null,
    errorCode: null,
    version: 1,
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:00:00.000Z',
    ...input,
  });
}

function assistantStore(
  overrides: Partial<AssistantStore> = {},
): AssistantStore {
  const created: AssistantRun[] = [];
  const base = {
    getActiveSandbox: async () => SANDBOX_ID,
    getCaseContext: async () => CASE_CONTEXT,
    findAdmission: async () => admission(),
    createRun: async (input: Parameters<AssistantStore['createRun']>[0]) => {
      const run = assistantRun({
        id: input.runId,
        mode: input.mode,
        admissionId: input.admissionId,
        configRevision: input.configRevision,
        maxMicrousd: input.maxMicrousd,
        question: input.question,
      });
      created.push(run);
      return run;
    },
    findRunByIdempotencyKey: async () => null,
    getRun: async () => null,
    getConversation: async () => ({
      conversation: {
        id: CONVERSATION_ID,
        sandboxId: SANDBOX_ID,
        caseId: CASE_ID,
        title: 'F87 conversation',
        version: 1,
        createdAt: '2026-12-08T00:00:00.000Z',
        updatedAt: '2026-12-08T00:00:00.000Z',
      },
      messages: [],
    }),
    listEvents: async () => [],
    cancelRun: async () => ({
      ok: false as const,
      conflict: 'NOT_FOUND' as const,
    }),
    claimNextRun: async () => null,
    ensureBudgetAccount: async () => '00000000-0000-4000-8000-0000000000d1',
    appendEvents: async () => undefined,
    finishRun: async () => assistantRun({ status: 'completed' }),
    failRun: async () => assistantRun({ status: 'failed' }),
    searchCases: async () => [],
    getEvidence: async () => null,
    searchApprovedMemory: async () => [],
    ...overrides,
  } satisfies AssistantStore;
  return base;
}

describe('F87 assistant and briefing admission', () => {
  it('derives assistant mode and maximum from the admission, not the runtime', async () => {
    const store = assistantStore({
      findAdmission: async () =>
        admission({ mode: 'replay', maxMicrousd: '0' }),
    });
    const service = new AssistantService(store);
    const run = await service.createRun(
      {
        caseId: CASE_ID,
        question: 'Summarize the case.',
        mode: 'live',
        admissionId: ADMISSION_ID,
      },
      {
        actor: { id: 'operator', roles: ['operator'] },
        requestId: 'r1',
        correlationId: 'c1',
        idempotencyKey: '00000000-0000-4000-8000-0000000000e1',
      },
    ).catch((error: unknown) => error);
    // The request's live mode disagrees with the replay admission.
    expect(run).toBeInstanceOf(AssistantValidationError);
  });

  it('accepts an admitted live assistant run and copies its immutable pin', async () => {
    let captured: Parameters<AssistantStore['createRun']>[0] | undefined;
    const store = assistantStore({
      createRun: async (input) => {
        captured = input;
        return assistantRun({
          id: input.runId,
          mode: input.mode,
          admissionId: input.admissionId,
          configRevision: input.configRevision,
          maxMicrousd: input.maxMicrousd,
          question: input.question,
        });
      },
    });
    const service = new AssistantService(store);
    const run = await service.createRun(
      {
        caseId: CASE_ID,
        question: 'Summarize the case.',
        admissionId: ADMISSION_ID,
      },
      {
        actor: { id: 'operator', roles: ['operator'] },
        requestId: 'r1',
        correlationId: 'c1',
        idempotencyKey: '00000000-0000-4000-8000-0000000000e2',
      },
    );
    expect(run.mode).toBe('live');
    expect(run.admissionId).toBe(ADMISSION_ID);
    expect(run.configRevision).toBe('models-live-f87');
    expect(run.maxMicrousd).toBe('50000');
    expect(captured).toBeDefined();
    expect(captured?.executionContext?.admissionId).toBe(ADMISSION_ID);
    expect(captured?.executionContext?.mode).toBe('live');
    expect(captured?.executionContext?.configHash).toBe(HASH);
  });

  it('refuses a live assistant request without an admission but keeps legacy replay', async () => {
    const store = assistantStore();
    const service = new AssistantService(store);
    const error = await service.createRun(
      { caseId: CASE_ID, question: 'Summarize the case.', mode: 'live' },
      {
        actor: { id: 'operator', roles: ['operator'] },
        requestId: 'r1',
        correlationId: 'c1',
        idempotencyKey: '00000000-0000-4000-8000-0000000000e3',
      },
    ).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(AssistantValidationError);

    const replay = await service.createRun(
      { caseId: CASE_ID, question: 'Summarize the case.' },
      {
        actor: { id: 'operator', roles: ['operator'] },
        requestId: 'r2',
        correlationId: 'c2',
        idempotencyKey: '00000000-0000-4000-8000-0000000000e4',
      },
    );
    expect(replay.mode).toBe('replay');
    expect(replay.admissionId).toBeNull();
    expect(replay.maxMicrousd).toBe('0');
  });

  it('rejects a changed question, foreign kind and expired admission', async () => {
    const service = new AssistantService(assistantStore());
    const write = {
      actor: { id: 'operator', roles: ['operator'] },
      requestId: 'r1',
      correlationId: 'c1',
      idempotencyKey: '00000000-0000-4000-8000-0000000000e5',
    };
    await expect(
      service.createRun(
        {
          caseId: CASE_ID,
          question: 'A different question.',
          admissionId: ADMISSION_ID,
        },
        write,
      ),
    ).rejects.toBeInstanceOf(AssistantValidationError);

    const foreign = new AssistantService(
      assistantStore({
        findAdmission: async () =>
          admission({ operationKind: 'briefing' }),
      }),
    );
    await expect(
      foreign.createRun(
        {
          caseId: CASE_ID,
          question: 'Summarize the case.',
          admissionId: ADMISSION_ID,
        },
        { ...write, idempotencyKey: '00000000-0000-4000-8000-0000000000e6' },
      ),
    ).rejects.toBeInstanceOf(AssistantValidationError);

    const expired = new AssistantService(
      assistantStore({
        findAdmission: async () =>
          admission({ expiresAt: '2020-01-01T00:00:00.000Z' }),
      }),
    );
    await expect(
      expired.createRun(
        {
          caseId: CASE_ID,
          question: 'Summarize the case.',
          admissionId: ADMISSION_ID,
        },
        { ...write, idempotencyKey: '00000000-0000-4000-8000-0000000000e7' },
      ),
    ).rejects.toBeInstanceOf(AssistantConflictError);
  });

  it('builds one canonical admission input identity and rejects a changed one', () => {
    const parts = ['assistant', CASE_ID, '', 'Summarize the case.'];
    expect(executionInputHashFromParts(parts)).toMatch(/^[a-f0-9]{64}$/);
    const record = admission({ inputHash: executionInputHashFromParts(parts) });
    expect(() => assertAdmissionInput(record, parts)).not.toThrow();
    expect(() => assertAdmissionInput(record, [...parts, 'extra'])).toThrow(
      /input changed/,
    );
    expect(() => assertOperationAdmission(record, 'briefing')).toThrow(
      /not a briefing operation/,
    );
    const context = operationExecutionContext({
      admission: record,
      operationKind: 'assistant',
      inputHash: record.inputHash,
      provenance: 'explicit-assistant-live',
    });
    expect(context.mode).toBe('live');
    expect(context.maxMicrousd).toBe('50000');
    expect(context.configContent).toEqual({ revision: 'models-live-f87' });
  });

  it('requires an admission field on the briefing request and dispatches by context', async () => {
    expect(
      DashboardBriefingRequestSchema.safeParse({}).success,
    ).toBe(false);
    expect(
      DashboardBriefingRequestSchema.safeParse({ admissionId: ADMISSION_ID })
        .success,
    ).toBe(true);
    expect(briefingGenerationKind(null)).toBe('replay');
    expect(briefingGenerationKind(admissionContext('replay'))).toBe('replay');
    expect(briefingGenerationKind(admissionContext('live'))).toBe('live');
  });

  it('creates a briefing from an admitted briefing operation only', async () => {
    const briefing = briefingRecord();
    const store: DashboardBriefingStore = {
      getActiveSandbox: async () => SANDBOX_ID,
      findAdmission: async () =>
        admission({
          operationKind: 'briefing',
          inputHash: executionInputHashFromParts(['briefing']),
        }),
      createBriefing: async (input) => {
        expect(input.admission.admissionId).toBe(ADMISSION_ID);
        expect(input.executionContext.operationKind).toBe('briefing');
        return briefing;
      },
      getBriefing: async () => briefing,
      claimNextBriefing: async () => null,
      ensureBudgetAccount: async () => 'account',
      finishBriefing: async () => briefing,
      failBriefing: async () => briefing,
    };
    const service = new DashboardBriefingService(store);
    const created = await service.create(
      snapshot(),
      'f87-operator',
      '00000000-0000-4000-8000-0000000000f1',
      ADMISSION_ID,
    );
    expect(created.id).toBe(briefing.id);

    const foreign = new DashboardBriefingService({
      ...store,
      findAdmission: async () =>
        admission({
          operationKind: 'assistant',
          inputHash: executionInputHashFromParts(['briefing']),
        }),
    });
    await expect(
      foreign.create(
        snapshot(),
        'f87-operator',
        '00000000-0000-4000-8000-0000000000f2',
        ADMISSION_ID,
      ),
    ).rejects.toBeInstanceOf(DashboardBriefingError);
  });

  it('keeps the replay briefing deterministic with zero spend and no usage', async () => {
    const generated = await new ReplayBriefingGenerator().generate({
      briefing: briefingRecord(),
      snapshot: snapshot(),
      executionContext: null,
      budgetAccountId: null,
    });
    expect(generated.cost).toEqual({ amountMicrousd: '0', basis: 'replay' });
    expect(generated.usage).toBeNull();
    expect(generated.sections.length).toBeGreaterThan(0);
  });
});

function admissionContext(mode: 'replay' | 'live') {
  return operationExecutionContext({
    admission: admission({
      mode,
      operationKind: 'briefing',
      inputHash: executionInputHashFromParts(['briefing']),
    }),
    operationKind: 'briefing',
    inputHash: executionInputHashFromParts(['briefing']),
    provenance: mode === 'live' ? 'explicit-briefing-live' : 'explicit-briefing-replay',
  });
}

function briefingRecord(): DashboardBriefing {
  return DashboardBriefingSchema.parse({
    id: 'f8700000-0000-4000-8000-000000000010',
    sandboxId: SANDBOX_ID,
    snapshotId: 'f8700000-0000-4000-8000-000000000011',
    asOf: '2026-12-08T00:00:00.000Z',
    status: 'queued',
    mode: 'replay',
    admissionId: ADMISSION_ID,
    configRevision: 'models-live-f87',
    maxMicrousd: '0',
    sections: [],
    usage: null,
    cost: null,
    errorCode: null,
    createdAt: '2026-12-08T00:00:00.000Z',
    completedAt: null,
  });
}

function snapshot() {
  return DashboardSnapshotSchema.parse({
    snapshotId: 'f8700000-0000-4000-8000-000000000011',
    sandboxId: SANDBOX_ID,
    asOf: '2026-12-08T00:00:00.000Z',
    version: 'f87-material',
    counts: {
      cases: {
        new: 0,
        investigating: 0,
        needsInput: 0,
        needsApproval: 0,
        executing: 0,
        resolved: 1,
        escalated: 0,
        cancelled: 0,
      },
      runs: {
        queued: 0,
        running: 0,
        waitingInput: 0,
        waitingApproval: 0,
        waitingDependency: 0,
        blocked: 0,
        budgetExhausted: 0,
        completed: 1,
        failed: 0,
        cancelled: 0,
      },
      actions: {
        pending: 0,
        inProgress: 0,
        succeeded: 0,
        retryableFailure: 0,
        unknown: 0,
        permanentFailure: 0,
        cancelled: 0,
      },
      ai: {
        calls: 0,
        replayCalls: 0,
        liveCalls: 0,
        reservedCalls: 0,
        settledCalls: 0,
        failedCalls: 0,
        uncertainCalls: 0,
        settledMicrousd: '0',
        reservedMicrousd: '0',
      },
      pendingApprovals: 0,
      deadLetters: 0,
    },
    metrics: [
      {
        key: 'cases.open',
        label: 'Open cases',
        value: '0',
        unit: 'count',
        sourceIds: [],
      },
    ],
    attention: [],
    caseIds: [],
  });
}
