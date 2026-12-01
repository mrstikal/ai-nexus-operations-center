import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import {
  CONTAINER_RAM_TARGET_BYTES,
  DEFAULT_READ_PATHS,
  READ_P95_TARGET_MS,
  REPLAY_A_TARGET_MS,
  environmentSummary,
  measureReadLatency,
  readTestContainerMemory,
} from '../performance/local-baseline.js';
import {
  F65_ROOT,
  F65_SANDBOX_ID,
  currentCsrfToken,
  prepareF65Environment,
  publishF65Policy,
  signInF65,
  startF65ReplayServices,
  type F65Environment,
  type F65ReplayServices,
} from '../helpers/f65.js';

let environment: F65Environment;
let services: F65ReplayServices;

test.describe.configure({ mode: 'serial', timeout: 300_000 });

test.beforeAll(async () => {
  environment = await prepareF65Environment({ enterprise: true });
  await publishF65Policy();
  services = await startF65ReplayServices();
});

test.afterAll(async () => {
  await services?.stop();
  await environment?.close();
});

test('measures replay A, read latency and container memory against the stated local targets', async ({
  page,
}) => {
  await signInF65(page, 'f65.operator');
  const csrfToken = await currentCsrfToken(page);

  const launchStartedAt = performance.now();
  const launched = await page.evaluate(
    async ({ csrf, sandboxId }) => {
      const response = await fetch('/api/v1/demo/scenarios/a-supplier-delay/launch', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          'idempotency-key': crypto.randomUUID(),
          'x-correlation-id': crypto.randomUUID(),
        },
        body: JSON.stringify({}),
      });
      const body = (await response.json()) as { caseId?: string; runId?: string };
      return { status: response.status, caseId: body.caseId, runId: body.runId, sandboxId };
    },
    { csrf: csrfToken, sandboxId: F65_SANDBOX_ID },
  );
  expect(launched.status, JSON.stringify(launched)).toBe(201);
  expect(typeof launched.caseId).toBe('string');

  const caseId = launched.caseId as string;
  let replayStatus: string | null = null;
  const replayDeadline = Date.now() + 60_000;
  while (Date.now() < replayDeadline) {
    replayStatus = await environment.runStatusForCase(caseId);
    if (replayStatus === 'waiting_approval') {
      break;
    }
    if (replayStatus === 'failed' || replayStatus === 'blocked') {
      throw new Error(`Replay A ended in ${replayStatus} before the approval wait`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const replayElapsedMs = Math.round(performance.now() - launchStartedAt);
  expect(replayStatus, 'replay A reaches the human approval wait').toBe('waiting_approval');
  expect(replayElapsedMs, 'replay A under 15 s excluding human waits').toBeLessThan(
    REPLAY_A_TARGET_MS,
  );

  const reads = await measureReadLatency({
    reads: 120,
    warmup: 10,
    paths: DEFAULT_READ_PATHS,
    fetchPath: async (requestPath) => {
      const response = await page.request.get(requestPath);
      return response.status();
    },
  });
  expect(reads.errors, 'read requests without errors').toBe(0);
  expect(reads.samples).toBe(120);
  expect(reads.p95Ms, 'read p95 under 400 ms').toBeLessThan(READ_P95_TARGET_MS);

  const memory = readTestContainerMemory();
  expect(memory.available, 'Docker container memory measurement is available').toBe(true);
  expect(memory.containers, 'at least one test container is measured').toBeGreaterThan(0);
  expect(memory.bytes, 'a non-zero container working set is measured').toBeGreaterThan(0);
  expect(memory.bytes, 'test containers under 8 GiB working set').toBeLessThan(
    CONTAINER_RAM_TARGET_BYTES,
  );

  const queryPlans = [];
  for (const query of [
    {
      label: 'cases list (sandbox, newest first)',
      sql: `SELECT id, status FROM nexus.cases
            WHERE sandbox_id = $1 ORDER BY created_at DESC, id DESC LIMIT 25`,
    },
    {
      label: 'knowledge catalog (sandbox, newest first)',
      sql: `SELECT id FROM nexus.knowledge_documents
            WHERE sandbox_id = $1 ORDER BY created_at DESC, id DESC LIMIT 25`,
    },
    {
      label: 'action proposals (sandbox, newest first)',
      sql: `SELECT id FROM nexus.action_proposals
            WHERE sandbox_id = $1 ORDER BY created_at DESC LIMIT 25`,
    },
  ] as const) {
    await environment.superuser.query('BEGIN');
    await environment.superuser.query('SET LOCAL enable_seqscan = off');
    const explained = await environment.superuser.query(
      `EXPLAIN (FORMAT JSON) ${query.sql}`,
      [F65_SANDBOX_ID],
    );
    await environment.superuser.query('ROLLBACK');
    const plan = (explained.rows[0]?.['QUERY PLAN'] as Array<{ Plan?: Record<string, unknown> }>)[0]
      ?.Plan ?? {};
    const flatten = (node: Record<string, unknown>): Record<string, unknown>[] => [
      node,
      ...((node['Plans'] as Record<string, unknown>[] | undefined) ?? []).flatMap(flatten),
    ];
    const nodes = flatten(plan);
    const indexNode = nodes.find((node) => typeof node['Index Name'] === 'string');
    queryPlans.push({
      label: query.label,
      nodeType: plan['Node Type'] ?? null,
      indexName: indexNode?.['Index Name'] ?? null,
      indexNodeType: indexNode?.['Node Type'] ?? null,
      relation: indexNode?.['Relation Name'] ?? null,
      totalCost: plan['Total Cost'] ?? null,
    });
  }
  for (const plan of queryPlans) {
    expect(plan.indexName, `${plan.label} uses a scoped index`).not.toBeNull();
  }

  const report = {
    environment: environmentSummary('F07 company seed + F34/F42 knowledge fixtures; replay A launch'),
    replayA: {
      scenarioId: 'a-supplier-delay',
      caseId,
      runId: launched.runId ?? null,
      targetMs: REPLAY_A_TARGET_MS,
      elapsedMs: replayElapsedMs,
      finalStatus: replayStatus,
      passed: replayElapsedMs < REPLAY_A_TARGET_MS,
    },
    reads,
    queryPlans,
    containerMemory: {
      available: memory.available,
      bytes: memory.bytes,
      containers: memory.containers,
      names: memory.names,
      targetBytes: memory.targetBytes,
      passed: memory.passed,
    },
    limitations: [
      'Single local machine; p50/p95 are local observations, not a scalability claim.',
      'Read concurrency is four HTTP clients sharing one operator session, an approximation of four concurrent operators; per-user session overhead is not reproduced.',
      'AI latency/cost is not measured; this run is replay-only and makes no live model call.',
      'Container memory is the Docker working set of the isolated test project, not a host steady-state profile.',
    ],
  };
  if (process.env['NEXUS_F65_WRITE_BASELINE'] === '1') {
    const evidenceDirectory = path.join(F65_ROOT, 'docs/evidence/F65');
    mkdirSync(evidenceDirectory, { recursive: true });
    writeFileSync(
      path.join(evidenceDirectory, 'local-baseline.json'),
      `${JSON.stringify(report, null, 2)}\n`,
    );
  }
});
