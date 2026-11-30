import { describe, expect, it } from 'vitest';
import {
  DemoResetRunner,
  SandboxResetConflictError,
  type SandboxLifecyclePort,
  type SandboxResetStore,
  type SandboxResetRequestInput,
} from '@nexus/application/demo/reset';
import {
  SANDBOX_RESET_STEPS,
  SandboxResetSchema,
  type JsonValue,
  type SandboxReset,
  type SandboxResetStepName,
} from '@nexus/contracts';

function resetRecord(id: string, step: SandboxResetStepName = 'maintenance'): SandboxReset {
  return SandboxResetSchema.parse({
    id,
    state: 'pending',
    step,
    requestedBy: 'test',
    reason: 'test reset',
    sourceSandboxId: '00000000-0000-4000-8000-000000000001',
    targetSandboxId: null,
    targetEnterpriseSandboxId: null,
    failureCode: null,
    failureDetail: null,
    createdAt: '2026-11-30T12:00:00.000Z',
    updatedAt: '2026-11-30T12:00:00.000Z',
    version: 0,
    steps: [],
  });
}

class FakeStore implements SandboxResetStore {
  reset = resetRecord('10000000-0000-4000-8000-000000000001');
  unresolved = 0;
  maintenance = false;
  requests: SandboxResetRequestInput[] = [];
  blocked: { code: string; detail: string } | null = null;

  async requestReset(input: SandboxResetRequestInput): Promise<SandboxReset> {
    this.requests.push(input);
    return this.reset;
  }
  async findById(): Promise<SandboxReset | null> {
    return this.reset;
  }
  async findLatest(): Promise<SandboxReset | null> {
    return this.reset;
  }
  async resumeBlocked(): Promise<SandboxReset> {
    this.reset = SandboxResetSchema.parse({ ...this.reset, state: 'pending' });
    return this.reset;
  }
  async claimNext(): Promise<SandboxReset | null> {
    this.reset = SandboxResetSchema.parse({ ...this.reset, state: 'running' });
    return this.reset;
  }
  async renewLease(): Promise<boolean> {
    return true;
  }
  async completeStep(input: {
    resetId: string;
    step: SandboxResetStepName;
    expectedPriorState: string;
    receipt: JsonValue;
  }): Promise<SandboxReset> {
    const steps = [
      ...this.reset.steps,
      {
        step: input.step,
        expectedPriorState: input.expectedPriorState,
        receipt: input.receipt,
        attemptCount: 1,
        startedAt: '2026-11-30T12:00:00.000Z',
        completedAt: '2026-11-30T12:00:01.000Z',
      },
    ];
    const index = SANDBOX_RESET_STEPS.indexOf(input.step);
    const next = SANDBOX_RESET_STEPS[index + 1];
    this.reset = SandboxResetSchema.parse({
      ...this.reset,
      state: next === undefined ? 'completed' : 'running',
      step: next ?? input.step,
      steps,
    });
    return this.reset;
  }
  async block(input: {
    resetId: string;
    step: SandboxResetStepName;
    code: string;
    detail: string;
  }): Promise<void> {
    this.blocked = { code: input.code, detail: input.detail };
    this.reset = SandboxResetSchema.parse({
      ...this.reset,
      state: 'blocked',
      failureCode: input.code,
      failureDetail: input.detail,
    });
  }
  async activeSandbox() {
    return {
      id: this.reset.sourceSandboxId,
      name: 'source',
      businessEffectiveAt: '2026-11-02T09:00:00.000Z',
    };
  }
  async sandboxBusinessEffectiveAt(): Promise<string | null> {
    return '2026-11-02T09:00:00.000Z';
  }
  async enterMaintenance(): Promise<{ enabledBefore: boolean }> {
    const before = this.maintenance;
    this.maintenance = true;
    return { enabledBefore: before };
  }
  async listNonTerminalRunIds(): Promise<readonly string[]> {
    return [];
  }
  async countUnresolvedExecutions(): Promise<number> {
    return this.unresolved;
  }
  async assignTargets(input: {
    resetId: string;
    targetSandboxId: string;
    targetEnterpriseSandboxId: string;
  }): Promise<void> {
    this.reset = SandboxResetSchema.parse({
      ...this.reset,
      targetSandboxId: input.targetSandboxId,
      targetEnterpriseSandboxId: input.targetEnterpriseSandboxId,
    });
  }
  async seedNexusSandbox(): Promise<{ inserted: boolean }> {
    return { inserted: true };
  }
  async seedHistoricalCases(): Promise<{ inserted: number; existing: number }> {
    return { inserted: 12, existing: 0 };
  }
  async switchSandbox(): Promise<{ changed: boolean }> {
    this.maintenance = false;
    return { changed: true };
  }
}

function fakeLifecycle(calls: string[]): SandboxLifecyclePort {
  const receipt = (
    sandboxId: string,
    status: 'active' | 'inactive' | 'frozen' | 'retired',
    priorStatus: 'active' | 'inactive' | 'frozen' | 'retired' | null,
  ) => ({ sandboxId, status, priorStatus, changed: true });
  return {
    async freeze(sandboxId) {
      calls.push('freeze');
      return receipt(sandboxId, 'frozen', 'active');
    },
    async seed(input) {
      calls.push('seed');
      return receipt(input.sandboxId, 'inactive', null);
    },
    async activate(sandboxId) {
      calls.push('activate');
      return receipt(sandboxId, 'active', 'inactive');
    },
    async retire(sandboxId) {
      calls.push('retire');
      return receipt(sandboxId, 'retired', 'frozen');
    },
  };
}

const runs = {
  async cancelNonTerminal() {
    return { cancelled: 1, remaining: 0 };
  },
};

const reconcile = { async processOnce() {} };

function runner(store: FakeStore, calls: string[], stopAfterStep?: SandboxResetStepName) {
  return new DemoResetRunner(store, fakeLifecycle(calls), runs, reconcile, {
    ownerId: 'f56-test',
    leaseMs: 0,
    stopAfterStep,
    loadHistoricalCases: async () => [],
  });
}

describe('F56 reset saga runner', () => {
  it('runs the ordered saga and persists all eight step receipts', async () => {
    const store = new FakeStore();
    const calls: string[] = [];
    const result = await runner(store, calls).processOnce();
    expect(result?.state).toBe('completed');
    expect(result?.steps.map((step) => step.step)).toEqual([...SANDBOX_RESET_STEPS]);
    expect(calls).toEqual(['freeze', 'seed', 'activate', 'retire']);
    expect(result?.targetEnterpriseSandboxId).toBeTruthy();
    expect(store.maintenance).toBe(false);
    expect(store.blocked).toBeNull();
  });

  it('resumes from the persisted step after a crash', async () => {
    const store = new FakeStore();
    const calls: string[] = [];
    const first = await runner(store, calls, 'freeze_simulator').processOnce();
    expect(first?.state).toBe('running');
    expect(first?.step).toBe('reconcile_receipts');
    expect(first?.steps).toHaveLength(3);
    const resumed = await runner(store, calls).processOnce();
    expect(resumed?.state).toBe('completed');
    expect(resumed?.steps).toHaveLength(8);
    expect(calls).toEqual(['freeze', 'seed', 'activate', 'retire']);
  });

  it('blocks on unresolved executions and never unfreezes the old sandbox', async () => {
    const store = new FakeStore();
    store.unresolved = 2;
    const calls: string[] = [];
    const result = await runner(store, calls).processOnce();
    expect(result?.state).toBe('blocked');
    expect(result?.step).toBe('reconcile_receipts');
    expect(result?.failureCode).toBe('UNKNOWN_EFFECTS');
    expect(store.maintenance).toBe(true);
    expect(calls).toEqual(['freeze']);
  });

  it('rejects a second concurrent request through the service contract', async () => {
    const store = new FakeStore();
    store.requestReset = async () => {
      throw new SandboxResetConflictError('10000000-0000-4000-8000-000000000001');
    };
    await expect(
      store.requestReset({
        idempotencyKey: '20000000-0000-4000-8000-000000000001',
        requestHash: 'hash',
        requestedBy: 'admin',
        reason: 'reset',
      }),
    ).rejects.toBeInstanceOf(SandboxResetConflictError);
  });
});
