// Opt-in live evaluation CLI (F54). Every admission check runs before a
// provider client exists: missing --allow-paid/--max-usd/dataset/split/config,
// an absent server key, an expired or missing price snapshot and a missing
// privacy attestation all stop the command with zero billable requests.
//
// `pnpm eval:live -- --dataset v1 --split holdout --config baseline \
//   [--config candidate] --max-usd 1 --allow-paid`
//
// The command compares bounded communication drafts from the selected model
// configurations and scores them with the independent rubric. It never claims
// workflow accuracy. A live empirical gate stays NOT RUN until six human
// reviews (two per scenario) are recorded with --human-review.
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function softwareRevision() {
  try {
    return execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
    return `package-${version}`;
  }
}

async function loadModule(relativePath, label) {
  try {
    return await import(path.join(root, relativePath));
  } catch (error) {
    throw new Error(
      `${label} is missing. Run pnpm build first.\n${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function failure(status, exitCode, code, message) {
  console.error(
    JSON.stringify(
      { status, exitCode, error: { code, message }, liveEmpiricalGate: 'NOT RUN' },
      null,
      2,
    ),
  );
  process.exitCode = exitCode;
}

function humanReviewFrom(pathName, selectedCases, schema) {
  if (pathName === null) {
    return null;
  }
  const absolute = path.resolve(pathName);
  const raw = readJson(absolute);
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `Human review checklist is invalid: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
    );
  }
  if (parsed.data.status !== 'completed') {
    throw new Error('The human review checklist must have status "completed" when supplied');
  }
  const selected = new Set(selectedCases.map((entry) => entry.caseId));
  for (const entry of parsed.data.cases) {
    if (!selected.has(entry.caseId)) {
      throw new Error(`Human review case ${entry.caseId} is not in the selected split`);
    }
  }
  return parsed.data;
}

function buildModelConfig(input) {
  const { snapshot, configFile, config, pricingForModel } = input;
  const roleOutput = {
    classify: 800,
    extract: 2000,
    vision: 1000,
    embed: 1,
    analyse: 4000,
    verify: 1000,
    write: 2000,
  };
  const requiredCapabilities = {
    classify: ['structured_json'],
    extract: ['structured_json'],
    vision: ['structured_json', 'vision'],
    embed: ['embedding'],
    analyse: ['structured_json'],
    verify: ['structured_json'],
    write: ['structured_json'],
  };
  const roles = {};
  for (const role of [
    'classify',
    'extract',
    'vision',
    'embed',
    'analyse',
    'verify',
    'write',
  ]) {
    const model =
      role === 'verify'
        ? config.judgeModel
        : role === 'embed'
          ? snapshot.roleModels.embed
          : config.chatModel;
    const entry = snapshot.models[model];
    if (!entry) {
      throw new Error(`Model ${model} is missing from the pricing snapshot`);
    }
    for (const capability of requiredCapabilities[role]) {
      if (!entry.capabilities.includes(capability)) {
        throw new Error(`Model ${model} lacks ${capability} required by ${role}`);
      }
    }
    roles[role] = {
      provider: 'openrouter',
      model,
      capabilities: [...entry.capabilities],
      promptVersion: role === 'verify' ? configFile.rubric.version : 'v1',
      maxOutputTokens: roleOutput[role],
      pricing: pricingForModel(snapshot, model),
    };
  }
  return {
    revision: `${configFile.revision}:${configFile.rubric.version}:${input.configId}`,
    mode: 'live',
    roles,
    fallback: null,
  };
}

async function main() {
  const flagsModule = await loadModule(
    'packages/application/dist/evaluations/live-budget.js',
    'Live evaluation admission modules',
  );
  let flags;
  try {
    flags = flagsModule.parseLiveFlags(process.argv.slice(2));
  } catch (error) {
    return failure(
      'budget_stopped',
      4,
      error.code ?? 'ADMISSION_INVALID',
      error instanceof Error ? error.message : String(error),
    );
  }

  const comparisonModule = await loadModule(
    'packages/application/dist/evaluations/comparison.js',
    'Live evaluation comparison modules',
  );
  const judgeModule = await loadModule(
    'packages/application/dist/evaluations/judge.js',
    'Live evaluation judge modules',
  );
  const runnerModule = await loadModule(
    'packages/application/dist/evaluations/runner.js',
    'Evaluation dataset modules',
  );
  const ai = await import('@nexus/ai/openrouter');
  const routerModule = await import('@nexus/ai/router');
  const gatewayModule = await import('@nexus/ai/gateway');
  const contracts = await import('@nexus/contracts');

  let configFile;
  let resolved;
  let loaded;
  let pricing;
  let splitCases;
  let limits;
  try {
    if (flags.datasetVersion === null) {
      throw new flagsModule.LiveAdmissionError('DATASET_REQUIRED', 'Live evaluation requires --dataset');
    }
    if (flags.split === null) {
      throw new flagsModule.LiveAdmissionError('SPLIT_REQUIRED', 'Live evaluation requires --split');
    }
    if (!['dev', 'holdout', 'smoke'].includes(flags.split)) {
      throw new flagsModule.LiveAdmissionError(
        'SPLIT_REQUIRED',
        '--split must be dev, holdout or smoke',
      );
    }
    loaded = runnerModule.loadEvaluationDataset(root, flags.datasetVersion);
    configFile = comparisonModule.loadDefaultEvaluationConfigFile(root);
    resolved = comparisonModule.resolveLiveConfigs(configFile, flags.configs);
    pricing = ai.loadPricingSnapshot(path.join(root, 'config/pricing.snapshot.json'));
    ai.assertSnapshotCurrent(pricing);
    comparisonModule.assertConfigModelsPriced(
      resolved,
      Object.keys(pricing.models),
    );
    limits = routerModule.loadGatewayLimits(path.join(root, 'config/limits.json'));
    splitCases = comparisonModule.selectLiveCases(loaded.dataset, flags.split);
    const keyPresent =
      typeof process.env['OPENROUTER_API_KEY'] === 'string' &&
      process.env['OPENROUTER_API_KEY'] !== '';
    // Database-derived key/privacy/active-validation checks happen below, but
    // the pure admission rejects missing flags, prices, split size and models
    // before a client or budget reservation is created.
    if (!keyPresent) {
      throw new flagsModule.LiveAdmissionError(
        'KEY_REQUIRED',
        'No OpenRouter server key is configured for the live worker',
      );
    }
    if (BigInt(flags.maxUsdMicrousd ?? '0') > BigInt(flagsModule.LIVE_EVALUATION_HARD_MAX_MICROUSD)) {
      throw new flagsModule.LiveAdmissionError(
        'MAX_USD_ABOVE_HARD_LIMIT',
        'The global evaluation budget cannot exceed the hard USD 5 per-invocation ceiling',
      );
    }
    if (flags.maxUsdMicrousd === null || BigInt(flags.maxUsdMicrousd) <= 0n) {
      throw new flagsModule.LiveAdmissionError('MAX_USD_REQUIRED', 'Live evaluation requires --max-usd');
    }
    if (!flags.allowPaid) {
      throw new flagsModule.LiveAdmissionError(
        'PAID_FLAG_REQUIRED',
        'Live evaluation requires the explicit --allow-paid opt-in',
      );
    }
  } catch (error) {
    const admission = error instanceof flagsModule.LiveAdmissionError;
    return failure(
      admission ? 'budget_stopped' : 'software_error',
      admission ? 4 : 2,
      error?.code ?? 'ADMISSION_INVALID',
      error instanceof Error ? error.message : String(error),
    );
  }

  // The human checklist is validated before any paid call so a malformed
  // review cannot cause spend and a completed review is never invented.
  let humanReview;
  try {
    humanReview = humanReviewFrom(
      flags.humanReviewPath,
      splitCases,
      contracts.EvaluationHumanReviewSchema,
    );
  } catch (error) {
    return failure(
      'software_error',
      2,
      'HUMAN_REVIEW_INVALID',
      error instanceof Error ? error.message : String(error),
    );
  }

  const db = await import('@nexus/db/connection');
  const ledgerModule = await import('@nexus/db/repositories/model-calls');
  const validationModule = await import('@nexus/db/repositories/model-config-validations');
  const evaluationsStoreModule = await import('@nexus/db/repositories/evaluations');
  const workerPool = db.createNexusPool('worker', process.env);
  const workerDb = db.createNexusDb(workerPool);
  const ledger = ledgerModule.createModelCallLedger(workerDb);
  const validations = validationModule.createModelConfigValidationStore(workerDb);
  let sandboxId;
  let activeValidation;
  try {
    const runtime = validationModule.createRuntimeCapabilitiesStore(workerDb);
    const sandbox = await runtime.activeSandbox();
    if (!sandbox) {
      throw new flagsModule.LiveAdmissionError(
        'ACTIVE_VALIDATION_REQUIRED',
        'No active sandbox is available for the live evaluation',
      );
    }
    sandboxId = sandbox.id;
    activeValidation = await validations.activeForSandbox(sandboxId);
  } catch (error) {
    await workerPool.end();
    return failure(
      'budget_stopped',
      4,
      error?.code ?? 'ADMISSION_INVALID',
      error instanceof Error ? error.message : String(error),
    );
  }
  let admission;
  try {
    admission = flagsModule.assertLiveAdmission({
      flags,
      environment: {
        keyPresent:
          typeof process.env['OPENROUTER_API_KEY'] === 'string' &&
          process.env['OPENROUTER_API_KEY'] !== '',
        privacyZdrOnly: activeValidation?.privacyZdrOnly === true,
        activeValidation: activeValidation
          ? {
              status: activeValidation.status,
              keyConfigured: activeValidation.keyConfigured,
              expiresAt: activeValidation.expiresAt,
            }
          : null,
        priceSnapshot: {
          revision: pricing.revision,
          expiresAt: pricing.expiresAt,
        },
        pricedModels: Object.keys(pricing.models),
      },
      datasetVersion: loaded.dataset.version,
      split: flags.split,
      cases: splitCases,
      configs: resolved.configs.map((entry) => entry.id),
      configModels: resolved.configs.flatMap((entry) => [
        entry.config.chatModel,
        entry.config.judgeModel,
      ]),
    });
  } catch (error) {
    await workerPool.end();
    return failure(
      'budget_stopped',
      4,
      error?.code ?? 'ADMISSION_INVALID',
      error instanceof Error ? error.message : String(error),
    );
  }

  const invocationId = randomUUID();
  let budget;
  try {
    budget = await flagsModule.createLiveEvaluationBudget(ledger, {
      sandboxId,
      runId: invocationId,
      maxUsdMicrousd: admission.maxUsdMicrousd,
      configIds: resolved.configs.map((entry) => entry.id),
      maxDepth: limits.maxAccountDepth,
    });
  } catch (error) {
    await workerPool.end();
    return failure(
      'budget_stopped',
      4,
      error?.reason ?? 'BUDGET_INIT_FAILED',
      error instanceof Error ? error.message : String(error),
    );
  }

  const highestPrice = resolved.configs
    .flatMap((entry) => [entry.config.chatModel, entry.config.judgeModel])
    .reduce(
      (best, model) => {
        const price = pricing.models[model];
        return {
          input: Math.max(best.input, Number(price.inputUsdPerMillion)),
          output: Math.max(best.output, Number(price.outputUsdPerMillion)),
        };
      },
      { input: 0, output: 0 },
    );

  const outputRoot = path.join(
    root,
    'test-results/evaluations/live',
    `${loaded.dataset.version}-${flags.split}`,
  );
  fs.mkdirSync(outputRoot, { recursive: true });

  const runs = [];
  let maxExitCode = 0;
  for (const entry of resolved.configs) {
    const modelConfig = buildModelConfig({
      snapshot: pricing,
      configFile,
      config: entry.config,
      configId: entry.id,
      pricingForModel: ai.pricingForModel,
    });
    const provider = new ai.OpenRouterClient({
      apiKey: process.env['OPENROUTER_API_KEY'],
      timeoutMs: 120_000,
      providerConstraint: pricing.providerConstraint,
      maxPromptPriceUsdPerMillion: String(highestPrice.input),
      maxCompletionPriceUsdPerMillion: String(highestPrice.output),
    });
    const gateway = new gatewayModule.SharedModelGateway({
      config: modelConfig,
      limits,
      ledger,
      replay: null,
      provider,
      caps: null,
    });
    let outcome;
    try {
      outcome = await comparisonModule.runLiveConfiguration({
        dataset: loaded.dataset,
        datasetHash: loaded.datasetHash,
        split: flags.split,
        rootDir: root,
        configFile,
        config: entry.config,
        configId: entry.id,
        maxUsdMicrousd: admission.maxUsdMicrousd,
        gateway,
        budgetAccountId: budget.configAccounts[entry.id],
        softwareRevision: softwareRevision(),
        humanReview: humanReview ?? null,
        environment: { node: process.version, platform: process.platform },
      });
    } catch (error) {
      await workerPool.end();
      const budgetStopped = error?.name === 'LiveEvaluationBudgetStop';
      return failure(
        budgetStopped ? 'budget_stopped' : 'software_error',
        budgetStopped ? 4 : 2,
        budgetStopped ? 'BUDGET_EXCEEDED' : 'LIVE_RUN_FAILED',
        error instanceof Error ? error.message : String(error),
      );
    }
    const configDirectory = path.join(outputRoot, entry.id);
    fs.mkdirSync(configDirectory, { recursive: true });
    fs.writeFileSync(
      path.join(configDirectory, 'results.jsonl'),
      runnerModule.serializeCaseResults(outcome.results),
      'utf8',
    );
    fs.writeFileSync(
      path.join(configDirectory, 'summary.json'),
      runnerModule.serializeSummary(outcome.summary),
      'utf8',
    );
    const reports = await loadModule(
      'packages/application/dist/evaluations/reports.js',
      'Evaluation report modules',
    );
    const report = reports.buildEvaluationReport({
      dataset: loaded.dataset,
      datasetHash: loaded.datasetHash,
      runId: invocationId,
      summary: outcome.summary,
      results: outcome.results,
      baseline: null,
    });
    fs.writeFileSync(
      path.join(configDirectory, 'report.md'),
      reports.renderEvaluationReportMarkdown(report),
      'utf8',
    );
    maxExitCode = Math.max(maxExitCode, outcome.summary.exitCode);
    runs.push({ configId: entry.id, ...outcome });
  }

  let persistence = { persisted: false, reason: 'NEXUS_EVALUATION_PERSIST is not 1' };
  if (process.env['NEXUS_EVALUATION_PERSIST'] === '1') {
    const apiPool = db.createNexusPool('api', process.env);
    try {
      const store = evaluationsStoreModule.createEvaluationStore(db.createNexusDb(apiPool));
      const stored = [];
      for (const run of runs) {
        const saved = await store.saveRun({
          sandboxId,
          summary: run.summary,
          results: run.results,
          runId: randomUUID(),
        });
        stored.push({ configId: run.configId, runId: saved.id });
      }
      persistence = { persisted: true, runs: stored };
    } catch (error) {
      persistence = {
        persisted: false,
        reason: error instanceof Error ? error.message : String(error),
      };
      maxExitCode = Math.max(maxExitCode, 2);
    } finally {
      await apiPool.end();
    }
  }
  await workerPool.end();

  let comparison = null;
  if (runs.length === 2) {
    try {
      comparisonModule.assertLiveComparisonCompatible(runs[0].summary, runs[1].summary);
      const baselineModule = await loadModule(
        'packages/application/dist/evaluations/baselines.js',
        'Evaluation baseline modules',
      );
      comparison = {
        runs: baselineModule.compareEvaluationRuns(
          {
            id: invocationId,
            summary: runs[1].summary,
            results: runs[1].results,
          },
          {
            id: invocationId,
            summary: runs[0].summary,
            results: runs[0].results,
          },
        ),
        judge: judgeModule.compareJudgeOutcomes(runs[0].judge, runs[1].judge),
      };
    } catch (error) {
      return failure(
        'software_error',
        2,
        'INCOMPATIBLE_COMPARISON',
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  const humanReviewStatus = humanReview?.status === 'completed' ? 'PASSED' : 'NOT RUN';
  const output = {
    dataset: loaded.dataset.version,
    split: flags.split,
    maxUsdMicrousd: admission.maxUsdMicrousd,
    configs: runs.map((run) => ({
      configId: run.configId,
      status: run.summary.status,
      exitCode: run.summary.exitCode,
      cases: run.summary.cases,
      cost: run.summary.cost,
      judge: run.summary.judge,
      humanReview: run.summary.humanReview,
    })),
    comparison,
    persistence,
    outputs: outputRoot,
    liveEmpiricalGate: humanReviewStatus,
  };
  console.log(JSON.stringify(output, null, 2));
  process.exitCode = maxExitCode;
}

try {
  await main();
} catch (error) {
  failure(
    'software_error',
    2,
    'LIVE_EVAL_FAILED',
    error instanceof Error ? error.message : String(error),
  );
}
