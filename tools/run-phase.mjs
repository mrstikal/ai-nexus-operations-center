import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  collectDependencyClosure,
  collectSuiteStageIds,
  collectUnitPaths,
  loadManifest,
  parseStageSpec,
  requireRegisteredChecks,
  validateArtifacts,
  validateRegisteredFiles,
  validateManifest,
} from './lib/phase.mjs';

// Set on the suite runners spawned by this gate after its own `build` step has passed, so each
// integration/E2E suite does not rebuild the unchanged workspace (about 45 s per suite).
export const PREBUILT_ENV = 'NEXUS_PHASE_PREBUILT';

const FIXED_STEPS = new Set(['lint', 'typecheck', 'build', 'unit']);

export function defaultCommandRunner(command, args, options) {
  const result = spawnSync(command, args, {
    cwd: options.rootDir,
    env: { ...process.env, ...(options.env ?? {}) },
    stdio: 'inherit',
  });
  if (result.error) {
    throw result.error;
  }
  return result.status ?? 1;
}

export function buildVerifyPlan({
  manifestPath = path.resolve('tools/phase-checks.json'),
  manifest = null,
  spec,
  rootDir = process.cwd(),
}) {
  const loaded = manifest ? validateManifest(manifest, manifestPath) : loadManifest(manifestPath);
  const selectedIds = parseStageSpec(spec, loaded.manifest.stages, loaded.idToIndex);
  requireRegisteredChecks(loaded.manifest, selectedIds);
  collectDependencyClosure(loaded.manifest, selectedIds);

  const positions = loaded.idToIndex;
  const throughIndex = Math.max(...selectedIds.map((id) => positions.get(id)));
  const unitPaths = collectUnitPaths(loaded.manifest, throughIndex);
  validateRegisteredFiles(rootDir, unitPaths, 'Cumulative unit test');

  const { integrationIds, e2eIds } = collectSuiteStageIds(loaded.manifest, selectedIds);
  for (const id of integrationIds) {
    const stage = loaded.manifest.stages[positions.get(id)];
    validateRegisteredFiles(rootDir, stage.integrationTests, `Integration suite ${id}`);
  }
  for (const id of e2eIds) {
    const stage = loaded.manifest.stages[positions.get(id)];
    validateRegisteredFiles(rootDir, stage.e2eTests, `E2E suite ${id}`);
  }

  const artifacts = [];
  for (const id of selectedIds) {
    for (const artifact of loaded.manifest.stages[positions.get(id)].artifacts) {
      if (!artifacts.some((candidate) => candidate.path === artifact.path)) {
        artifacts.push(artifact);
      }
    }
  }

  /** @type {Array<{ name: string, command: string, args: string[], env?: Record<string, string> }>} */
  const steps = [
    { name: 'lint', command: 'pnpm', args: ['lint'] },
    { name: 'typecheck', command: 'pnpm', args: ['typecheck'] },
    { name: 'build', command: 'pnpm', args: ['build'] },
  ];

  if (unitPaths.length > 0) {
    steps.push({
      name: 'unit',
      command: 'pnpm',
      args: ['exec', 'vitest', 'run', '--project', 'unit', ...unitPaths],
    });
  }
  const prebuilt = { [PREBUILT_ENV]: '1' };
  for (const id of integrationIds) {
    steps.push({
      name: `integration:${id}`,
      command: 'pnpm',
      args: ['test:integration', id],
      env: prebuilt,
    });
  }
  for (const id of e2eIds) {
    steps.push({ name: `e2e:${id}`, command: 'pnpm', args: ['test:e2e', id], env: prebuilt });
  }

  return {
    manifest: loaded.manifest,
    selectedIds,
    artifacts,
    unitPaths,
    integrationIds,
    e2eIds,
    steps,
  };
}

// `from` resumes a long gate at one suite step: lint, typecheck, build and the cumulative unit
// tests always run again, only the suite steps ordered before `from` are skipped. A resumed pass
// is not a single uninterrupted gate run and is reported as such.
export function selectSteps(steps, from) {
  if (!from) {
    return { run: steps, skipped: [] };
  }
  if (FIXED_STEPS.has(from)) {
    throw new Error(
      `--from ${from} is not a suite step; lint, typecheck, build and unit always run. Omit --from for a full run.`,
    );
  }
  const start = steps.findIndex((step) => step.name === from);
  if (start < 0) {
    const suites = steps.filter((step) => !FIXED_STEPS.has(step.name)).map((step) => step.name);
    throw new Error(
      `--from ${from} is not a step of this gate. Suite steps: ${suites.join(', ') || '(none)'}`,
    );
  }
  const run = [];
  const skipped = [];
  steps.forEach((step, index) => {
    if (FIXED_STEPS.has(step.name) || index >= start) {
      run.push(step);
    } else {
      skipped.push(step.name);
    }
  });
  return { run, skipped };
}

function formatSeconds(milliseconds) {
  return `${(milliseconds / 1000).toFixed(1)} s`;
}

export function verifyPhase({
  manifestPath = path.resolve('tools/phase-checks.json'),
  manifest = null,
  spec,
  rootDir = process.cwd(),
  runCommand = defaultCommandRunner,
  dryRun = false,
  from = /** @type {string | null} */ (null),
  log = console.log,
  now = Date.now,
}) {
  const plan = buildVerifyPlan({ manifestPath, manifest, spec, rootDir });
  const { run, skipped } = selectSteps(plan.steps, from);

  if (dryRun) {
    log(`Phase selection: ${plan.selectedIds.join(', ')}`);
    for (const artifact of plan.artifacts) {
      log(`artifact: ${artifact.path} (at least ${artifact.minBytes} bytes)`);
    }
    for (const name of skipped) {
      log(`skip: ${name} (before --from ${from})`);
    }
    for (const step of run) {
      log(`step: ${step.name} -> ${step.command} ${step.args.join(' ')}`);
    }
    return { code: 0, executed: [], skipped, timings: [], plan };
  }

  validateArtifacts(rootDir, plan.artifacts);

  if (skipped.length > 0) {
    log(`Resuming from ${from}: ${skipped.length} earlier suite step(s) are not run: ${skipped.join(', ')}`);
  }

  const executed = [];
  const timings = [];
  const gateStart = now();
  for (const [index, step] of run.entries()) {
    executed.push(step.name);
    const startedAt = now();
    log(
      `[${index + 1}/${run.length}] Running ${step.name}: ${step.command} ${step.args.join(' ')} (started ${new Date(startedAt).toISOString()})`,
    );
    const code = runCommand(step.command, step.args, {
      rootDir,
      step: step.name,
      env: step.env,
    });
    const elapsed = now() - startedAt;
    timings.push({ step: step.name, ms: elapsed, code });
    log(
      `[${index + 1}/${run.length}] ${step.name} ${code === 0 ? 'passed' : `failed with exit code ${code}`} in ${formatSeconds(elapsed)} (gate elapsed ${formatSeconds(now() - gateStart)})`,
    );
    if (code !== 0) {
      return { code, executed, skipped, timings, failedStep: step.name, plan };
    }
  }

  return { code: 0, executed, skipped, timings, plan };
}

function parseVerifyArgs(argv) {
  const args = [];
  let manifestPath = path.resolve('tools/phase-checks.json');
  let dryRun = false;
  let from = null;
  let separatorConsumed = false;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--' && !separatorConsumed) {
      separatorConsumed = true;
      continue;
    }
    if (argument === '--manifest') {
      const value = argv[index + 1];
      if (!value) {
        throw new Error('--manifest requires a path');
      }
      manifestPath = path.resolve(value);
      index += 1;
      continue;
    }
    if (argument === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (argument === '--from') {
      const value = argv[index + 1];
      if (!value) {
        throw new Error('--from requires a suite step name, for example integration:F36');
      }
      from = value;
      index += 1;
      continue;
    }
    args.push(argument);
  }

  if (args.length !== 1) {
    throw new Error(
      'Usage: pnpm verify:phase [--] <phase ID or Fx-Fy range> [--manifest path] [--dry-run] [--from <suite step>]',
    );
  }

  return { manifestPath, spec: args[0], dryRun, from };
}

function main() {
  try {
    const options = parseVerifyArgs(process.argv.slice(2));
    const result = verifyPhase(options);
    if (result.code !== 0) {
      console.error(`Phase verification failed in step ${result.failedStep ?? 'unknown'} with exit code ${result.code}`);
      if (result.failedStep && !FIXED_STEPS.has(result.failedStep)) {
        console.error(
          `After a fix, resume with: pnpm verify:phase ${options.spec} --from ${result.failedStep}`,
        );
      }
      process.exitCode = result.code;
      return;
    }
    if (options.dryRun) {
      console.log('Dry run: no step was executed.');
      return;
    }
    if (result.skipped.length > 0) {
      console.log(
        `Phase verification passed from ${options.from}; ${result.skipped.length} earlier suite step(s) were not run in this invocation, so this is not a single full gate run.`,
      );
      return;
    }
    console.log('Phase verification passed.');
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const modulePath = fileURLToPath(import.meta.url);

if (invokedPath === modulePath) {
  main();
}
