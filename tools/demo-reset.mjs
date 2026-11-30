#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

const USAGE =
  'Usage: pnpm demo:reset -- --confirm-local [--reason "text"] [--wait-seconds 120]';

function parseArgs(argv) {
  const options = {
    confirmLocal: false,
    reason: 'Local demo sandbox reset',
    waitSeconds: 120,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--') {
      continue;
    }
    if (argument === '--confirm-local') {
      options.confirmLocal = true;
      continue;
    }
    if (argument === '--reason') {
      const value = argv[index + 1];
      if (!value) {
        throw new Error('--reason requires a value');
      }
      options.reason = value;
      index += 1;
      continue;
    }
    if (argument === '--wait-seconds') {
      const value = Number(argv[index + 1]);
      if (!Number.isInteger(value) || value < 1 || value > 600) {
        throw new Error('--wait-seconds must be an integer between 1 and 600');
      }
      options.waitSeconds = value;
      index += 1;
      continue;
    }
    if (argument === '--help' || argument === '-h') {
      options.help = true;
      continue;
    }
    throw new Error(`Unknown argument ${argument}`);
  }
  return options;
}

function loadEnv() {
  try {
    process.loadEnvFile(path.join(root, '.env'));
  } catch {
    // A shell-provided environment is also valid.
  }
}

function assertLocal(environment) {
  const host = environment['NEXUS_DB_HOST'] ?? '127.0.0.1';
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
    throw new Error(
      `Refusing a non-local reset: NEXUS_DB_HOST=${host} is not a loopback host`,
    );
  }
  if (environment['NODE_ENV'] === 'production') {
    throw new Error('Refusing a reset with NODE_ENV=production');
  }
  if (environment['NEXUS_OWNER'] !== undefined && environment['NEXUS_OWNER'] !== 'local') {
    throw new Error(
      `Refusing a reset for NEXUS_OWNER=${environment['NEXUS_OWNER']}`,
    );
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  if (!options.confirmLocal) {
    throw new Error(
      'Refusing to reset without --confirm-local. This command never deletes volumes or drops databases.',
    );
  }
  loadEnv();
  assertLocal(process.env);

  const { DemoResetService } = await import('@nexus/application/demo/reset');
  const { createSandboxResetStore } = await import(
    '@nexus/db/repositories/sandbox-reset'
  );
  const { createNexusDb, createNexusPool } = await import('@nexus/db/connection');

  const pool = createNexusPool('worker');
  try {
    const store = createSandboxResetStore(createNexusDb(pool));
    const service = new DemoResetService(store);
    const reset = await service.request({
      idempotencyKey: randomUUID(),
      requestedBy: 'demo-reset-cli',
      reason: options.reason,
    });
    console.log(
      `Sandbox reset ${reset.id} requested (source ${reset.sourceSandboxId}). The worker owns the lifecycle token and runs the saga.`,
    );
    const deadline = Date.now() + options.waitSeconds * 1000;
    let current = reset;
    while (current.state !== 'completed' && current.state !== 'failed') {
      if (Date.now() > deadline) {
        console.log(
          `Reset is still ${current.state} at step ${current.step}; the worker will resume it from the persisted record.`,
        );
        return 2;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
      current = await service.get(reset.id);
      console.log(`state=${current.state} step=${current.step} steps=${current.steps.length}`);
      if (current.state === 'blocked') {
        console.log(
          `Reset is blocked (${current.failureCode ?? 'unknown'}): ${current.failureDetail ?? ''}`,
        );
        return 2;
      }
    }
    if (current.state === 'completed') {
      console.log(
        `Reset completed: active sandbox ${current.targetSandboxId}; old ${current.sourceSandboxId} is retired and read-only.`,
      );
      return 0;
    }
    console.log(`Reset failed: ${current.failureDetail ?? 'unknown error'}`);
    return 1;
  } finally {
    await pool.end();
  }
}

try {
  const code = await main();
  process.exitCode = code;
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
