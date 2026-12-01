import { spawnSync } from 'node:child_process';
import os from 'node:os';

/**
 * F65 local performance baseline.
 *
 * The functions are imported by tests/e2e/f65-performance.spec.ts, which runs them inside the
 * isolated Playwright stack and, with NEXUS_F65_WRITE_BASELINE=1, writes
 * docs/evidence/F65/local-baseline.json. Normal runs measure and assert without rewriting the
 * committed artifact. The CLI entry can also be run manually against an already running stack:
 *
 *   node --experimental-strip-types tests/performance/local-baseline.ts \
 *     --base-url http://127.0.0.1:3000 --cookie "nexus_session=..."
 *
 * Measurements are local single-machine observations, not a scalability or production claim.
 */

export const READ_P95_TARGET_MS = 400;
export const REPLAY_A_TARGET_MS = 15_000;
export const CONTAINER_RAM_TARGET_BYTES = 8 * 1024 ** 3;

export const DEFAULT_READ_PATHS = [
  '/api/v1/cases?limit=25',
  '/api/v1/dashboard',
  '/api/v1/demo/scenarios',
  '/api/v1/sandbox',
  '/api/v1/knowledge',
] as const;

export interface LatencySummary {
  readonly samples: number;
  readonly errors: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs: number;
  readonly targetP95Ms: number;
  readonly passed: boolean;
  readonly warmup: number;
  readonly concurrency: number;
  readonly perPath: Record<string, { samples: number; p95Ms: number }>;
}

export function percentile(sortedValues: readonly number[], fraction: number): number {
  if (sortedValues.length === 0) {
    return 0;
  }
  const position = Math.ceil(fraction * sortedValues.length) - 1;
  return sortedValues[Math.min(Math.max(position, 0), sortedValues.length - 1)] ?? 0;
}

export async function measureReadLatency(options: {
  readonly fetchPath: (path: string) => Promise<number>;
  readonly paths?: readonly string[];
  readonly reads?: number;
  readonly warmup?: number;
  readonly concurrency?: number;
}): Promise<LatencySummary> {
  const paths = options.paths ?? DEFAULT_READ_PATHS;
  const reads = options.reads ?? 120;
  const warmup = options.warmup ?? 10;
  const concurrency = options.concurrency ?? 4;
  const samples: Array<{ path: string; ms: number; ok: boolean }> = [];

  const baseWarmup = Math.floor(warmup / concurrency);
  const extraWarmup = warmup % concurrency;
  await Promise.all(
    Array.from({ length: concurrency }, async (_unused, workerIndex) => {
      const workerWarmup = baseWarmup + (workerIndex < extraWarmup ? 1 : 0);
      for (let index = 0; index < workerWarmup; index += 1) {
        await options.fetchPath(paths[(workerIndex + index) % paths.length]!);
      }
    }),
  );

  const baseReads = Math.floor(reads / concurrency);
  const extraReads = reads % concurrency;
  await Promise.all(
    Array.from({ length: concurrency }, async (_unused, workerIndex) => {
      const workerReads = baseReads + (workerIndex < extraReads ? 1 : 0);
      for (let index = 0; index < workerReads; index += 1) {
        const path = paths[(workerIndex + index) % paths.length]!;
        const startedAt = performance.now();
        const ok = await options
          .fetchPath(path)
          .then((status) => status >= 200 && status < 400)
          .catch(() => false);
        samples.push({ path, ms: performance.now() - startedAt, ok });
      }
    }),
  );

  const durations = samples.map((sample) => sample.ms).sort((a, b) => a - b);
  const perPath: Record<string, { samples: number; p95Ms: number }> = {};
  for (const path of paths) {
    const values = samples
      .filter((sample) => sample.path === path)
      .map((sample) => sample.ms)
      .sort((a, b) => a - b);
    perPath[path] = { samples: values.length, p95Ms: round(percentile(values, 0.95)) };
  }
  const p95Ms = round(percentile(durations, 0.95));
  return {
    samples: samples.length,
    errors: samples.filter((sample) => !sample.ok).length,
    p50Ms: round(percentile(durations, 0.5)),
    p95Ms,
    maxMs: round(durations.at(-1) ?? 0),
    targetP95Ms: READ_P95_TARGET_MS,
    passed: p95Ms < READ_P95_TARGET_MS && samples.every((sample) => sample.ok),
    warmup,
    concurrency,
    perPath,
  };
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

export interface ContainerMemory {
  readonly available: boolean;
  readonly bytes: number;
  readonly containers: number;
  readonly names: readonly string[];
  readonly targetBytes: number;
  readonly passed: boolean;
}

function parseMemoryBytes(value: string): number {
  const match = /([\d.]+)\s*(B|KiB|MiB|GiB|kB|MB|GB)/.exec(value.trim());
  if (!match) {
    return 0;
  }
  const amount = Number(match[1]);
  const unit = match[2] ?? 'B';
  const factor: Record<string, number> = {
    B: 1,
    KiB: 1024,
    MiB: 1024 ** 2,
    GiB: 1024 ** 3,
    kB: 1000,
    MB: 1000 ** 2,
    GB: 1000 ** 3,
  };
  return Math.round(amount * (factor[unit] ?? 1));
}

/**
 * Sums the working set of containers labelled `nexus.owner=test` (the isolated E2E project).
 * A missing Docker CLI/stats result is reported as unavailable and NOT passed, never as a
 * vacuous zero-byte pass.
 */
export function readTestContainerMemory(): ContainerMemory {
  const ids = spawnSync(
    'docker',
    ['ps', '-q', '--filter', 'label=nexus.owner=test'],
    { encoding: 'utf8', timeout: 15_000 },
  );
  if (ids.error || ids.status !== 0 || ids.stdout.trim() === '') {
    return {
      available: false,
      bytes: 0,
      containers: 0,
      names: [],
      targetBytes: CONTAINER_RAM_TARGET_BYTES,
      passed: false,
    };
  }
  const list = ids.stdout.trim().split('\n');
  const stats = spawnSync(
    'docker',
    ['stats', '--no-stream', '--format', '{{.Name}}\t{{.MemUsage}}', ...list],
    { encoding: 'utf8', timeout: 30_000 },
  );
  if (stats.error || stats.status !== 0) {
    return {
      available: false,
      bytes: 0,
      containers: 0,
      names: [],
      targetBytes: CONTAINER_RAM_TARGET_BYTES,
      passed: false,
    };
  }
  let bytes = 0;
  const names: string[] = [];
  for (const line of stats.stdout.trim().split('\n')) {
    const [name, usage] = line.split('\t');
    if (!name || !usage) {
      continue;
    }
    names.push(name);
    bytes += parseMemoryBytes(usage.split('/')[0] ?? '0');
  }
  return {
    available: names.length > 0,
    bytes,
    containers: names.length,
    names,
    targetBytes: CONTAINER_RAM_TARGET_BYTES,
    passed: names.length > 0 && bytes > 0 && bytes < CONTAINER_RAM_TARGET_BYTES,
  };
}

export function environmentSummary(seedLabel: string): Record<string, unknown> {
  return {
    measuredAt: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
    cpuModel: os.cpus()[0]?.model ?? 'unknown',
    cpuCount: os.cpus().length,
    totalMemoryMiB: Math.round(os.totalmem() / 1024 ** 2),
    seed: seedLabel,
    note: 'Local single-machine baseline; not a scalability or production claim.',
  };
}

export async function measureReplayUntilWait(options: {
  readonly readStatus: () => Promise<string | null>;
  readonly targetStatus: string;
  readonly timeoutMs?: number;
  readonly pollMs?: number;
}): Promise<{ elapsedMs: number; status: string }> {
  const startedAt = performance.now();
  const timeoutMs = options.timeoutMs ?? REPLAY_A_TARGET_MS;
  const pollMs = options.pollMs ?? 100;
  const deadline = Date.now() + timeoutMs;
  let status: string | null = null;
  while (Date.now() < deadline) {
    status = await options.readStatus();
    if (status === options.targetStatus) {
      return { elapsedMs: round(performance.now() - startedAt), status };
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  throw new Error(
    `Replay A did not reach ${options.targetStatus} within ${timeoutMs} ms (last status: ${status ?? 'none'})`,
  );
}

function parseCli(argv: readonly string[]): {
  baseUrl: string;
  cookie: string;
  reads: number;
  concurrency: number;
} {
  let baseUrl = '';
  let cookie = '';
  let reads = 120;
  let concurrency = 4;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--base-url') {
      baseUrl = argv[index + 1] ?? '';
      index += 1;
    } else if (argument === '--cookie') {
      cookie = argv[index + 1] ?? '';
      index += 1;
    } else if (argument === '--reads') {
      reads = Number(argv[index + 1] ?? '120');
      index += 1;
    } else if (argument === '--concurrency') {
      concurrency = Number(argv[index + 1] ?? '4');
      index += 1;
    }
  }
  if (!baseUrl) {
    throw new Error(
      'Usage: local-baseline.ts --base-url <origin> [--cookie <session-cookie>] [--reads 120] [--concurrency 4]',
    );
  }
  return { baseUrl, cookie, reads, concurrency };
}

async function main(): Promise<void> {
  const options = parseCli(process.argv.slice(2));
  const summary = await measureReadLatency({
    reads: options.reads,
    concurrency: options.concurrency,
    fetchPath: async (requestPath) => {
      const response = await fetch(`${options.baseUrl}${requestPath}`, {
        headers: options.cookie ? { cookie: options.cookie } : {},
      });
      return response.status;
    },
  });
  console.log(
    JSON.stringify(
      { environment: environmentSummary('manual CLI run'), reads: summary },
      null,
      2,
    ),
  );
  if (!summary.passed) {
    process.exitCode = 1;
  }
}

const invokedPath = process.argv[1] ? new URL(`file://${process.argv[1]}`).pathname : '';
const modulePath = new URL(import.meta.url).pathname;

if (invokedPath === modulePath) {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
