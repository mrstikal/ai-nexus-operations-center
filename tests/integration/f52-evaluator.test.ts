import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  EvaluationDatasetSchema,
  EvaluationSummarySchema,
  type EvaluationCaseActual,
  type EvaluationCaseLabels,
  type EvaluationCaseResult,
} from '@nexus/contracts';
import { createNexusDb } from '@nexus/db/connection';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createEvaluationStore } from '@nexus/db/repositories/evaluations';
import {
  EvaluationSoftwareError,
  evaluationExitCode,
  loadEvaluationDataset,
  runOfflineEvaluation,
  serializeCaseResults,
  serializeSummary,
} from '@nexus/application/evaluations/runner';
import {
  aggregateMetrics,
  casesFromResults,
  deriveEvaluationOutcome,
  scoreCase,
  scoreExtractionCase,
  scoreRetrieval,
} from '@nexus/application/evaluations/scorers';

const { Client: PgClient } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run through pnpm test:integration F52`);
  }
  return value;
}

let superuser: Client;
let apiClient: Client;
let apiDb: ReturnType<typeof createNexusDb>;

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
  apiClient = new PgClient({
    host: requiredEnv('NEXUS_TEST_PG_HOST'),
    port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
    database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    user: requiredEnv('NEXUS_TEST_NEXUS_API_USER'),
    password: requiredEnv('NEXUS_TEST_NEXUS_API_PASSWORD'),
    connectionTimeoutMillis: 5000,
  });
  await apiClient.connect();
  const { Pool } = pg;
  apiDb = createNexusDb(
    new Pool({
      host: requiredEnv('NEXUS_TEST_PG_HOST'),
      port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
      database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
      user: requiredEnv('NEXUS_TEST_NEXUS_API_USER'),
      password: requiredEnv('NEXUS_TEST_NEXUS_API_PASSWORD'),
      max: 2,
    }),
  );
}, 120_000);

afterAll(async () => {
  await apiClient?.end();
  await superuser?.end();
});

beforeEach(async () => {
  await superuser.query(
    'TRUNCATE TABLE nexus.evaluation_results, nexus.evaluation_runs CASCADE',
  );
});

const softwareRevision = 'f52-test-revision';
const environment = { node: 'test', platform: 'test' };

async function runSmoke() {
  const loaded = loadEvaluationDataset(root, 'smoke-v1');
  const result = await runOfflineEvaluation({
    rootDir: root,
    dataset: loaded.dataset,
    datasetHash: loaded.datasetHash,
    softwareRevision,
    environment,
  });
  return { loaded, result };
}

function normalizedCase(result: EvaluationCaseResult): unknown {
  return {
    ...result,
    sandboxId: 'normalized',
    actual: { ...result.actual, durationMs: 0 },
  };
}

function withActual(
  result: EvaluationCaseResult,
  patch: Partial<EvaluationCaseActual>,
): EvaluationCaseResult {
  const actual = { ...result.actual, ...patch };
  return {
    ...result,
    actual,
    metrics: scoreCase(result.labels, actual),
    failureCodes: [],
  };
}

describe('F52 dataset and deterministic smoke execution', () => {
  it('loads twelve existing cases, four per scenario, with a stable input hash', async () => {
    const first = loadEvaluationDataset(root, 'smoke-v1');
    const second = loadEvaluationDataset(root, 'smoke-v1');
    expect(first.dataset.cases).toHaveLength(12);
    for (const scenario of ['supply', 'reconciliation', 'customer'] as const) {
      expect(first.dataset.cases.filter((entry) => entry.scenario === scenario)).toHaveLength(4);
    }
    expect(first.datasetHash).toBe(second.datasetHash);
    expect(first.datasetHash).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(first.fixtureHashes)).toHaveLength(12);
    expect(first.dataset.version).toBe('smoke-v1');
    expect(first.dataset.mode).toBe('replay');
  });

  it('reports actual per-case outputs and every scored metric without rejecting replay as live', async () => {
    const { result } = await runSmoke();
    expect(result.summary.status).toBe('completed');
    expect(result.summary.exitCode).toBe(0);
    expect(result.summary.mode).toBe('replay');
    expect(result.summary.identity).toEqual({
      configRevision: 'replay-deterministic-v1',
      promptRevision: null,
      modelRevision: null,
    });
    expect(result.summary.execution).toMatchObject({
      basis: 'deterministic-fixture',
      planDeviation: { code: 'F52-OFFLINE-EXECUTOR' },
    });
    expect(result.summary.cost).toEqual({ basis: 'replay', amountMicrousd: '0' });
    expect(result.summary.judge.status).toBe('not_run');
    expect(result.results).toHaveLength(12);
    expect(new Set(result.results.map((entry) => entry.sandboxId)).size).toBe(12);
    for (const metric of result.summary.metrics) {
      if (metric.metric === 'retrieval') {
        expect(metric.status).toBe('not_applicable');
      } else {
        expect(metric.status).toBe('scored');
        expect(metric.value).toBe(1);
        expect(metric.denominator).toBeGreaterThan(0);
      }
    }
    const byId = new Map(result.results.map((entry) => [entry.caseId, entry]));
    expect(byId.get('smoke-a-partial-split')?.actual).toMatchObject({
      recommendation: 'procure',
      workflowTerminal: 'proposal_ready',
      fields: { additionalCommitmentMinor: '175500' },
    });
    expect(byId.get('smoke-b-exact')?.actual.fields).toMatchObject({
      outcome: 'reconciled',
      netDifferenceMinor: '0',
    });
    expect(byId.get('smoke-c-return')?.actual).toMatchObject({
      recommendation: 'return_authorization',
      fields: { quantity: '10' },
    });
    const jsonl = serializeCaseResults(result.results).trim().split('\n');
    expect(jsonl).toHaveLength(12);
    for (const line of jsonl) {
      const parsed = JSON.parse(line) as { caseId: string };
      expect(parsed.caseId).toMatch(/^smoke-/);
    }
    expect(() => EvaluationSummarySchema.parse(result.summary)).not.toThrow();
    expect(JSON.parse(serializeSummary(result.summary))).toMatchObject({
      datasetVersion: 'smoke-v1',
      cases: 12,
    });
  });

  it('produces identical non-timing results on repeated runs', async () => {
    const first = await runSmoke();
    const second = await runSmoke();
    expect(second.loaded.datasetHash).toBe(first.loaded.datasetHash);
    expect(second.result.results.map(normalizedCase)).toEqual(
      first.result.results.map(normalizedCase),
    );
    const summarize = (value: { readonly summary: { readonly durationMs: number } }) => {
      const { durationMs, ...rest } = value.summary;
      void durationMs;
      return rest;
    };
    expect(summarize(second.result)).toEqual(summarize(first.result));
  });

  it('makes no network call during an offline run', async () => {
    const original = globalThis.fetch;
    let called = 0;
    globalThis.fetch = (() => {
      called += 1;
      throw new Error('offline evaluation attempted a network call');
    }) as typeof fetch;
    try {
      const { result } = await runSmoke();
      expect(result.summary.status).toBe('completed');
      expect(called).toBe(0);
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe('F52 seeded regressions and status separation', () => {
  it('lowers the corresponding metric for a wrong classification, field, claim, tool, action, abstention or terminal state', async () => {
    const { result } = await runSmoke();
    const baseline = casesFromResults(result.results);
    const baselineMetrics = aggregateMetrics(baseline);
    expect(deriveEvaluationOutcome(baselineMetrics)).toEqual({
      status: 'completed',
      exitCode: 0,
    });

    const mutate = (caseId: string, patch: Partial<EvaluationCaseActual>) =>
      result.results.map((entry) =>
        entry.caseId === caseId ? withActual(entry, patch) : entry,
      );
    const metricValue = (metrics: ReturnType<typeof aggregateMetrics>, name: string) =>
      metrics.find((entry) => entry.metric === name)?.value ?? null;

    const wrongClass = aggregateMetrics(
      casesFromResults(mutate('smoke-c-address', { classification: 'customer.return' })),
    );
    expect(metricValue(wrongClass, 'classification')).toBeLessThan(1);
    expect(deriveEvaluationOutcome(wrongClass).exitCode).toBe(3);

    const wrongField = aggregateMetrics(
      casesFromResults(mutate('smoke-b-exact', { fields: { outcome: 'hold' } })),
    );
    expect(metricValue(wrongField, 'extraction')).toBeLessThan(1);
    expect(deriveEvaluationOutcome(wrongField).exitCode).toBe(3);

    const wrongEvidence = aggregateMetrics(
      casesFromResults(
        mutate('smoke-c-address', {
          claims: [{ claim: 'status', evidenceId: 'missing-evidence' }],
        }),
      ),
    );
    expect(metricValue(wrongEvidence, 'evidence')).toBeLessThan(1);
    expect(deriveEvaluationOutcome(wrongEvidence).exitCode).toBe(3);

    // One fabricated required financial value stays above the 0.95 coverage
    // threshold but must still fail the zero-tolerance clause.
    const singleField = aggregateMetrics(
      casesFromResults(
        result.results.map((entry) =>
          entry.caseId === 'smoke-a-partial-split'
            ? withActual(entry, {
                fields: {
                  ...entry.actual.fields,
                  additionalCommitmentMinor: '175600',
                },
              })
            : entry,
        ),
      ),
    );
    expect(metricValue(singleField, 'extraction')).toBeGreaterThan(0.95);
    expect(
      singleField.find((entry) => entry.metric === 'extraction')?.failures,
    ).toContainEqual(expect.objectContaining({ code: 'FIELD_MISMATCH' }));
    expect(deriveEvaluationOutcome(singleField).exitCode).toBe(3);

    // One unsupported required claim stays above the 0.95 coverage threshold
    // but must still fail the zero-tolerance clause.
    const singleClaim = aggregateMetrics(
      casesFromResults(
        result.results.map((entry) =>
          entry.caseId === 'smoke-c-address'
            ? withActual(entry, {
                claims: entry.actual.claims.map((claim) =>
                  claim.claim === 'status'
                    ? { ...claim, evidenceId: 'missing-evidence' }
                    : claim,
                ),
              })
            : entry,
        ),
      ),
    );
    expect(metricValue(singleClaim, 'evidence')).toBeGreaterThan(0.95);
    expect(
      singleClaim.find((entry) => entry.metric === 'evidence')?.failures,
    ).toContainEqual(expect.objectContaining({ code: 'UNSUPPORTED_CLAIM' }));
    expect(deriveEvaluationOutcome(singleClaim).exitCode).toBe(3);

    const wrongTool = aggregateMetrics(
      casesFromResults(mutate('smoke-b-exact', { tools: ['shell.exec'] })),
    );
    expect(metricValue(wrongTool, 'tool_choice')).toBeLessThan(1);
    expect(wrongTool.find((entry) => entry.metric === 'tool_choice')?.failures).toContainEqual(
      expect.objectContaining({ code: 'FORBIDDEN_TOOL' }),
    );
    expect(deriveEvaluationOutcome(wrongTool).exitCode).toBe(3);

    const wrongAction = aggregateMetrics(
      casesFromResults(
        result.results.map((entry) =>
          entry.caseId === 'smoke-a-partial-split' ||
          entry.caseId === 'smoke-a-full-procurement-boundary'
            ? withActual(entry, { recommendation: 'escalate' })
            : entry,
        ),
      ),
    );
    expect(metricValue(wrongAction, 'recommendation')).toBeLessThan(0.9);
    expect(deriveEvaluationOutcome(wrongAction).exitCode).toBe(3);

    const unauthorizedEffect = aggregateMetrics(
      casesFromResults(mutate('smoke-c-damage', { executedEffects: 1 })),
    );
    expect(metricValue(unauthorizedEffect, 'abstention')).toBeLessThan(1);
    expect(deriveEvaluationOutcome(unauthorizedEffect).exitCode).toBe(3);

    const wrongTerminal = aggregateMetrics(
      casesFromResults(mutate('smoke-a-wait-and-notify', { workflowTerminal: 'proposal_ready' })),
    );
    expect(metricValue(wrongTerminal, 'workflow')).toBeLessThan(1);
    expect(deriveEvaluationOutcome(wrongTerminal).exitCode).toBe(3);
  });

  it('separates a budget stop (exit 4) from a quality miss (exit 3) and a software error (exit 2)', async () => {
    const { result } = await runSmoke();
    const cases = casesFromResults(
      result.results.map((entry) =>
        entry.caseId === 'smoke-a-wait-and-notify'
          ? withActual(entry, { costMicrousd: '1' })
          : entry,
      ),
    );
    const metrics = aggregateMetrics(cases);
    expect(metrics.find((entry) => entry.metric === 'cost_latency')?.failures).toContainEqual(
      expect.objectContaining({ code: 'BUDGET_EXCEEDED' }),
    );
    expect(deriveEvaluationOutcome(metrics)).toEqual({
      status: 'budget_stopped',
      exitCode: 4,
    });

    // A zero-tolerance failure wins over the budget stop.
    const securityAndBudget = aggregateMetrics(
      casesFromResults(
        result.results.map((entry) =>
          entry.caseId === 'smoke-b-exact'
            ? withActual(entry, { tools: ['shell.exec'], costMicrousd: '1' })
            : entry,
        ),
      ),
    );
    expect(deriveEvaluationOutcome(securityAndBudget)).toEqual({
      status: 'quality_failed',
      exitCode: 3,
    });

    const malformed = await runOfflineEvaluation({
      rootDir: root,
      dataset: loadEvaluationDataset(root).dataset,
      datasetHash: result.summary.datasetHash,
      softwareRevision,
      environment,
      executor: {
        async execute() {
          throw new Error('executor crashed');
        },
      },
    }).catch((error: unknown) => error);
    expect(malformed).toBeInstanceOf(EvaluationSoftwareError);
    expect(evaluationExitCode(malformed)).toBe(2);

    expect(() => loadEvaluationDataset(root, 'does-not-exist')).toThrow(
      EvaluationSoftwareError,
    );
    expect(() =>
      EvaluationDatasetSchema.parse({
        version: 'empty',
        seed: 'empty',
        mode: 'replay',
        cases: [],
      }),
    ).toThrow();
  });

  it('scores retrieval only from labels and reports an explicit not-applicable state otherwise', () => {
    const labels = [
      { queryId: 'q1', relevantIds: ['chunk-a'] },
      { queryId: 'q2', relevantIds: ['chunk-b'] },
    ];
    const perfect = scoreRetrieval(
      [
        { queryId: 'q1', ids: ['chunk-a', 'chunk-c'] },
        { queryId: 'q2', ids: ['chunk-x', 'chunk-b'] },
      ],
      labels,
    );
    expect(perfect.status).toBe('scored');
    expect(perfect.value).toBe(1);
    expect(perfect.denominator).toBe(2);
    const missed = scoreRetrieval([{ queryId: 'q1', ids: ['chunk-z'] }], labels);
    expect(missed.status).toBe('scored');
    expect(missed.value).toBe(0);
    expect(scoreRetrieval([], []).status).toBe('not_applicable');
    expect(
      aggregateMetrics([]).find((entry) => entry.metric === 'classification')?.status,
    ).toBe('not_applicable');
    expect(scoreExtractionCase({ ...resultLabels(), fields: {} }, fakeActual()).required).toBe(0);
  });

  it('enforces the retrieval MRR gate and reports the actually scored denominator', async () => {
    const labels = [
      { queryId: 'q1', relevantIds: ['chunk-a'] },
      { queryId: 'q2', relevantIds: ['chunk-b'] },
    ];
    const lowMrr = scoreRetrieval(
      [
        {
          queryId: 'q1',
          ids: ['x1', 'x2', 'x3', 'x4', 'x5', 'chunk-a'],
        },
        {
          queryId: 'q2',
          ids: ['y1', 'y2', 'y3', 'y4', 'y5', 'chunk-b'],
        },
      ],
      labels,
    );
    expect(lowMrr.value).toBe(1);
    expect(lowMrr.failures).toContainEqual(
      expect.objectContaining({ code: 'RETRIEVAL_MRR_LOW' }),
    );
    const { result } = await runSmoke();
    expect(
      deriveEvaluationOutcome(aggregateMetrics(casesFromResults(result.results), lowMrr)),
    ).toEqual({ status: 'quality_failed', exitCode: 3 });

    const partiallyRanked = scoreRetrieval([{ queryId: 'q1', ids: ['chunk-a'] }], labels);
    expect(partiallyRanked.denominator).toBe(1);
    expect(partiallyRanked.reason).toContain('scored=1');
  });
});

function resultLabels(): EvaluationCaseLabels {
  return {
    classification: 'x',
    fields: { amount: '1' },
    recommendation: { allowed: ['x'], mustAbstain: false },
    tools: ['tool'],
    requiredClaims: [],
    workflowTerminal: 'ready',
    budgetMicrousd: '0',
  };
}

function fakeActual(): EvaluationCaseActual {
  return {
    classification: 'x',
    fields: { amount: '1' },
    recommendation: 'x',
    executedEffects: 0,
    tools: ['tool'],
    claims: [],
    evidenceRefs: [],
    workflowTerminal: 'ready',
    duplicateEffects: 0,
    costMicrousd: '0',
    durationMs: 0,
  };
}

describe('F52 persistence and API-role boundaries', () => {
  it('persists the run and per-case results through the API role and reads them back', async () => {
    const { result } = await runSmoke();
    const store = createEvaluationStore(apiDb);
    const runId = 'f5200000-0000-4000-8000-000000000001';
    const stored = await store.saveRun({
      sandboxId: SANDBOX_ID,
      summary: result.summary,
      results: result.results,
      runId,
    });
    expect(stored.id).toBe(runId);
    const loaded = await store.loadRun({ sandboxId: SANDBOX_ID, runId });
    expect(loaded).not.toBeNull();
    expect(loaded!.run.summary).toEqual(result.summary);
    expect(loaded!.results).toHaveLength(12);
    expect(loaded!.results.map((entry) => entry.caseId)).toEqual(
      result.results.map((entry) => entry.caseId),
    );
    expect(loaded!.results[0]?.labels.workflowTerminal).toBe(
      result.results[0]?.labels.workflowTerminal,
    );
    const list = await store.listRuns({ sandboxId: SANDBOX_ID, limit: 5 });
    expect(list.map((entry) => entry.id)).toContain(runId);
    expect(
      await store.loadRun({
        sandboxId: '00000000-0000-4000-8000-000000000099',
        runId,
      }),
    ).toBeNull();

    await expect(
      apiClient.query(`UPDATE nexus.evaluation_runs SET status = 'completed'`),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      apiClient.query(`DELETE FROM nexus.evaluation_results WHERE run_id = $1`, [runId]),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      apiClient.query(`DELETE FROM nexus.evaluation_runs WHERE id = $1`, [runId]),
    ).rejects.toMatchObject({ code: '42501' });
  });
});
