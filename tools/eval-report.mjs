// Render a human-readable report from a persisted evaluation run (F53).
// It reads the append-only evaluation tables through the API role and the
// versioned dataset from the repository. It never calls a model or executes a
// run and never mutates evaluation history.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function parseArgs(argv) {
  const options = { run: '', baseline: '', sandbox: '' };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    for (const key of ['run', 'baseline', 'sandbox']) {
      if (value === `--${key}`) {
        options[key] = argv[index + 1] ?? '';
      } else if (value?.startsWith(`--${key}=`)) {
        options[key] = value.slice(key.length + 3);
      }
    }
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!options.run) {
    throw new Error('Usage: node tools/eval-report.mjs --run <runId> [--baseline <runId>] [--sandbox <uuid>]');
  }
  const [{ createNexusPool, createNexusDb }, { createEvaluationStore }, runner, reportModule] =
    await Promise.all([
      import('@nexus/db/connection'),
      import('@nexus/db/repositories/evaluations'),
      import(path.join(root, 'packages/application/dist/evaluations/runner.js')),
      import(path.join(root, 'packages/application/dist/evaluations/reports.js')),
    ]);
  const pool = createNexusPool('api', process.env);
  try {
    const store = createEvaluationStore(createNexusDb(pool));
    const sandboxId = options.sandbox || (await store.activeSandboxId());
    if (!sandboxId) {
      throw new Error('No active sandbox is available');
    }
    const stored = await store.loadRun({ sandboxId, runId: options.run });
    if (!stored) {
      throw new Error(`Evaluation run ${options.run} was not found in sandbox ${sandboxId}`);
    }
    const loaded = runner.loadEvaluationDataset(
      root,
      stored.run.summary.datasetVersion,
    );
    let baseline = null;
    if (options.baseline) {
      const baselineRun = await store.loadRun({
        sandboxId,
        runId: options.baseline,
      });
      if (!baselineRun) {
        throw new Error(`Baseline run ${options.baseline} was not found`);
      }
      baseline = {
        id: baselineRun.run.id,
        summary: baselineRun.run.summary,
        results: baselineRun.results,
      };
    }
    const report = reportModule.buildEvaluationReport({
      dataset: loaded.dataset,
      datasetHash: loaded.datasetHash,
      runId: stored.run.id,
      summary: stored.run.summary,
      results: stored.results,
      baseline,
    });
    const markdown = reportModule.renderEvaluationReportMarkdown(report);
    const outputDirectory = path.join(
      root,
      'test-results/evaluations/reports',
      stored.run.summary.datasetVersion,
    );
    fs.mkdirSync(outputDirectory, { recursive: true });
    const outputPath = path.join(outputDirectory, `${stored.run.id}.md`);
    fs.writeFileSync(outputPath, markdown, 'utf8');
    console.log(JSON.stringify({ runId: stored.run.id, dataset: stored.run.summary.datasetVersion, outputPath }, null, 2));
  } finally {
    await pool.end();
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
}
