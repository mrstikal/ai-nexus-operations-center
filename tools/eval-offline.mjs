// Offline evaluation runner (F52). It executes the deterministic scenario
// engines in replay mode with zero spend, writes versioned JSONL + a JSON
// summary, and optionally persists the run through the API database role when
// NEXUS_EVALUATION_PERSIST=1. It never contacts a model or an external service.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function parseDataset(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--dataset') {
      return argv[index + 1] ?? '';
    }
    if (argv[index]?.startsWith('--dataset=')) {
      return argv[index].slice('--dataset='.length);
    }
  }
  return 'smoke-v1';
}

function softwareRevision() {
  try {
    return execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    const version = JSON.parse(
      fs.readFileSync(path.join(root, 'package.json'), 'utf8'),
    ).version;
    return `package-${version}`;
  }
}

async function persistRun(input) {
  if (process.env.NEXUS_EVALUATION_PERSIST !== '1') {
    return { persisted: false, reason: 'NEXUS_EVALUATION_PERSIST is not 1' };
  }
  const sandboxId =
    process.env.NEXUS_EVALUATION_SANDBOX_ID ?? '00000000-0000-4000-8000-000000000001';
  const { createNexusPool, createNexusDb } = await import('@nexus/db/connection');
  const { createEvaluationStore } = await import('@nexus/db/repositories/evaluations');
  const pool = createNexusPool('api', process.env);
  try {
    const store = createEvaluationStore(createNexusDb(pool));
    const stored = await store.saveRun({
      sandboxId,
      summary: input.summary,
      results: input.results,
    });
    return { persisted: true, runId: stored.id, sandboxId };
  } finally {
    await pool.end();
  }
}

async function main() {
  const datasetVersion = parseDataset(process.argv.slice(2));
  if (datasetVersion === '') {
    throw new Error('--dataset requires a version such as smoke-v1');
  }
  let runner;
  try {
    runner = await import(
      path.join(root, 'packages/application/dist/evaluations/runner.js')
    );
  } catch (error) {
    throw new Error(
      `Compiled evaluation modules are missing. Run pnpm build first.\n${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
  const loaded = runner.loadEvaluationDataset(root, datasetVersion);
  const result = await runner.runOfflineEvaluation({
    rootDir: root,
    dataset: loaded.dataset,
    datasetHash: loaded.datasetHash,
    softwareRevision: softwareRevision(),
  });
  const outputDirectory = path.join(root, 'test-results/evaluations', datasetVersion);
  fs.mkdirSync(outputDirectory, { recursive: true });
  const resultsPath = path.join(outputDirectory, 'results.jsonl');
  const summaryPath = path.join(outputDirectory, 'summary.json');
  const reportPath = path.join(outputDirectory, 'report.md');
  fs.writeFileSync(resultsPath, runner.serializeCaseResults(result.results), 'utf8');
  fs.writeFileSync(summaryPath, runner.serializeSummary(result.summary), 'utf8');
  let reports;
  try {
    reports = await import(
      path.join(root, 'packages/application/dist/evaluations/reports.js')
    );
  } catch (error) {
    throw new Error(
      'Compiled evaluation report modules are missing. Run pnpm build first.',
      { cause: error },
    );
  }
  const report = reports.buildEvaluationReport({
    dataset: loaded.dataset,
    datasetHash: loaded.datasetHash,
    runId: 'offline-cli',
    summary: result.summary,
    results: result.results,
  });
  fs.writeFileSync(reportPath, reports.renderEvaluationReportMarkdown(report), 'utf8');

  let persistence;
  try {
    persistence = await persistRun(result);
  } catch (error) {
    persistence = {
      persisted: false,
      reason: error instanceof Error ? error.message : String(error),
    };
    process.exitCode = 2;
  }

  const output = {
    dataset: datasetVersion,
    datasetHash: result.summary.datasetHash,
    cases: result.summary.cases,
    mode: result.summary.mode,
    status: result.summary.status,
    exitCode: result.summary.exitCode,
    execution: result.summary.execution,
    judge: result.summary.judge.status,
    cost: result.summary.cost,
    metrics: result.summary.metrics.map((metric) => ({
      metric: metric.metric,
      status: metric.status,
      value: metric.value,
      numerator: metric.numerator,
      denominator: metric.denominator,
      failures: metric.failures.length,
    })),
    outputs: { resultsPath, summaryPath, reportPath },
    persistence,
  };
  console.log(JSON.stringify(output, null, 2));
  if (process.exitCode === undefined) {
    process.exitCode = result.summary.exitCode;
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
}
