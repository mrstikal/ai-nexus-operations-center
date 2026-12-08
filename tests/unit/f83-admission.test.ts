import { describe, expect, it } from 'vitest';
import {
  EXECUTION_ADMISSION_TTL_MS,
  OPERATION_HARD_CAP_MICROUSD,
  legacyReplayExecutionContext,
  type Actor,
} from '@nexus/contracts';
import {
  OperationAdmissionService,
  executionPreviewHash,
  type ExecutionConfigRecord,
  type OperationAdmissionStore,
  type StoredAdmission,
} from '@nexus/application/admission/service';
import { RunModelCaps } from '@nexus/ai/budgets';

const actor: Actor = {
  kind: 'human',
  id: '00000000-0000-4000-8000-000000000101',
  roles: ['operator'],
};

const liveConfig: ExecutionConfigRecord = {
  revisionId: '00000000-0000-4000-8000-000000000201',
  configRevision: 'models-live-r1',
  configHash: 'a'.repeat(64),
  configContent: { revision: 'models-live-r1', mode: 'live', roles: {}, fallback: null },
  promptHashes: ['b'.repeat(64)],
  priceIdentity: 'pricing:test',
  expiresAt: null,
};

const replayConfig: ExecutionConfigRecord = {
  revisionId: null,
  configRevision: 'models-replay-r1',
  configHash: 'c'.repeat(64),
  configContent: { revision: 'models-replay-r1', mode: 'replay', roles: {}, fallback: null },
  promptHashes: ['d'.repeat(64)],
  priceIdentity: 'pricing:test',
  expiresAt: null,
};

class MemoryAdmissionStore implements OperationAdmissionStore {
  rows = new Map<string, StoredAdmission>();
  now = new Date('2026-12-08T00:00:00.000Z');

  async resolveActiveSandbox(): Promise<{ id: string } | null> {
    return { id: '00000000-0000-4000-8000-000000000001' };
  }

  async configForMode(
    _sandboxId: string,
    mode: 'replay' | 'live',
  ): Promise<ExecutionConfigRecord | null> {
    return mode === 'live' ? liveConfig : replayConfig;
  }

  async insertPreview(input: {
    preview: {
      previewId: string;
      sandboxId: string;
      operationKind: StoredAdmission['operationKind'];
      mode: 'replay' | 'live';
      hardCapMicrousd: string;
      maxMicrousd: string;
      inputHash: string;
      previewHash: string;
      provenance: string;
      createdAt: string;
      expiresAt: string;
    };
    config: ExecutionConfigRecord;
    actor: Actor;
  }): Promise<void> {
    this.rows.set(input.preview.previewId, {
      admissionId: input.preview.previewId,
      sandboxId: input.preview.sandboxId,
      operationKind: input.preview.operationKind,
      mode: input.preview.mode,
      state: 'preview',
      config: input.config,
      hardCapMicrousd: input.preview.hardCapMicrousd,
      maxMicrousd: input.preview.maxMicrousd,
      inputHash: input.preview.inputHash,
      previewHash: input.preview.previewHash,
      provenance: input.preview.provenance,
      actorKind: input.actor.kind,
      actorId: input.actor.id,
      actorRoles: [...input.actor.roles],
      consentAt: null,
      idempotencyKey: null,
      budgetAccountId: null,
      createdAt: input.preview.createdAt,
      admittedAt: null,
      expiresAt: input.preview.expiresAt,
      revokedAt: null,
    });
  }

  async findById(_sandboxId: string, admissionId: string): Promise<StoredAdmission | null> {
    return this.rows.get(admissionId) ?? null;
  }

  async admit(input: {
    sandboxId: string;
    admissionId: string;
    maxMicrousd: string;
    consent: boolean;
    idempotencyKey: string;
    actor: Actor;
    now: Date;
    expiresAt: Date;
  }): Promise<{ admission: StoredAdmission; idempotent: boolean }> {
    const row = this.rows.get(input.admissionId);
    if (!row) {
      throw new Error('missing preview');
    }
    if (row.state === 'admitted') {
      return {
        admission: row,
        idempotent:
          row.idempotencyKey === input.idempotencyKey &&
          row.maxMicrousd === input.maxMicrousd,
      };
    }
    const admitted: StoredAdmission = {
      ...row,
      state: 'admitted',
      maxMicrousd: input.maxMicrousd,
      idempotencyKey: input.idempotencyKey,
      consentAt: input.consent ? input.now.toISOString() : null,
      admittedAt: input.now.toISOString(),
      expiresAt: input.expiresAt.toISOString(),
    };
    this.rows.set(input.admissionId, admitted);
    return { admission: admitted, idempotent: false };
  }

  async attachBudgetAccount(): Promise<void> {}

  async findAdmissionForBudgetAccount(): Promise<{
    admission: StoredAdmission | null;
    ambiguous: boolean;
  }> {
    return { admission: null, ambiguous: false };
  }

  async loadAdmissionExecutionContext() {
    return null;
  }

  async operationKind(admissionId: string) {
    return this.rows.get(admissionId)?.operationKind ?? null;
  }

  async loadExecutionContextForRun() {
    return null;
  }

  async liveConfigState() {
    return null;
  }

  async runExecutionState() {
    return { exists: false, context: null, invalid: false };
  }

  async loadExecutionContext() {
    return null;
  }
}

function service(
  store: MemoryAdmissionStore,
  ready = true,
): OperationAdmissionService {
  return new OperationAdmissionService(
    store,
    async () => ({
      mode: 'live',
      liveReady: ready,
      consequentialLive: true,
      disabledReason: null,
      blockers: [],
      operations: [
        { operation: 'consequential_workflow', ready, blockers: ready ? [] : [{ code: 'ROUTE_CHECK_FAILED', message: 'reviewer missing' }] },
        { operation: 'assistant', ready, blockers: [] },
        { operation: 'briefing', ready, blockers: [] },
        { operation: 'indexing', ready, blockers: [] },
      ],
      sandboxId: '00000000-0000-4000-8000-000000000001',
      businessDate: '2026-12-08',
      features: {
        revision: 'features-v1',
        consequentialLive: true,
        liveChat: true,
        liveVision: false,
        liveEmbeddings: false,
        liveReviewer: true,
      },
      validation: null,
      workerSignal: null,
    }),
    () => new Date('2026-12-08T00:00:00.000Z'),
  );
}

function previewBody(overrides: Record<string, unknown> = {}) {
  return {
    operationKind: 'supply',
    mode: 'live',
    maxMicrousd: '100000',
    inputHash: 'e'.repeat(64),
    ...overrides,
  };
}

describe('F83 execution admission', () => {
  it('uses the plan hard caps per operation kind', () => {
    expect(OPERATION_HARD_CAP_MICROUSD).toEqual({
      supply: '200000',
      reconciliation: '150000',
      customer: '150000',
      document: '50000',
      assistant: '50000',
      briefing: '30000',
      indexing: '500000',
    });
  });

  it('previews and admits explicit live execution', async () => {
    const store = new MemoryAdmissionStore();
    const admission = service(store);
    const preview = await admission.preview(previewBody(), actor);
    expect(preview.readiness.ready).toBe(true);
    expect(preview.config.configRevision).toBe('models-live-r1');
    const admitted = await admission.admit(
      { previewId: preview.previewId, maxMicrousd: '100000', consent: true },
      { actor, idempotencyKey: 'f83-unit-live' },
    );
    expect(admitted.mode).toBe('live');
    expect(admitted.admissionId).toBe(preview.previewId);
    expect(admitted.idempotent).toBe(false);
  });

  it('rejects a maximum above the operation hard cap before persisting', async () => {
    const store = new MemoryAdmissionStore();
    const admission = service(store);
    await expect(
      admission.preview(previewBody({ maxMicrousd: '200001' }), actor),
    ).rejects.toMatchObject({ code: 'ABOVE_HARD_CAP' });
    expect([...store.rows.values()]).toHaveLength(0);
  });

  it('requires explicit consent for a live admission', async () => {
    const store = new MemoryAdmissionStore();
    const admission = service(store);
    const preview = await admission.preview(previewBody(), actor);
    expect(preview.requiresConsent).toBe(true);
    await expect(
      admission.admit(
        { previewId: preview.previewId, maxMicrousd: '100000', consent: false },
        { actor, idempotencyKey: 'f83-unit-consent' },
      ),
    ).rejects.toMatchObject({ code: 'CONSENT_REQUIRED' });
  });

  it('honors a lower maximum and replays idempotently', async () => {
    const store = new MemoryAdmissionStore();
    const admission = service(store);
    const preview = await admission.preview(previewBody(), actor);
    const first = await admission.admit(
      { previewId: preview.previewId, maxMicrousd: '50000', consent: true },
      { actor, idempotencyKey: 'f83-unit-lower' },
    );
    expect(first.maxMicrousd).toBe('50000');
    expect(first.mode).toBe('live');
    const repeated = await admission.admit(
      { previewId: preview.previewId, maxMicrousd: '50000', consent: true },
      { actor, idempotencyKey: 'f83-unit-lower' },
    );
    expect(repeated.idempotent).toBe(true);
    await expect(
      admission.admit(
        { previewId: preview.previewId, maxMicrousd: '50000', consent: true },
        { actor, idempotencyKey: 'f83-unit-other' },
      ),
    ).rejects.toMatchObject({ code: 'ALREADY_ADMITTED' });
  });

  it('persists explicit replay with zero maximum and no consent requirement', async () => {
    const store = new MemoryAdmissionStore();
    const admission = service(store);
    const preview = await admission.preview(
      previewBody({ mode: 'replay', maxMicrousd: '100000' }),
      actor,
    );
    expect(preview.maxMicrousd).toBe('0');
    expect(preview.requiresConsent).toBe(false);
    const admitted = await admission.admit(
      { previewId: preview.previewId, maxMicrousd: '0', consent: false },
      { actor, idempotencyKey: 'f83-unit-replay' },
    );
    expect(admitted.mode).toBe('replay');
    expect(admitted.expiresAt).toBeDefined();
  });

  it('blocks a live admission when the required operation is not ready', async () => {
    const store = new MemoryAdmissionStore();
    const admission = service(store, false);
    const preview = await admission.preview(previewBody(), actor);
    expect(preview.readiness.ready).toBe(false);
    expect(preview.readiness.blockers[0]?.code).toBe('ROUTE_CHECK_FAILED');
    await expect(
      admission.admit(
        { previewId: preview.previewId, maxMicrousd: '100000', consent: true },
        { actor, idempotencyKey: 'f83-unit-blocked' },
      ),
    ).rejects.toMatchObject({ code: 'OPERATION_NOT_READY' });
  });

  it('invalidates a preview when the active configuration changed', async () => {
    const store = new MemoryAdmissionStore();
    const admission = service(store);
    const preview = await admission.preview(previewBody(), actor);
    const changed = {
      ...liveConfig,
      revisionId: '00000000-0000-4000-8000-000000000202',
      configRevision: 'models-live-r2',
      configHash: 'f'.repeat(64),
    };
    store.rows.set(preview.previewId, {
      ...store.rows.get(preview.previewId)!,
      config: changed,
    });
    await expect(
      admission.admit(
        { previewId: preview.previewId, maxMicrousd: '100000', consent: true },
        { actor, idempotencyKey: 'f83-unit-changed' },
      ),
    ).rejects.toMatchObject({ code: 'CONFIG_CHANGED' });
  });

  it('rejects a preview prepared against another configuration identity', async () => {
    const store = new MemoryAdmissionStore();
    const admission = service(store);
    await expect(
      admission.preview(
        previewBody({
          expectedConfigRevisionId: '00000000-0000-4000-8000-000000000999',
        }),
        actor,
      ),
    ).rejects.toMatchObject({ code: 'CONFIG_CHANGED' });
  });

  it('hashes input, mode and configuration into the preview identity', () => {
    const base = {
      sandboxId: '00000000-0000-4000-8000-000000000001',
      operationKind: 'supply' as const,
      mode: 'live' as const,
      maxMicrousd: '100000',
      inputHash: 'e'.repeat(64),
      config: liveConfig,
    };
    expect(executionPreviewHash(base)).toBe(executionPreviewHash(base));
    expect(
      executionPreviewHash({ ...base, inputHash: 'f'.repeat(64) }),
    ).not.toBe(executionPreviewHash(base));
    expect(
      executionPreviewHash({ ...base, maxMicrousd: '90000' }),
    ).not.toBe(executionPreviewHash(base));
  });

  it('marks un-admitted legacy work as explicit replay', () => {
    const context = legacyReplayExecutionContext({
      sandboxId: '00000000-0000-4000-8000-000000000001',
      operationKind: 'supply',
      inputHash: 'a'.repeat(64),
      now: '2026-12-08T00:00:00.000Z',
    });
    expect(context.mode).toBe('replay');
    expect(context.provenance).toBe('legacy-unadmitted-replay');
    expect(context.maxMicrousd).toBe('0');
    expect(context.configHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('keeps the admission expiry longer than the preview expiry', () => {
    expect(EXECUTION_ADMISSION_TTL_MS).toBeGreaterThan(30 * 60_000);
  });

  it('scopes physical attempt counters by durable owner instead of one null bucket', () => {
    const caps = new RunModelCaps({
      maxPhysicalAttempts: 2,
      maxToolRounds: 2,
      maxToolCalls: 2,
    });
    caps.consumePhysicalAttempt('account-a');
    caps.consumePhysicalAttempt('account-a');
    expect(() => caps.consumePhysicalAttempt('account-a')).toThrow();
    // A second standalone operation has its own allowance.
    expect(() => caps.consumePhysicalAttempt('account-b')).not.toThrow();
    expect(caps.snapshotFor('account-b').physicalAttemptsUsed).toBe(1);
  });
});
