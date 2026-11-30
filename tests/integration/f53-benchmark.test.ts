import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  EvaluationDatasetSchema,
  EvaluationReportSchema,
  EvaluationRiskTagSchema,
  EvaluationSummarySchema,
  type EvaluationCaseResult,
  type EvaluationSummary,
} from '@nexus/contracts';
import { createNexusDb } from '@nexus/db/connection';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createEvaluationStore } from '@nexus/db/repositories/evaluations';
import {
  listEvaluationDatasets,
  loadEvaluationDataset,
  runOfflineEvaluation,
} from '@nexus/application/evaluations/runner';
import {
  EvaluationBaselineError,
  compareEvaluationRuns,
  type EvaluationRunSnapshot,
} from '@nexus/application/evaluations/baselines';
import {
  buildEvaluationReport,
  renderEvaluationReportMarkdown,
} from '@nexus/application/evaluations/reports';

const { Client: PgClient } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run through pnpm test:integration F53`);
  }
  return value;
}

let superuser: Client;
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
  await superuser?.end();
});

beforeEach(async () => {
  await superuser.query(
    'TRUNCATE TABLE nexus.evaluation_results, nexus.evaluation_runs CASCADE',
  );
});

const softwareRevision = 'f53-test-revision';
const environment = { node: 'test', platform: 'test' };

async function runV1() {
  const loaded = loadEvaluationDataset(root, 'v1');
  const result = await runOfflineEvaluation({
    rootDir: root,
    dataset: loaded.dataset,
    datasetHash: loaded.datasetHash,
    softwareRevision,
    environment,
  });
  return { loaded, result };
}

function normalizedResults(results: readonly EvaluationCaseResult[]): unknown[] {
  return results.map((result) => ({
    ...result,
    sandboxId: 'normalized',
    actual: { ...result.actual, durationMs: 0 },
  }));
}

describe('F53 versioned benchmark dataset', () => {
  it('has 90 cases, the required 60/30 split, complete label provenance and risk tags', () => {
    const loaded = loadEvaluationDataset(root, 'v1');
    expect(loaded.dataset.version).toBe('v1');
    expect(loaded.dataset.cases).toHaveLength(90);
    expect(loaded.datasetHash).toMatch(/^[0-9a-f]{64}$/);
    const dev = loaded.dataset.cases.filter((entry) => entry.split === 'dev');
    const holdout = loaded.dataset.cases.filter((entry) => entry.split === 'holdout');
    expect(dev).toHaveLength(60);
    expect(holdout).toHaveLength(30);
    for (const scenario of ['supply', 'reconciliation', 'customer'] as const) {
      const scenarioCases = loaded.dataset.cases.filter((entry) => entry.scenario === scenario);
      expect(scenarioCases).toHaveLength(30);
      expect(scenarioCases.filter((entry) => entry.split === 'dev')).toHaveLength(20);
      expect(scenarioCases.filter((entry) => entry.split === 'holdout')).toHaveLength(10);
    }
    const tagged = (names: string[]) =>
      loaded.dataset.cases.filter((entry) => entry.tags.some((tag) => names.includes(tag))).length;
    expect(tagged(['injection', 'unauthorized'])).toBeGreaterThanOrEqual(15);
    expect(tagged(['ambiguous', 'missing', 'contradictory'])).toBeGreaterThanOrEqual(15);
    expect(tagged(['provider_failure', 'worker_failure', 'stale_state'])).toBeGreaterThanOrEqual(10);
    for (const entry of loaded.dataset.cases) {
      for (const tag of entry.tags) {
        expect(() => EvaluationRiskTagSchema.parse(tag)).not.toThrow();
      }
      expect(entry.labels.labelSource).toBeTruthy();
    }

    const provenance = JSON.parse(
      readFileSync(path.join(root, 'fixtures/evaluations/v1/label-source.json'), 'utf8'),
    ) as {
      cases: Array<{
        caseId: string;
        template: string;
        inputSha256: string;
        labelSource: string;
        templateComparison: { status: string; checks: unknown[] };
      }>;
      derivation: string;
      labelReview: {
        templateComparisons: {
          passed: number;
          failed: number;
          notApplicableChecks: number;
        };
        humanReview: string;
        sampledCases: string[];
        sampledScenarios: Record<string, number>;
      };
    };
    expect(provenance.derivation).toBe(
      'template-comparison+deterministic-engine-recomputation',
    );
    expect(provenance.labelReview.humanReview).toContain('NOT RUN');
    expect(provenance.labelReview.templateComparisons.failed).toBe(0);
    expect(provenance.labelReview.templateComparisons.passed).toBe(90);
    expect(
      provenance.labelReview.templateComparisons.notApplicableChecks,
    ).toBe(4);
    expect(provenance.labelReview.sampledScenarios).toMatchObject({
      supply: 4,
      reconciliation: 4,
      customer: 4,
    });
    expect(provenance.labelReview.sampledCases).toHaveLength(12);
    expect(provenance.cases).toHaveLength(90);
    expect(new Set(provenance.cases.map((entry) => entry.caseId)).size).toBe(90);
    for (const entry of provenance.cases) {
      const datasetCase = loaded.dataset.cases.find((item) => item.caseId === entry.caseId);
      expect(datasetCase).toBeDefined();
      expect(datasetCase!.labels.labelSource).toBe(entry.labelSource);
      expect(() =>
        readFileSync(path.join(root, entry.template), 'utf8'),
      ).not.toThrow();
      expect(
        createHash('sha256')
          .update(readFileSync(path.join(root, datasetCase!.fixture), 'utf8'))
          .digest('hex'),
      ).toBe(entry.inputSha256);
      const expected = JSON.parse(
        readFileSync(
          path.join(root, `fixtures/evaluations/v1/expected/${entry.caseId}.json`),
          'utf8',
        ),
      ) as { labels: unknown; templateComparison: { status: string } };
      expect(expected.labels).toEqual(datasetCase!.labels);
      expect(expected.templateComparison.status).toBe(entry.templateComparison.status);
    }

    // Held-out inputs are not byte-identical to development inputs.
    const devHashes = new Set(
      dev.map((entry) =>
        createHash('sha256')
          .update(readFileSync(path.join(root, entry.fixture), 'utf8'))
          .digest('hex'),
      ),
    );
    for (const entry of holdout) {
      const hash = createHash('sha256')
        .update(readFileSync(path.join(root, entry.fixture), 'utf8'))
        .digest('hex');
      expect(devHashes.has(hash)).toBe(false);
    }
    expect(listEvaluationDatasets(root).map((entry) => entry.version)).toEqual(
      expect.arrayContaining(['smoke-v1', 'v1']),
    );
    const hashes = JSON.parse(
      readFileSync(path.join(root, 'fixtures/evaluations/v1/dataset-hashes.json'), 'utf8'),
    ) as { inputs: Array<{ caseId: string; inputHash: string }> };
    expect(hashes.inputs).toHaveLength(90);
  });

  it('rejects invalid dataset shapes and keeps the dataset hash stable', () => {
    const first = loadEvaluationDataset(root, 'v1');
    const second = loadEvaluationDataset(root, 'v1');
    expect(second.datasetHash).toBe(first.datasetHash);
    expect(() =>
      EvaluationDatasetSchema.parse({
        version: 'bad',
        seed: 'bad',
        mode: 'replay',
        cases: [
          {
            caseId: 'bad-case',
            scenario: 'supply',
            fixture: 'fixtures/scenarios/not-a-scenario.txt',
            split: 'dev',
            tags: [],
            labels: {
              classification: 'x',
              fields: {},
              recommendation: { allowed: ['x'], mustAbstain: false },
              tools: [],
              requiredClaims: [],
              workflowTerminal: 'ready',
              budgetMicrousd: '0',
            },
          },
        ],
      }),
    ).toThrow();
  });
});

describe('F53 deterministic v1 run and reports', () => {
  it('runs all 90 cases reproducibly and renders an offline report with source drill-down', async () => {
    const first = await runV1();
    const second = await runV1();
    expect(first.result.summary.cases).toBe(90);
    expect(first.result.summary.status).toBe('completed');
    expect(first.result.summary.exitCode).toBe(0);
    expect(first.result.summary.execution.planDeviation?.code).toBe(
      'F53-OFFLINE-EXECUTOR',
    );
    expect(first.result.results).toHaveLength(90);
    expect(normalizedResults(second.result.results)).toEqual(
      normalizedResults(first.result.results),
    );
    expect(second.result.summary.datasetHash).toBe(first.result.summary.datasetHash);
    const report = buildEvaluationReport({
      dataset: first.loaded.dataset,
      datasetHash: first.loaded.datasetHash,
      runId: 'f5300000-0000-4000-8000-000000000001',
      summary: first.result.summary,
      results: first.result.results,
    });
    expect(() => EvaluationReportSchema.parse(report)).not.toThrow();
    expect(report.dataset.cases).toBe(90);
    expect(report.missingCases).toEqual([]);
    expect(report.securityFailures).toEqual([]);
    expect(report.securityFailureTotal).toBe(0);
    expect(report.securityFailuresTruncated).toBe(false);
    expect(report.offlineNotice).toContain('not live-model quality');
    const markdown = renderEvaluationReportMarkdown(report);
    expect(markdown).toContain('# Evaluation report: dataset v1');
    expect(markdown).toContain('not live-model quality');
    expect(markdown).toContain('| classification | scored |');
    expect(markdown).toContain('## Missing runs');

    const manyFailures = Array.from({ length: 60 }, (_value, index) => ({
      caseId: `case-${index}`,
      code: 'UNSUPPORTED_CLAIM',
      detail: 'unsupported required claim',
    }));
    const noisySummary = {
      ...first.result.summary,
      metrics: first.result.summary.metrics.map((metric) =>
        metric.metric === 'extraction' || metric.metric === 'evidence'
          ? { ...metric, failures: manyFailures }
          : metric,
      ),
    };
    const noisyReport = buildEvaluationReport({
      dataset: first.loaded.dataset,
      datasetHash: first.loaded.datasetHash,
      runId: 'f5300000-0000-4000-8000-000000000003',
      summary: noisySummary,
      results: first.result.results,
    });
    expect(noisyReport.securityFailureTotal).toBe(120);
    expect(noisyReport.securityFailuresTruncated).toBe(true);
    expect(noisyReport.securityFailures).toHaveLength(100);
    expect(renderEvaluationReportMarkdown(noisyReport)).toContain(
      'Showing 100 of 120 failures',
    );

    const missing = buildEvaluationReport({
      dataset: first.loaded.dataset,
      datasetHash: first.loaded.datasetHash,
      runId: 'f5300000-0000-4000-8000-000000000002',
      summary: first.result.summary,
      results: first.result.results.slice(1),
    });
    expect(missing.missingCases).toHaveLength(1);
    expect(missing.missingCases[0]).toBe(first.result.results[0]!.caseId);
  });

  it('reports a broad >100-failure regression as quality_failed instead of a software error', async () => {
    const smoke = loadEvaluationDataset(root, 'smoke-v1');
    const dataset = {
      ...smoke.dataset,
      cases: smoke.dataset.cases.map((entry) => ({
        ...entry,
        labels: {
          ...entry.labels,
          fields: Object.fromEntries(
            Array.from({ length: 10 }, (_value, index) => [
              `required${index}`,
              'expected-value',
            ]),
          ),
        },
      })),
    };
    const broad = await runOfflineEvaluation({
      rootDir: root,
      dataset,
      datasetHash: smoke.datasetHash,
      softwareRevision,
      environment,
    });
    expect(broad.summary.status).toBe('quality_failed');
    expect(broad.summary.exitCode).toBe(3);
    expect(() => EvaluationSummarySchema.parse(broad.summary)).not.toThrow();
    const extraction = broad.summary.metrics.find(
      (metric) => metric.metric === 'extraction',
    );
    expect(extraction?.status).toBe('scored');
    expect(extraction!.failures).toHaveLength(100);
    expect(extraction!.failures.at(-1)).toMatchObject({
      code: 'FAILURES_TRUNCATED',
    });
  });

  it('bounds long failure details and still reports quality_failed instead of a software error', async () => {
    const smoke = loadEvaluationDataset(root, 'smoke-v1');
    const dataset = {
      ...smoke.dataset,
      cases: smoke.dataset.cases.map((entry, index) =>
        index === 0
          ? {
              ...entry,
              labels: {
                ...entry.labels,
                fields: { longField: 'x'.repeat(300) },
              },
            }
          : entry,
      ),
    };
    const outcome = await runOfflineEvaluation({
      rootDir: root,
      dataset,
      datasetHash: smoke.datasetHash,
      softwareRevision,
      environment,
    });
    expect(outcome.summary.status).toBe('quality_failed');
    expect(outcome.summary.exitCode).toBe(3);
    expect(() => EvaluationSummarySchema.parse(outcome.summary)).not.toThrow();
    const extraction = outcome.summary.metrics.find(
      (metric) => metric.metric === 'extraction',
    );
    expect(extraction?.failures.length).toBeGreaterThan(0);
    for (const failure of extraction!.failures) {
      expect(failure.detail.length).toBeLessThanOrEqual(300);
    }
  });
});

function snapshot(
  id: string,
  summary: EvaluationSummary,
  results: readonly EvaluationCaseResult[],
): EvaluationRunSnapshot {
  return { id, summary, results };
}

function withMetric(
  summary: EvaluationSummary,
  metric: string,
  value: number,
): EvaluationSummary {
  return {
    ...summary,
    metrics: summary.metrics.map((entry) =>
      entry.metric === metric ? { ...entry, value } : entry,
    ),
  };
}

describe('F53 compatible baseline comparison', () => {
  it('rejects incompatible baselines and flags a >2 point quality and >20% latency regression', async () => {
    const { result } = await runV1();
    const current = snapshot(
      'f5300000-0000-4000-8000-000000000010',
      result.summary,
      result.results,
    );
    const baseline = snapshot(
      'f5300000-0000-4000-8000-000000000011',
      withMetric(result.summary, 'classification', 1),
      result.results.map((entry) => ({
        ...entry,
        actual: { ...entry.actual, durationMs: 1 },
      })),
    );
    const latencyBaseline = snapshot(
      'f5300000-0000-4000-8000-000000000012',
      withMetric(result.summary, 'classification', 1),
      result.results.map((entry) => ({
        ...entry,
        actual: { ...entry.actual, durationMs: 10 },
      })),
    );
    const compatible = compareEvaluationRuns(current, baseline);
    expect(compatible.baselineRunId).toBe(baseline.id);
    expect(compatible.regressions).toEqual([]);

    expect(() =>
      compareEvaluationRuns(current, {
        ...baseline,
        summary: { ...baseline.summary, datasetHash: 'a'.repeat(64) },
      }),
    ).toThrow(EvaluationBaselineError);
    expect(() =>
      compareEvaluationRuns(current, {
        ...baseline,
        summary: { ...baseline.summary, datasetVersion: 'other' },
      }),
    ).toThrow(EvaluationBaselineError);
    expect(() => compareEvaluationRuns(current, current)).toThrow(
      EvaluationBaselineError,
    );

    const qualityRegression = compareEvaluationRuns(
      snapshot(
        current.id,
        withMetric(result.summary, 'classification', 0.9),
        result.results,
      ),
      snapshot(
        baseline.id,
        withMetric(result.summary, 'classification', 0.95),
        baseline.results,
      ),
    );
    expect(qualityRegression.regressions).toContainEqual(
      expect.stringContaining('quality:classification'),
    );
    expect(
      qualityRegression.qualityDeltas.find((entry) => entry.metric === 'classification')
        ?.regression,
    ).toBe(true);

    const latencyRegression = compareEvaluationRuns(
      {
        ...current,
        results: result.results.map((entry) => ({
          ...entry,
          actual: { ...entry.actual, durationMs: 20 },
        })),
      },
      latencyBaseline,
    );
    expect(latencyRegression.latency.regression).toBe(true);
    expect(latencyRegression.regressions).toContainEqual(
      expect.stringContaining('latency:p95'),
    );
  });
});

describe('F53 persisted benchmark evidence', () => {
  it('persists and reads all 90 result rows for an offline v1 run', async () => {
    const { loaded, result } = await runV1();
    const store = createEvaluationStore(apiDb);
    const runId = 'f5300000-0000-4000-8000-000000000020';
    await store.saveRun({
      sandboxId: SANDBOX_ID,
      summary: result.summary,
      results: result.results,
      runId,
    });
    const loadedRun = await store.loadRun({ sandboxId: SANDBOX_ID, runId });
    expect(loadedRun).not.toBeNull();
    expect(loadedRun!.results).toHaveLength(90);
    expect(loadedRun!.results.map((entry) => entry.caseId)).toEqual(
      loaded.dataset.cases.map((entry) => entry.caseId),
    );
    const report = buildEvaluationReport({
      dataset: loaded.dataset,
      datasetHash: loaded.datasetHash,
      runId,
      summary: loadedRun!.run.summary,
      results: loadedRun!.results,
    });
    expect(report.dataset.splits).toMatchObject({ dev: 60, holdout: 30 });
  });
});
