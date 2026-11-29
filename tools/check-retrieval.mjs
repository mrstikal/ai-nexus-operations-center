// Standalone, offline retrieval evaluation runner. It imports the same hybrid
// port implementation used by the application and reports actual fixture
// recall/MRR for lexical-only and hybrid retrieval. It never calls a provider.
import { evaluateFixture } from './lib/retrieval-fixture.mjs';

function parseDataset(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--dataset') {
      return argv[index + 1];
    }
    if (argv[index]?.startsWith('--dataset=')) {
      return argv[index].slice('--dataset='.length);
    }
  }
  return 'retrieval-v1';
}

async function main() {
  const datasetName = parseDataset(process.argv.slice(2));
  if (datasetName !== 'retrieval-v1') {
    throw new Error(`Unknown retrieval dataset: ${datasetName}`);
  }
  const result = await evaluateFixture(process.cwd(), datasetName);
  const report = {
    dataset: datasetName,
    space: result.dataset.space,
    queries: result.dataset.queries.length,
    lexical: result.lexicalMetrics,
    hybrid: result.hybridMetrics,
    checks: {
      hybridRecallAt6AtLeastLexical:
        result.hybridMetrics.recallAt6 >= result.lexicalMetrics.recallAt6,
      hybridMrrAtLeastLexical:
        result.hybridMetrics.mrr >= result.lexicalMetrics.mrr,
    },
  };
  console.log(JSON.stringify(report, null, 2));
  if (
    !report.checks.hybridRecallAt6AtLeastLexical ||
    !report.checks.hybridMrrAtLeastLexical
  ) {
    process.exitCode = 1;
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
