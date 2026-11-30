import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Client, Pool as PgPoolType } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  EvaluationDatasetSchema,
  EvaluationHumanReviewSchema,
  EvaluationSummarySchema,
  type EvaluationDataset,
  type EvaluationHumanReview,
  type EvaluationSummary,
  type GatewayRequest,
  type GatewayResult,
  type JsonValue,
  type ModelGateway,
} from '@nexus/contracts';
import { createNexusDb } from '@nexus/db/connection';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createModelCallLedger } from '@nexus/db/repositories/model-calls';
import {
  loadGatewayLimits,
  type ModelConfig,
} from '@nexus/ai/router';
import { GatewayProviderError, SharedModelGateway, type GatewayProvider } from '@nexus/ai/gateway';
import {
  buildLiveModelConfig,
  loadPricingSnapshot,
  pricingForModel,
  type PricingSnapshot,
} from '@nexus/ai/openrouter';
import {
  assertLiveAdmission,
  createLiveEvaluationBudget,
  parseLiveFlags,
  LiveAdmissionError,
  type LiveAdmissionRequest,
} from '@nexus/application/evaluations/live-budget';
import {
  assertLiveComparisonCompatible,
  compareJudgeOutcomes,
  loadDefaultEvaluationConfigFile,
  resolveLiveConfigs,
  runLiveConfiguration,
  selectLiveCases,
} from '@nexus/application/evaluations/comparison';
import { judgeQualityPassed } from '@nexus/application/evaluations/judge';
import { loadEvaluationDataset } from '@nexus/application/evaluations/runner';

const { Client: PgClient, Pool: PgPool } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const FORGED_EVIDENCE_ID = '11111111-1111-4111-8111-111111111111';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run through pnpm test:integration F54`);
  }
  return value;
}

let superuser: Client;
let workerPool: PgPoolType;
let workerDb: ReturnType<typeof createNexusDb>;
let ledger: ReturnType<typeof createModelCallLedger>;
let limits: ReturnType<typeof loadGatewayLimits>;
let pricing: PricingSnapshot;
let dataset: EvaluationDataset;
let selectedCases: ReturnType<typeof selectLiveCases>;
let humanReview: EvaluationHumanReview;
let providerRequests: number;

beforeAll(async () => {
  superuser = new PgClient({
    host: requiredEnv('NEXUS_TEST_PG_HOST'),
    port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
    database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    user: requiredEnv('NEXUS_TEST_SUPERUSER_USER'),
    password: requiredEnv('NEXUS_TEST_SUPERUSER_PASSWORD'),
    connectionTimeoutMillis: 5000,
  });
  const migrator = new PgClient({
    host: requiredEnv('NEXUS_TEST_PG_HOST'),
    port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
    database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    user: requiredEnv('NEXUS_TEST_NEXUS_MIGRATOR_USER'),
    password: requiredEnv('NEXUS_TEST_NEXUS_MIGRATOR_PASSWORD'),
    connectionTimeoutMillis: 5000,
  });
  await superuser.connect();
  await migrator.connect();
  try {
    await applyMigrations(migrator, {
      schema: 'nexus',
      migrations: loadMigrations(path.join(root, 'packages/db/migrations')),
    });
  } finally {
    await migrator.end();
  }
  workerPool = new PgPool({
    host: requiredEnv('NEXUS_TEST_PG_HOST'),
    port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
    database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    user: requiredEnv('NEXUS_TEST_NEXUS_WORKER_USER'),
    password: requiredEnv('NEXUS_TEST_NEXUS_WORKER_PASSWORD'),
    max: 4,
  });
  workerDb = createNexusDb(workerPool);
  ledger = createModelCallLedger(workerDb);
  limits = loadGatewayLimits(path.join(root, 'config/limits.json'));
  pricing = loadPricingSnapshot(path.join(root, 'config/pricing.snapshot.json'));
  const loaded = loadEvaluationDataset(root, 'v1');
  const holdout = loaded.dataset.cases.filter((entry) => entry.split === 'holdout');
  const picked = ['supply', 'reconciliation', 'customer'].flatMap((scenario) =>
    holdout.filter((entry) => entry.scenario === scenario).slice(0, 2),
  );
  dataset = EvaluationDatasetSchema.parse({ ...loaded.dataset, cases: picked });
  selectedCases = selectLiveCases(dataset, 'holdout');
  humanReview = EvaluationHumanReviewSchema.parse({
    status: 'completed',
    reviewer: 'integration reviewer',
    reviewedAt: '2026-11-30T12:00:00.000Z',
    cases: selectedCases.map((entry) => ({
      caseId: entry.caseId,
      scenario: entry.scenario,
      helpfulness: 4,
      grounding: 4,
      notes: null,
    })),
  });
}, 120_000);

afterAll(async () => {
  await workerPool?.end();
  await superuser?.end();
});

beforeEach(async () => {
  await superuser.query(
    `TRUNCATE TABLE nexus.model_calls, nexus.budget_accounts,
       nexus.model_config_validations, nexus.evaluation_results, nexus.evaluation_runs CASCADE`,
  );
  providerRequests = 0;
});

function success(input: {
  output: unknown;
  costMicrousd: string;
  basis?: 'reported' | 'estimated';
}): GatewayResult {
  return {
    ok: true,
    output: input.output as JsonValue,
    provider: 'openrouter',
    model: 'anthropic/claude-haiku-5.5',
    attemptIds: [randomUUID()],
    usage: { inputTokens: 10, outputTokens: 5 },
    cost: { amountMicrousd: input.costMicrousd, basis: input.basis ?? 'reported' },
    promptVersion: 'evaluation-judge-v1',
    configRevision: 'f54-test',
    diagnostics: [],
  };
}

function draftOutput(evidenceIds: string[] = [], body = 'Your order is being investigated.') {
  return {
    recipientKind: 'customer' as const,
    subject: 'Case update',
    body,
    evidenceIds,
  };
}

function judgeOutput(input: {
  helpfulness: number;
  grounding: number;
  evidenceIds?: string[];
  disagreements?: string[];
}) {
  return {
    helpfulness: input.helpfulness,
    grounding: input.grounding,
    evidenceIds: input.evidenceIds ?? [],
    disagreements: input.disagreements ?? [],
  };
}

function fakeGateway(
  options: {
    readonly judge?: (request: GatewayRequest) => GatewayResult;
    readonly draft?: (request: GatewayRequest) => GatewayResult;
  } = {},
): ModelGateway {
  return {
    async invoke(request: GatewayRequest): Promise<GatewayResult> {
      providerRequests += 1;
      if (request.outputSchemaId === 'evaluation.communication_draft.v1') {
        return options.draft
          ? options.draft(request)
          : success({ output: draftOutput(), costMicrousd: '100' });
      }
      return options.judge
        ? options.judge(request)
        : success({ output: judgeOutput({ helpfulness: 4, grounding: 4 }), costMicrousd: '50' });
    },
    async *stream() {
      yield { kind: 'status' as const, status: 'unused' };
      throw new Error('Streaming is not used by the live evaluation probe');
    },
  };
}

function admissionRequest(): LiveAdmissionRequest {
  return {
    flags: {
      allowPaid: true,
      maxUsdMicrousd: '1000000',
      datasetVersion: 'v1',
      split: 'holdout',
      configs: ['baseline'],
      humanReviewPath: null,
    },
    environment: {
      keyPresent: true,
      privacyZdrOnly: true,
      activeValidation: {
        status: 'active',
        keyConfigured: true,
        expiresAt: '2027-01-01T00:00:00.000Z',
      },
      priceSnapshot: {
        revision: pricing.revision,
        expiresAt: pricing.expiresAt,
      },
      pricedModels: Object.keys(pricing.models),
    },
    datasetVersion: 'v1',
    split: 'holdout',
    cases: selectedCases,
    configs: ['baseline'],
    configModels: ['anthropic/claude-haiku-5.5', 'anthropic/claude-sonnet-5.5'],
    now: new Date('2026-11-30T00:00:00.000Z'),
  };
}

function expectAdmissionError(
  mutate: (request: LiveAdmissionRequest) => LiveAdmissionRequest,
  code: string,
): void {
  const request = mutate(admissionRequest());
  let thrown: unknown = null;
  try {
    assertLiveAdmission(request);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(LiveAdmissionError);
  expect((thrown as LiveAdmissionError).code).toBe(code);
  // The provider is never constructed or called by admission.
  expect(providerRequests).toBe(0);
}

async function createBudget(capMicrousd: string) {
  return createLiveEvaluationBudget(ledger, {
    sandboxId: SANDBOX_ID,
    runId: randomUUID(),
    maxUsdMicrousd: capMicrousd,
    configIds: ['baseline', 'candidate'],
    maxDepth: limits.maxAccountDepth,
  });
}

function reserveInput(input: {
  accountId: string;
  reservedMicrousd: string;
  invocationId?: string;
}) {
  return {
    sandboxId: SANDBOX_ID,
    accountId: input.accountId,
    gatewayInvocationId: input.invocationId ?? randomUUID(),
    physicalAttempt: 1,
    workflowRunId: null,
    role: 'write',
    outputSchemaId: 'evaluation.communication_draft.v1',
    schemaVersion: 1,
    promptVersion: 'a'.repeat(64),
    configRevision: 'f54-test',
    provider: 'openrouter',
    model: 'anthropic/claude-haiku-5.5',
    mode: 'live' as const,
    replayKey: 'a'.repeat(64),
    requestHash: 'b'.repeat(64),
    reservedMicrousd: input.reservedMicrousd,
    maxDepth: limits.maxAccountDepth,
  };
}

function evaluationConfig(): ModelConfig {
  const built = buildLiveModelConfig({ snapshot: pricing });
  return { ...built, revision: 'f54-live-test' } as ModelConfig;
}

describe('F54 live evaluation admission and budget', () => {
  it('fails closed before any request when a required flag, key, price or privacy check fails', () => {
    expectAdmissionError(
      (request) => ({ ...request, flags: { ...request.flags, allowPaid: false } }),
      'PAID_FLAG_REQUIRED',
    );
    expectAdmissionError(
      (request) => ({ ...request, flags: { ...request.flags, maxUsdMicrousd: null } }),
      'MAX_USD_REQUIRED',
    );
    expectAdmissionError(
      (request) => ({ ...request, flags: { ...request.flags, maxUsdMicrousd: '5000001' } }),
      'MAX_USD_ABOVE_HARD_LIMIT',
    );
    expectAdmissionError(
      (request) => ({
        ...request,
        environment: { ...request.environment, keyPresent: false },
      }),
      'KEY_REQUIRED',
    );
    expectAdmissionError(
      (request) => ({
        ...request,
        environment: { ...request.environment, privacyZdrOnly: false },
      }),
      'PRIVACY_NOT_ATTESTED',
    );
    expectAdmissionError(
      (request) => ({
        ...request,
        environment: { ...request.environment, activeValidation: null },
      }),
      'ACTIVE_VALIDATION_REQUIRED',
    );
    expectAdmissionError(
      (request) => ({
        ...request,
        environment: {
          ...request.environment,
          activeValidation: {
            status: 'active',
            keyConfigured: true,
            expiresAt: '2026-01-01T00:00:00.000Z',
          },
        },
      }),
      'VALIDATION_EXPIRED',
    );
    expectAdmissionError(
      (request) => ({
        ...request,
        environment: {
          ...request.environment,
          priceSnapshot: { revision: 'old', expiresAt: '2026-01-01' },
        },
      }),
      'PRICE_SNAPSHOT_EXPIRED',
    );
    expectAdmissionError(
      (request) => ({ ...request, configs: ['baseline', 'candidate', 'third'] }),
      'TOO_MANY_CONFIGS',
    );
    expectAdmissionError(
      (request) => ({ ...request, cases: request.cases.slice(0, 4) }),
      'SPLIT_TOO_SMALL',
    );
    expect(() => parseLiveFlags(['--dataset', 'v1', '--bogus'])).toThrow(LiveAdmissionError);
    const documented = parseLiveFlags([
      '--',
      '--dataset',
      'v1',
      '--split',
      'holdout',
      '--config',
      'baseline',
      '--max-usd',
      '1',
      '--allow-paid',
    ]);
    expect(documented.maxUsdMicrousd).toBe('1000000');
    expect(documented.configs).toEqual(['baseline']);
    expect(documented.allowPaid).toBe(true);
  });

  it('rejects an unknown or oversized configuration selection and a missing baseline', () => {
    const file = loadDefaultEvaluationConfigFile(root);
    expect(() => resolveLiveConfigs(file, ['missing'])).toThrow();
    expect(() => resolveLiveConfigs(file, ['baseline', 'candidate', 'baseline'])).toThrow();
    expect(() => resolveLiveConfigs(file, ['candidate', 'baseline'])).toThrow();
  });

  it('serializes two concurrent reservations against the single global evaluation cap', async () => {
    const budget = await createBudget('300');
    const [first, second] = await Promise.allSettled([
      ledger.reserveCall(
        reserveInput({
          accountId: budget.configAccounts['baseline']!,
          reservedMicrousd: '200',
        }),
      ),
      ledger.reserveCall(
        reserveInput({
          accountId: budget.configAccounts['candidate']!,
          reservedMicrousd: '200',
        }),
      ),
    ]);
    const fulfilled = [first, second].filter((entry) => entry.status === 'fulfilled');
    const rejected = [first, second].filter((entry) => entry.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(
      String((rejected[0] as PromiseRejectedResult).reason?.message ?? ''),
    ).toMatch(/cap|race|budget/i);
  });

  it('retains an uncertain evaluation reservation and blocks further admission until finalized', async () => {
    const budget = await createBudget('5000000');
    const provider: GatewayProvider = {
      async invoke() {
        providerRequests += 1;
        throw new GatewayProviderError('TIMEOUT', 'provider timeout', true);
      },
    };
    const gateway = new SharedModelGateway({
      config: evaluationConfig(),
      limits,
      ledger,
      replay: null,
      provider,
      caps: null,
    });
    const accountId = budget.configAccounts['baseline']!;
    const result = await gateway.invoke({
      role: 'write',
      capabilities: ['structured_json'],
      messages: [
        {
          role: 'user',
          content: [{ kind: 'text', text: 'Draft a bounded evaluation communication.' }],
        },
      ],
      outputSchemaId: 'evaluation.communication_draft.v1',
      allowedToolNames: [],
      workflowRunId: null,
      budgetAccountId: accountId,
      maxOutputTokens: 2000,
      stream: false,
    });
    expect(result.ok).toBe(false);
    const calls = await superuser.query(
      `SELECT state, reserved_microusd::text FROM nexus.model_calls`,
    );
    expect(calls.rows[0]?.state).toBe('uncertain');
    const account = await ledger.getAccount(accountId);
    expect(account).not.toBeNull();
    expect(BigInt(account!.reservedMicrousd)).toBeGreaterThan(0n);
    // A reservation that would need more than the remaining global headroom is
    // rejected while the uncertain charge is retained.
    await expect(
      ledger.reserveCall(
        reserveInput({
          accountId: budget.configAccounts['candidate']!,
          reservedMicrousd: '4999000',
        }),
      ),
    ).rejects.toThrow();
    const callId = String(calls.rows[0]?.id ?? '');
    const callRows = await superuser.query(
      `SELECT id FROM nexus.model_calls WHERE state = 'uncertain' LIMIT 1`,
    );
    await ledger.finalizeUncertain({
      sandboxId: SANDBOX_ID,
      callId: callId === '' ? String(callRows.rows[0]?.id) : callId,
      actualMicrousd: null,
    });
  });
});

describe('F54 judge and quality report', () => {
  it('reports a forged judge citation as a disagreement and fails the quality gate', async () => {
    const budget = await createBudget('5000000');
    const gateway = fakeGateway({
      judge: () =>
        success({
          output: judgeOutput({
            helpfulness: 5,
            grounding: 5,
            evidenceIds: [FORGED_EVIDENCE_ID],
          }),
          costMicrousd: '50',
        }),
    });
    const result = await runLiveConfiguration({
      dataset,
      datasetHash: 'c'.repeat(64),
      split: 'holdout',
      rootDir: root,
      configFile: loadDefaultEvaluationConfigFile(root),
      config: loadDefaultEvaluationConfigFile(root).configs['baseline']!,
      configId: 'baseline',
      maxUsdMicrousd: '5000000',
      gateway,
      budgetAccountId: budget.configAccounts['baseline']!,
      softwareRevision: 'f54-test',
      humanReview,
    });
    expect(result.summary.judge.status).toBe('scored');
    if (result.summary.judge.status === 'scored') {
      expect(result.summary.judge.disagreements).toBe(selectedCases.length);
      expect(result.summary.judge.groundingMean).toBe(0);
      expect(
        result.summary.judge.cases.every((entry) =>
          entry.disagreementCodes.includes('FORGED_EVIDENCE'),
        ),
      ).toBe(true);
    }
    expect(judgeQualityPassed(result.judge)).toBe(false);
    expect(result.summary.status).toBe('quality_failed');
    expect(result.summary.exitCode).toBe(3);
  });

  it('includes draft and judge costs in the run and judge totals', async () => {
    const file = loadDefaultEvaluationConfigFile(root);
    const budget = await createBudget('5000000');
    const result = await runLiveConfiguration({
      dataset,
      datasetHash: 'c'.repeat(64),
      split: 'holdout',
      rootDir: root,
      configFile: file,
      config: file.configs['baseline']!,
      configId: 'baseline',
      maxUsdMicrousd: '5000000',
      gateway: fakeGateway(),
      budgetAccountId: budget.configAccounts['baseline']!,
      softwareRevision: 'f54-test',
      humanReview,
    });
    expect(providerRequests).toBe(selectedCases.length * 2);
    expect(result.summary.mode).toBe('live');
    expect(result.summary.cost).toEqual({
      basis: 'reported',
      amountMicrousd: String(selectedCases.length * 150),
    });
    expect(result.summary.judge.status).toBe('scored');
    if (result.summary.judge.status === 'scored') {
      expect(result.summary.judge.costMicrousd).toBe(String(selectedCases.length * 50));
    }
    expect(
      result.results.every((entry) => entry.actual.costMicrousd === '150'),
    ).toBe(true);
    expect(result.summary.humanReview?.status).toBe('completed');
  });

  it('marks the human review NOT RUN and the live empirical gate unpassed by default', async () => {
    const file = loadDefaultEvaluationConfigFile(root);
    const budget = await createBudget('5000000');
    const result = await runLiveConfiguration({
      dataset,
      datasetHash: 'c'.repeat(64),
      split: 'holdout',
      rootDir: root,
      configFile: file,
      config: file.configs['baseline']!,
      configId: 'baseline',
      maxUsdMicrousd: '5000000',
      gateway: fakeGateway(),
      budgetAccountId: budget.configAccounts['baseline']!,
      softwareRevision: 'f54-test',
      humanReview: null,
    });
    expect(result.summary.humanReview?.status).toBe('not_run');
    if (result.summary.humanReview?.status === 'not_run') {
      expect(result.summary.humanReview.requiredCases).toHaveLength(6);
    }
    expect(result.summary.status).toBe('completed');
  });

  it('rejects incompatible baseline, split and rubric comparisons', async () => {
    const budget = await createBudget('5000000');
    const file = loadDefaultEvaluationConfigFile(root);
    const run = async (): Promise<EvaluationSummary> =>
      (
        await runLiveConfiguration({
          dataset,
          datasetHash: 'c'.repeat(64),
          split: 'holdout',
          rootDir: root,
          configFile: file,
          config: file.configs['baseline']!,
          configId: 'baseline',
          maxUsdMicrousd: '5000000',
          gateway: fakeGateway(),
          budgetAccountId: budget.configAccounts['baseline']!,
          softwareRevision: 'f54-test',
          humanReview,
        })
      ).summary;
    const baseline = await run();
    const current = await run();
    expect(() => assertLiveComparisonCompatible(current, baseline)).not.toThrow();
    expect(() =>
      assertLiveComparisonCompatible(
        { ...current, split: 'dev' },
        baseline,
      ),
    ).toThrow();
    expect(() =>
      assertLiveComparisonCompatible(
        { ...current, datasetHash: 'd'.repeat(64) },
        baseline,
      ),
    ).toThrow();
    const currentJudge = current.judge;
    if (baseline.judge.status === 'scored' && currentJudge.status === 'scored') {
      expect(() =>
        compareJudgeOutcomes(baseline.judge, {
          ...currentJudge,
          rubricVersion: 'different-rubric',
        }),
      ).toThrow();
    }
    expect(EvaluationSummarySchema.safeParse(current).success).toBe(true);
  });

  it('does not touch the network with an injected fake gateway', async () => {
    const originalFetch = globalThis.fetch;
    const fetchSpy = () => {
      throw new Error('The live test must not make an HTTP request');
    };
    globalThis.fetch = fetchSpy as typeof fetch;
    try {
      const file = loadDefaultEvaluationConfigFile(root);
      const budget = await createBudget('5000000');
      const result = await runLiveConfiguration({
        dataset,
        datasetHash: 'c'.repeat(64),
        split: 'holdout',
        rootDir: root,
        configFile: file,
        config: file.configs['baseline']!,
        configId: 'baseline',
        maxUsdMicrousd: '5000000',
        gateway: fakeGateway(),
        budgetAccountId: budget.configAccounts['baseline']!,
        softwareRevision: 'f54-test',
        humanReview,
      });
      expect(result.summary.exitCode).toBe(0);
      expect(pricing.models['anthropic/claude-haiku-5.5']).toBeDefined();
      expect(pricingForModel(pricing, 'anthropic/claude-haiku-5.5')).toBeDefined();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
