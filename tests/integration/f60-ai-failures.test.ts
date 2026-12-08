import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Client, Pool as PgPoolType } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  GatewayRequest,
  GatewayResult,
  SupplyCalculationResult,
} from '@nexus/contracts';
import {
  createSupplyWorkflowDefinition,
  type SupplyRecommendationArtifact,
  type SupplyWorkflowStore,
} from '@nexus/application/scenarios/supply/steps';
import type { WorkflowStepContext } from '@nexus/application/workflows/definitions';
import {
  IndependentReviewService,
  type IndependentReviewInput,
  type IndependentReviewPort,
  type IndependentReviewResult,
} from '@nexus/application/verification/independent-review';
import { evaluateReviewPolicy } from '@nexus/application/verification/review-policy';
import { createNexusDb } from '@nexus/db/connection';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createModelCallLedger } from '@nexus/db/repositories/model-calls';
import {
  RunModelCaps,
  type BudgetAccount,
  type GatewayLimits,
} from '@nexus/ai/budgets';
import { ModelLimitError } from '@nexus/ai/errors';
import {
  SharedModelGateway,
  GatewayProviderError,
  type GatewayProvider,
} from '@nexus/ai/gateway';
import {
  loadGatewayLimits,
  loadModelConfig,
  parseModelConfig,
  type ModelConfig,
} from '@nexus/ai/router';
import { loadReplayManifest, type ReplayRecord } from '@nexus/ai/replay';

const { Client: PgClient, Pool: PgPool } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const CASE_ID = '00000000-0000-4000-8000-000000000010';
const RUN_ID = '00000000-0000-4000-8000-000000000020';
const RECOMMENDATION_EVIDENCE_ID = '00000000-0000-4000-8000-000000000040';
const CALCULATION_EVIDENCE_ID = '00000000-0000-4000-8000-000000000050';

interface EvidenceRecord {
  readonly scenario: string;
  readonly repetition: number;
  readonly callIds?: string[];
  readonly attempts?: number;
  readonly attemptCounts?: number[];
  readonly callRowCounts?: number[];
  readonly reservedMicrousd?: string;
  readonly usedMicrousd?: string;
  readonly elapsedMs: number;
}

const evidence: EvidenceRecord[] = [];

function recordEvidence(record: EvidenceRecord): void {
  evidence.push(record);
  console.log(`F60_EVIDENCE ${JSON.stringify(record)}`);
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:integration F60`);
  }
  return value;
}

function asRows<T>(result: { rows: unknown[] }): T[] {
  return result.rows as T[];
}

let superuser: Client;
let migrator: Client;
let workerPool: PgPoolType;
let workerPoolTwo: PgPoolType;
let workerPoolThree: PgPoolType;
let workerDb: ReturnType<typeof createNexusDb>;
let ledger: ReturnType<typeof createModelCallLedger>;
let ledgerTwo: ReturnType<typeof createModelCallLedger>;
let ledgerThree: ReturnType<typeof createModelCallLedger>;
let limits: GatewayLimits;
let baseConfig: ModelConfig;
let replay: ReturnType<typeof loadReplayManifest>;
let fetchSpy: ReturnType<typeof vi.spyOn>;

function recordOf(id: string): ReplayRecord {
  const record = replay.records.find((entry) => entry.recordId === id);
  if (!record) {
    throw new Error(`Missing replay record ${id}`);
  }
  return record;
}

function requestFor(
  record: ReplayRecord,
  account: BudgetAccount,
  workflowRunId: string | null = null,
): GatewayRequest {
  return { ...record.request, budgetAccountId: account.id, workflowRunId };
}

function liveConfig(): ModelConfig {
  return parseModelConfig({
    ...baseConfig,
    mode: 'live',
    roles: {
      ...baseConfig.roles,
      classify: {
        ...baseConfig.roles['classify']!,
        pricing: { inputMicrousdPerToken: '10', outputMicrousdPerToken: '20' },
      },
    },
  });
}

function fallbackLiveConfig(): ModelConfig {
  return parseModelConfig({
    ...liveConfig(),
    fallback: {
      provider: 'fake-fallback',
      model: 'fake-fallback-v1',
      capabilities: ['structured_json', 'vision', 'embedding'],
      pricing: { inputMicrousdPerToken: '10', outputMicrousdPerToken: '20' },
    },
  });
}

async function createAccount(
  ownerKind: 'case' | 'run' | 'document' | 'evaluation' | 'assistant' | 'briefing' | 'indexing' = 'run',
  capMicrousd = '200000',
  parentAccountId: string | null = null,
  targetLedger: ReturnType<typeof createModelCallLedger> = ledger,
): Promise<BudgetAccount> {
  return targetLedger.createAccount({
    sandboxId: SANDBOX_ID,
    ownerKind,
    ownerId: randomUUID(),
    parentAccountId,
    capMicrousd,
    maxDepth: limits.maxAccountDepth,
  });
}

function gateway(options: {
  readonly config?: ModelConfig;
  readonly caps?: RunModelCaps;
  readonly provider?: GatewayProvider | null;
  readonly targetLedger?: ReturnType<typeof createModelCallLedger>;
} = {}): SharedModelGateway {
  const config = options.config ?? baseConfig;
  // The production composition roots always hand the gateway a replay
  // adapter, so the live-mode tests must include it to prove that `mode`,
  // not adapter availability, selects the replay path.
  return new SharedModelGateway({
    config,
    limits,
    ledger: options.targetLedger ?? ledger,
    replay: replay.adapter,
    provider: options.provider ?? null,
    caps: options.caps ?? null,
  });
}

async function call(
  instance: SharedModelGateway,
  record: ReplayRecord,
  account: BudgetAccount,
): Promise<GatewayResult> {
  return instance.invoke(requestFor(record, account));
}

async function callsFor(): Promise<
  Array<{
    id: string;
    physical_attempt: number;
    state: string;
    mode: string;
    reserved_microusd: string;
    settled_microusd: string | null;
    failure_code: string | null;
    replay_key: string | null;
    diagnostics: unknown;
  }>
> {
  return asRows(
    await superuser.query(
      `SELECT id, physical_attempt, state, mode, reserved_microusd::text,
              settled_microusd::text, failure_code, replay_key, diagnostics
         FROM nexus.model_calls
        WHERE sandbox_id = $1
        ORDER BY created_at, physical_attempt`,
      [SANDBOX_ID],
    ),
  );
}

async function accountRow(id: string): Promise<{
  used_microusd: string;
  reserved_microusd: string;
  state: string;
}> {
  return asRows<{ used_microusd: string; reserved_microusd: string; state: string }>(
    await superuser.query(
      `SELECT used_microusd::text, reserved_microusd::text, state
         FROM nexus.budget_accounts WHERE id = $1`,
      [id],
    ),
  )[0]!;
}

class ThrowingProvider implements GatewayProvider {
  calls = 0;
  constructor(
    private readonly error: () => GatewayProviderError,
  ) {}
  async invoke(): Promise<never> {
    this.calls += 1;
    throw this.error();
  }
}

function reserveInput(account: BudgetAccount, reservedMicrousd: string) {
  return {
    sandboxId: SANDBOX_ID,
    accountId: account.id,
    workflowRunId: null,
    role: 'classify',
    outputSchemaId: 'document.classification.v1',
    schemaVersion: 1,
    promptVersion: 'a'.repeat(64),
    configRevision: 'models-default-2026-11-26',
    provider: 'fake',
    model: 'fake-v1',
    mode: 'live' as const,
    replayKey: 'b'.repeat(64),
    requestHash: 'c'.repeat(64),
    reservedMicrousd,
    maxDepth: limits.maxAccountDepth,
  };
}

// --- independent review fixtures (typed ports, no provider I/O) -------------

class FakeReviewGateway {
  requests: GatewayRequest[] = [];
  constructor(private readonly result: GatewayResult) {}
  async invoke(request: GatewayRequest): Promise<GatewayResult> {
    this.requests.push(request);
    return this.result;
  }
}

function gatewayReviewSuccess(output: unknown): GatewayResult {
  return {
    ok: true,
    output: output as never,
    provider: 'fake-reviewer',
    model: 'fake-reviewer-v1',
    attemptIds: [randomUUID()],
    usage: null,
    cost: { amountMicrousd: '0', basis: 'replay' },
    promptVersion: 'v1',
    configRevision: 'models-default-2026-11-26',
    diagnostics: [],
  };
}

function gatewayReviewFailure(code: 'BUDGET' | 'TIMEOUT' | 'SCHEMA_INVALID'): GatewayResult {
  return {
    ok: false,
    code,
    message: code,
    provider: null,
    model: null,
    attemptIds: [],
    retryable: code === 'TIMEOUT',
    cost: null,
    promptVersion: null,
    configRevision: null,
    diagnostics: [],
  };
}

function calculation(): SupplyCalculationResult {
  return {
    ruleVersion: 'supply-rules-v1',
    asOf: '2026-11-02T09:00:00.000Z',
    policyRevision: 'northstar-v1',
    policyContentHash: 'a'.repeat(64),
    inputHash: 'b'.repeat(64),
    resultHash: 'c'.repeat(64),
    entityVersions: {
      purchaseOrder: 1,
      inventory: [],
      demandOrders: [],
      agreements: [],
    },
    availableForAllocation: [],
    coverageByDeadline: [],
    allocations: [],
    shortages: [],
    optionSets: [],
    waitingOption: {
      feasible: false,
      revisedArrivalAt: null,
      affectedOrderIds: [],
      reasons: [],
    },
    impact: {
      priorAdditionalCommittedMinor: '0',
      additionalCommitmentMinor: '100000',
      financeThresholdMinor: '50000',
      financeApprovalRequired: true,
    },
    noProcurementRequired: false,
    infeasible: false,
    missingFields: [],
  } as unknown as SupplyCalculationResult;
}

function recommendation(
  overrides: Partial<SupplyRecommendationArtifact> = {},
): SupplyRecommendationArtifact {
  return {
    artifact: 'supply_recommendation',
    calculationEvidenceId: CALCULATION_EVIDENCE_ID,
    recommendedOptionId: 'option-1',
    optionIds: ['option-1'],
    claims: [],
    draft: {
      recipientKind: 'customer',
      subject: 'Delivery update',
      body: 'We are updating your delivery schedule.',
    },
    findingsText: 'The plan covers the shortage.',
    findings: [{ kind: 'interpretation', text: 'The plan covers the shortage.' }],
    findingKinds: ['interpretation'],
    uncertainties: [],
    missingFields: [],
    mode: 'live',
    ...overrides,
  };
}

function reviewInput(overrides: Partial<IndependentReviewInput> = {}): IndependentReviewInput {
  return {
    sandboxId: SANDBOX_ID,
    caseId: CASE_ID,
    runId: RUN_ID,
    budgetAccountId: '00000000-0000-4000-8000-000000000030',
    workflowRunId: null,
    recommendationEvidenceId: RECOMMENDATION_EVIDENCE_ID,
    calculationEvidenceId: CALCULATION_EVIDENCE_ID,
    recommendation: {
      recommendedOptionId: 'option-1',
      optionIds: ['option-1'],
      claims: [],
      draft: {
        recipientKind: 'customer',
        subject: 'Delivery update',
        body: 'We are updating your delivery schedule.',
      },
      findings: [{ kind: 'interpretation', text: 'The plan covers the shortage.' }],
      uncertainties: [],
      missingFields: [],
    },
    calculation: calculation(),
    policyTexts: ['Purchases above EUR 500 require finance approval.'],
    documentFields: { supplier_name: 'Baltic Components OU' },
    allowedEvidenceIds: [RECOMMENDATION_EVIDENCE_ID, CALCULATION_EVIDENCE_ID],
    ...overrides,
  };
}

class FakeReviewer implements IndependentReviewPort {
  calls = 0;
  constructor(private readonly result: IndependentReviewResult) {}
  async review(): Promise<IndependentReviewResult> {
    this.calls += 1;
    return this.result;
  }
}

class FakeStore {
  readonly artifacts = new Map<
    string,
    { kind: string; capturedFacts: Record<string, unknown> }
  >();
  readonly latestByArtifact = new Map<
    string,
    { id: string; capturedFacts: Record<string, unknown>; createdAt: string }
  >();

  seed(id: string, kind: string, capturedFacts: Record<string, unknown>): void {
    this.artifacts.set(id, { kind, capturedFacts });
  }

  async loadArtifact(_sandboxId: string, evidenceId: string) {
    const entry = this.artifacts.get(evidenceId);
    return entry ? { kind: entry.kind as never, capturedFacts: entry.capturedFacts } : null;
  }

  async saveArtifact(input: {
    runId: string;
    kind: string;
    capturedFacts: Record<string, unknown>;
  }) {
    const id = randomUUID();
    const capturedFacts: Record<string, unknown> = {
      ...input.capturedFacts,
      runId: input.runId,
    };
    this.artifacts.set(id, { kind: input.kind, capturedFacts });
    this.latestByArtifact.set(String(capturedFacts['artifact']), {
      id,
      capturedFacts,
      createdAt: '2026-11-29T00:00:00.000Z',
    });
    return id;
  }

  async loadLatestCaseArtifact(
    _sandboxId: string,
    _caseId: string,
    artifact: string,
  ) {
    return this.latestByArtifact.get(artifact) ?? null;
  }

  async ensureBudgetAccount() {
    return '00000000-0000-4000-8000-000000000030';
  }

  async loadLatestHumanInput() {
    return null;
  }
}

function stepContext(
  dependencies: Record<string, Record<string, string | number | boolean | null>>,
): WorkflowStepContext {
  return {
    runId: RUN_ID,
    sandboxId: SANDBOX_ID,
    caseId: CASE_ID,
    stepKey: 'independent_review',
    attempt: 1,
    inputHash: 'd'.repeat(64),
    resumeCause: null,
    ingress: {},
    dependencies,
  };
}

function reviewDependencies() {
  return {
    calculate: { calculationEvidenceId: CALCULATION_EVIDENCE_ID },
    compose_recommendation: {
      recommendationEvidenceId: RECOMMENDATION_EVIDENCE_ID,
    },
    verify: { verified: true },
    retrieve_policy: { policyEvidenceIds: '' },
    validate_source: {
      supplierName: 'Baltic Components OU',
      purchaseOrderReference: 'PO-2026-1001',
      revisedArrivalAt: '2026-11-06T17:00:00.000Z',
      revisedQuantity: '20',
      sourceEvidenceIds: '',
    },
  };
}

function reviewStep(reviewer: IndependentReviewPort, store: FakeStore) {
  const definition = createSupplyWorkflowDefinition({
    store: store as unknown as SupplyWorkflowStore,
    enterprise: {} as never,
    retriever: {} as never,
    gateway: {} as never,
    reviewer,
    policySource: {} as never,
    proposals: {} as never,
    executor: {} as never,
    extraction: null,
  });
  return definition.steps.find((step) => step.key === 'independent_review')!;
}

function seededStore(): FakeStore {
  const store = new FakeStore();
  store.seed(CALCULATION_EVIDENCE_ID, 'calculation', {
    result: calculation(),
    inputHash: 'b',
    resultHash: 'c',
  });
  store.seed(RECOMMENDATION_EVIDENCE_ID, 'ai_recommendation', {
    ...recommendation({ mode: 'live' }),
  });
  return store;
}

const reviewSupported: IndependentReviewResult = {
  status: 'supported',
  verdict: 'supported',
  findings: [],
  evidenceIds: [],
  blockedReason: null,
  reviewer: null,
};

const reviewDisputed: IndependentReviewResult = {
  status: 'disputed',
  verdict: 'disputed',
  findings: [
    {
      code: 'DELIVERY_INTERPRETATION',
      evidenceIds: [CALCULATION_EVIDENCE_ID],
      message: 'The arrival interpretation conflicts with the deadline.',
    },
  ],
  evidenceIds: [CALCULATION_EVIDENCE_ID],
  blockedReason: 'REVIEW_DISPUTED',
  reviewer: null,
};

const reviewInsufficient: IndependentReviewResult = {
  status: 'insufficient',
  verdict: 'insufficient',
  findings: [
    {
      code: 'MISSING_EVIDENCE',
      evidenceIds: [],
      message: 'No source supports the promised arrival.',
    },
  ],
  evidenceIds: [],
  blockedReason: 'MISSING_EVIDENCE',
  reviewer: null,
};

const reviewUnavailable: IndependentReviewResult = {
  status: 'unavailable',
  verdict: null,
  findings: [],
  evidenceIds: [],
  blockedReason: 'REVIEWER_BUDGET',
  reviewer: null,
};

beforeAll(async () => {
  const config = {
    host: requiredEnv('NEXUS_TEST_PG_HOST'),
    port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
    database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
  };
  superuser = new PgClient({
    ...config,
    user: requiredEnv('NEXUS_TEST_SUPERUSER_USER'),
    password: requiredEnv('NEXUS_TEST_SUPERUSER_PASSWORD'),
  });
  migrator = new PgClient({
    ...config,
    user: requiredEnv('NEXUS_TEST_NEXUS_MIGRATOR_USER'),
    password: requiredEnv('NEXUS_TEST_NEXUS_MIGRATOR_PASSWORD'),
  });
  await superuser.connect();
  await migrator.connect();
  await applyMigrations(migrator, {
    schema: 'nexus',
    migrations: loadMigrations(path.join(root, 'packages/db/migrations')),
  });
  const workerConfig = {
    ...config,
    user: requiredEnv('NEXUS_TEST_NEXUS_WORKER_USER'),
    password: requiredEnv('NEXUS_TEST_NEXUS_WORKER_PASSWORD'),
  };
  workerPool = new PgPool(workerConfig);
  workerPoolTwo = new PgPool(workerConfig);
  workerPoolThree = new PgPool(workerConfig);
  workerDb = createNexusDb(workerPool);
  ledger = createModelCallLedger(workerDb);
  ledgerTwo = createModelCallLedger(createNexusDb(workerPoolTwo));
  ledgerThree = createModelCallLedger(createNexusDb(workerPoolThree));
  limits = loadGatewayLimits(path.join(root, 'config/limits.json'));
  baseConfig = loadModelConfig(path.join(root, 'config/models.default.json'));
  replay = loadReplayManifest(path.join(root, 'fixtures/replay/v1/manifest.json'));
  fetchSpy = vi.spyOn(globalThis, 'fetch');
}, 120_000);

afterAll(async () => {
  const evidenceFile = path.join(process.cwd(), 'agent-memory', '.f60-evidence.json');
  mkdirSync(path.dirname(evidenceFile), { recursive: true });
  writeFileSync(
    evidenceFile,
    JSON.stringify({ capturedAt: new Date().toISOString(), evidence }, null, 2),
  );
  console.log(`F60_EVIDENCE_FILE ${evidenceFile}`);
  fetchSpy.mockRestore();
  await workerPoolThree?.end();
  await workerPoolTwo?.end();
  await workerPool?.end();
  await migrator?.end();
  await superuser?.end();
});

beforeEach(async () => {
  await superuser.query(
    'TRUNCATE TABLE nexus.model_calls, nexus.budget_accounts, nexus.trace_events CASCADE',
  );
  fetchSpy.mockClear();
});

describe('F60 provider, budget and verification failure gate', () => {
  it('classifies provider errors with at most two physical attempts, three repetitions', async () => {
    const codes = [
      ['RATE_LIMIT', 'rate limited'],
      ['UNAVAILABLE', 'provider unavailable'],
      ['UNAUTHORIZED', 'bad credential'],
      ['CONTEXT_LENGTH', 'context exceeded'],
      ['MODERATION', 'moderation refused'],
      ['SCHEMA_INVALID', 'invalid structured output'],
    ] as const;
    for (let repetition = 0; repetition < 3; repetition += 1) {
      const startedAt = Date.now();
      const attemptCounts: number[] = [];
      const callRowCounts: number[] = [];
      for (const [code, message] of codes) {
        const account = await createAccount('run', '200000');
        const provider = new ThrowingProvider(
          () => new GatewayProviderError(code, message),
        );
        const result = await call(
          gateway({ config: fallbackLiveConfig(), provider }),
          recordOf('classify-success'),
          account,
        );
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.code).toBe(code);
        }
        expect(provider.calls).toBeLessThanOrEqual(2);
        attemptCounts.push(provider.calls);
        callRowCounts.push(
          asRows<{ count: number }>(
            await superuser.query(
              'SELECT count(*)::int AS count FROM nexus.model_calls WHERE budget_account_id = $1',
              [account.id],
            ),
          )[0]!.count,
        );
      }
      expect(attemptCounts).toEqual(callRowCounts);
      const calls = await callsFor();
      expect(calls.every((callRow) => callRow.mode === 'live')).toBe(true);
      const attempts = await superuser.query(
        `SELECT gateway_invocation_id, count(*)::int AS count
           FROM nexus.model_calls
          GROUP BY gateway_invocation_id`,
      );
      for (const row of asRows<{ count: number }>(attempts)) {
        expect(row.count).toBeLessThanOrEqual(2);
      }
      recordEvidence({
        scenario: 'provider-error-matrix',
        repetition,
        attemptCounts,
        callRowCounts,
        elapsedMs: Date.now() - startedAt,
      });
    }
  }, 120_000);

  it('keeps the reservation uncertain when a stream dies before terminal usage', async () => {
    const startedAt = Date.now();
    const account = await createAccount('run', '100000');
    const provider = new ThrowingProvider(
      () => new GatewayProviderError('TIMEOUT', 'stream cut before terminal usage'),
    );
    const result = await call(gateway({ config: liveConfig(), provider }), recordOf('classify-success'), account);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('TIMEOUT');
      expect(result.retryable).toBe(true);
    }
    const calls = await callsFor();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.state).toBe('uncertain');
    const before = await accountRow(account.id);
    expect(Number(before.reserved_microusd)).toBeGreaterThan(0);
    expect(before.used_microusd).toBe('0');

    // A fresh ledger pool must see the retained reservation and refuse spend.
    const recovered = await accountRow(account.id);
    expect(recovered.reserved_microusd).toBe(before.reserved_microusd);
    await expect(
      ledgerTwo.reserveCall({
        ...reserveInput(account, '100000'),
        gatewayInvocationId: randomUUID(),
        physicalAttempt: 1,
      }),
    ).rejects.toMatchObject({ reason: 'CAP_EXCEEDED' });
    expect((await accountRow(account.id)).reserved_microusd).toBe(
      before.reserved_microusd,
    );
    const uncertainCalls = await callsFor();
    expect(uncertainCalls.every((row) => row.mode === 'live')).toBe(true);
    expect(uncertainCalls.some((row) => row.state === 'uncertain')).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
    recordEvidence({
      scenario: 'stream-cut-uncertain',
      repetition: 0,
      callIds: calls.map((row) => row.id),
      reservedMicrousd: recovered.reserved_microusd,
      usedMicrousd: recovered.used_microusd,
      elapsedMs: Date.now() - startedAt,
    });
  }, 120_000);

  it('reuses the persisted pre-settlement reservation from a fresh ledger after a worker death', async () => {
    const startedAt = Date.now();
    const account = await createAccount('run', '100000');
    const gatewayInvocationId = randomUUID();
    const first = await ledger.reserveCall({
      ...reserveInput(account, '4567'),
      gatewayInvocationId,
      physicalAttempt: 1,
    });
    // The worker dies after the provider request, before settlement. A restarted
    // worker retrying the same invocation identity must reuse the reservation,
    // not create a second charge.
    const retried = await ledgerTwo.reserveCall({
      ...reserveInput(account, '4567'),
      gatewayInvocationId,
      physicalAttempt: 1,
    });
    expect(retried.callId).toBe(first.callId);
    const calls = await callsFor();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.state).toBe('reserved');
    const after = await accountRow(account.id);
    expect(after.reserved_microusd).toBe('4567');
    expect(Number(after.used_microusd)).toBe(0);
    recordEvidence({
      scenario: 'pre-settlement-reservation-reuse',
      repetition: 0,
      callIds: [first.callId],
      reservedMicrousd: after.reserved_microusd,
      usedMicrousd: after.used_microusd,
      elapsedMs: Date.now() - startedAt,
    });
  }, 120_000);

  it('retains provider-reported failure cost and ignores a duplicate settlement', async () => {
    const startedAt = Date.now();
    const account = await createAccount('run', '100000');
    const provider = new ThrowingProvider(
      () =>
        new GatewayProviderError('UNAUTHORIZED', 'credential rejected', false, {
          usage: { inputTokens: 40, outputTokens: 10 },
          actualCostMicrousd: '700',
        }),
    );
    const result = await call(gateway({ config: liveConfig(), provider }), recordOf('classify-success'), account);
    expect(result.ok).toBe(false);
    const calls = await callsFor();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.state).toBe('failed');
    expect(calls[0]?.settled_microusd).toBe('700');
    const settled = await accountRow(account.id);
    expect(settled.used_microusd).toBe('700');
    expect(settled.reserved_microusd).toBe('0');

    const callId = calls[0]!.id;
    await ledger.settleCall({
      sandboxId: SANDBOX_ID,
      callId,
      outcome: 'succeeded',
      actualMicrousd: '999999',
      usage: { inputTokens: 1, outputTokens: 1 },
      failureCode: null,
      diagnostics: ['duplicate_settlement_attempt'],
      latencyMs: 1,
      traceEvent: 'model.call.succeeded',
      traceLevel: 'info',
      traceData: { duplicate: true },
    });
    const after = await accountRow(account.id);
    expect(after.used_microusd).toBe('700');
    expect(after.reserved_microusd).toBe('0');
    expect((await callsFor())[0]?.settled_microusd).toBe('700');
    recordEvidence({
      scenario: 'reported-failure-cost-and-idempotent-settle',
      repetition: 0,
      callIds: [callId],
      usedMicrousd: after.used_microusd,
      elapsedMs: Date.now() - startedAt,
    });
  }, 120_000);

  it('admits parent, document and evaluation budget reservations atomically, three repetitions', async () => {
    for (let repetition = 0; repetition < 3; repetition += 1) {
      const startedAt = Date.now();
      const parent = await createAccount('case', '1000');
      const document = await createAccount('document', '600', parent.id);
      const evaluation = await createAccount('evaluation', '600', parent.id);
      const results = await Promise.allSettled([
        ledger.reserveCall({
          ...reserveInput(document, '400'),
          gatewayInvocationId: randomUUID(),
          physicalAttempt: 1,
        }),
        ledgerTwo.reserveCall({
          ...reserveInput(evaluation, '400'),
          gatewayInvocationId: randomUUID(),
          physicalAttempt: 1,
        }),
        ledgerThree.reserveCall({
          ...reserveInput(document, '400'),
          gatewayInvocationId: randomUUID(),
          physicalAttempt: 1,
        }),
      ]);
      const fulfilled = results.filter((entry) => entry.status === 'fulfilled');
      const rejected = results.filter((entry) => entry.status === 'rejected');
      expect(fulfilled).toHaveLength(2);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
        reason: 'CAP_EXCEEDED',
      });
      const parentAfter = await accountRow(parent.id);
      expect(parentAfter.reserved_microusd).toBe('800');
      expect(Number(parentAfter.used_microusd)).toBe(0);
      expect(
        asRows<{ count: number }>(
          await superuser.query(
            `SELECT count(*)::int AS count FROM nexus.model_calls
              WHERE budget_account_id = ANY($1::uuid[])`,
            [[document.id, evaluation.id]],
          ),
        )[0]?.count,
      ).toBe(2);
      recordEvidence({
        scenario: 'budget-tree-concurrency',
        repetition,
        reservedMicrousd: parentAfter.reserved_microusd,
        usedMicrousd: parentAfter.used_microusd,
        elapsedMs: Date.now() - startedAt,
      });
    }
  }, 120_000);

  it('caps an invocation at two attempts and never switches a live call to replay', async () => {
    const startedAt = Date.now();
    const account = await createAccount('run', '100000');
    const provider = new ThrowingProvider(
      () => new GatewayProviderError('RATE_LIMIT', 'rate limited'),
    );
    const result = await call(
      gateway({ config: fallbackLiveConfig(), provider }),
      recordOf('classify-success'),
      account,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('RATE_LIMIT');
      expect(result.attemptIds.length).toBeLessThanOrEqual(2);
    }
    expect(provider.calls).toBeLessThanOrEqual(2);
    const calls = await callsFor();
    expect(calls.length).toBeLessThanOrEqual(2);
    expect(calls.every((row) => row.mode === 'live')).toBe(true);

    const caps = new RunModelCaps({ maxPhysicalAttempts: 2, maxToolRounds: 2, maxToolCalls: 12 });
    expect(() => {
      caps.consumePhysicalAttempt();
      caps.consumePhysicalAttempt();
      caps.consumePhysicalAttempt();
    }).toThrow(ModelLimitError);

    const exhaustedAccount = await createAccount('run', '100000');
    const exhaustedProvider = new ThrowingProvider(
      () => new GatewayProviderError('RATE_LIMIT', 'rate limited'),
    );
    const exhaustedCaps = new RunModelCaps({
      maxPhysicalAttempts: 2,
      maxToolRounds: 2,
      maxToolCalls: 12,
    });
    // F83 scopes physical attempts by durable owner: a standalone gateway
    // call consumes the bucket of its budget account, not one shared null
    // bucket. Exhaust that owner's bucket before invoking.
    exhaustedCaps.consumePhysicalAttempt(exhaustedAccount.id);
    exhaustedCaps.consumePhysicalAttempt(exhaustedAccount.id);
    const limited = await call(
      gateway({
        config: fallbackLiveConfig(),
        provider: exhaustedProvider,
        caps: exhaustedCaps,
      }),
      recordOf('classify-success'),
      exhaustedAccount,
    );
    expect(limited.ok).toBe(false);
    if (!limited.ok) {
      expect(limited.code).toBe('TOOL_LIMIT');
    }
    expect(exhaustedProvider.calls).toBe(0);

    const noProvider = await call(
      gateway({ config: liveConfig(), provider: null }),
      recordOf('classify-success'),
      await createAccount('run', '100000'),
    );
    expect(noProvider.ok).toBe(false);
    if (!noProvider.ok) {
      expect(noProvider.code).toBe('UNAVAILABLE');
      expect(noProvider.retryable).toBe(false);
      expect(noProvider.diagnostics).not.toContain('replay_fixture');
    }
    const allCalls = await callsFor();
    expect(allCalls.every((row) => row.mode === 'live')).toBe(true);
    expect(
      allCalls.every((row) => !JSON.stringify(row.diagnostics).includes('replay_fixture')),
    ).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
    recordEvidence({
      scenario: 'attempt-cap-and-no-live-replay-switch',
      repetition: 0,
      attempts: calls.length,
      elapsedMs: Date.now() - startedAt,
    });
  }, 120_000);

  it('requires review for consequential/contradictory work and blocks on review failure', async () => {
    const startedAt = Date.now();
    const required = evaluateReviewPolicy({
      kind: 'analysis',
      mode: 'live',
      consequential: true,
    });
    expect(required.required).toBe(true);
    expect(required.reasons).toContain('live_consequential');
    const contradictory = evaluateReviewPolicy({
      kind: 'analysis',
      mode: 'live',
      consequential: false,
      contradictoryEvidence: true,
    });
    expect(contradictory.required).toBe(true);
    expect(
      evaluateReviewPolicy({ kind: 'classification', mode: 'live', consequential: true })
        .required,
    ).toBe(false);

    for (const code of ['BUDGET', 'TIMEOUT', 'SCHEMA_INVALID'] as const) {
      const fake = new FakeReviewGateway(gatewayReviewFailure(code));
      const service = new IndependentReviewService(fake);
      const outcome = await service.review(reviewInput());
      expect(outcome.status).toBe('unavailable');
      expect(outcome.blockedReason).toBe(`REVIEWER_${code}`);
      expect(fake.requests).toHaveLength(1);
      expect(fake.requests[0]?.allowedToolNames).toEqual([]);
    }

    const forged = new FakeReviewGateway(
      gatewayReviewSuccess({
        verdict: 'supported',
        findings: [
          {
            code: 'CONTRADICTION',
            evidenceIds: ['99999999-9999-4999-8999-999999999999'],
            message: 'cites evidence outside the allowed set',
          },
        ],
        missingFields: [],
      }),
    );
    const forgedOutcome = await new IndependentReviewService(forged).review(reviewInput());
    expect(forgedOutcome.status).toBe('insufficient');
    expect(forgedOutcome.blockedReason).toBe('FORGED_EVIDENCE');
    expect(forged.requests).toHaveLength(1);

    for (const [reviewerResult, expected] of [
      [reviewDisputed, 'disputed'],
      [reviewInsufficient, 'insufficient'],
      [reviewUnavailable, 'unavailable'],
    ] as const) {
      const reviewer = new FakeReviewer(reviewerResult);
      const stepResult = await reviewStep(reviewer, seededStore()).execute(
        stepContext(reviewDependencies()),
      );
      expect(stepResult.status).toBe('waiting');
      expect(stepResult.output?.['status']).toBe(expected);
      expect(reviewer.calls).toBe(1);
    }

    const supportedReviewer = new FakeReviewer(reviewSupported);
    const supportedStep = await reviewStep(
      supportedReviewer,
      seededStore(),
    ).execute(stepContext(reviewDependencies()));
    expect(supportedStep.status).toBe('succeeded');
    expect(supportedReviewer.calls).toBe(1);
    recordEvidence({
      scenario: 'review-failure-blocks',
      repetition: 0,
      elapsedMs: Date.now() - startedAt,
    });
  }, 120_000);
});
