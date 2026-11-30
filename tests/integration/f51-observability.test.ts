import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createNexusDb } from '@nexus/db/connection';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createAdminFailureStore } from '@nexus/db/repositories/admin-failures';
import { MetricsRegistry, MetricError } from '@nexus/observability/metrics';
import {
  contextForEvent,
  formatTraceparent,
  parseTraceparent,
} from '@nexus/observability/propagation';
import { sanitizeTraceData } from '@nexus/observability/trace';
import {
  TelemetryRuntime,
  telemetryConfigFromEnv,
  otlpTracePayload,
} from '@nexus/observability/otel';

const { Client: PgClient } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const CANARY = 'f51-canary-secret-value-must-not-export';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run through pnpm test:integration F51`);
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
  const apiPool = new Pool({
    host: requiredEnv('NEXUS_TEST_PG_HOST'),
    port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
    database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    user: requiredEnv('NEXUS_TEST_NEXUS_API_USER'),
    password: requiredEnv('NEXUS_TEST_NEXUS_API_PASSWORD'),
    max: 2,
  });
  apiDb = createNexusDb(apiPool);
}, 120_000);

afterAll(async () => {
  await apiClient?.end();
  await superuser?.end();
});

beforeEach(async () => {
  await superuser.query(
    `TRUNCATE TABLE nexus.dead_letters, nexus.event_inbox, nexus.action_execution_attempts,
       nexus.action_executions, nexus.action_revisions, nexus.action_proposals,
       nexus.cases, nexus.audit_events, nexus.sequence_counters
     CASCADE`,
  );
});

describe('F51 trace propagation and bounded telemetry', () => {
  it('links intake, publish, consume, tool, model and simulator spans in one trace', async () => {
    const bodies: string[] = [];
    const runtime = new TelemetryRuntime(
      {
        enabled: true,
        serviceName: 'nexus-api',
        endpoint: 'http://127.0.0.1:4318',
        timeoutMs: 500,
        maxQueue: 64,
        sampleRatio: 1,
      },
      {
        now: (() => {
          let value = 1_000;
          return () => (value += 10);
        })(),
        transport: async (_url, body) => {
          bodies.push(body);
        },
      },
    );
    const intake = runtime.startSpan('api.intake', null, {
      intakeId: 'intake-1',
      correlationId: 'corr-1',
    });
    const publish = runtime.startSpan('outbox.publish', intake.context, {
      publishId: 'publish-1',
    });
    const consume = runtime.startSpan('worker.consume', publish.context, {
      consumeId: 'consume-1',
    });
    const tool = runtime.startSpan('tool.call', consume.context, { toolId: 'tool-1' });
    const model = runtime.startSpan('model.call', tool.context, { modelId: 'model-1' });
    const simulator = runtime.startSpan('simulator.command', model.context, {
      simulatorId: 'simulator-1',
    });
    simulator.end();
    model.end();
    tool.end();
    consume.end();
    publish.end();
    intake.end();
    await runtime.flush();

    expect(bodies).toHaveLength(1);
    const payload = JSON.parse(bodies[0]!) as {
      resourceSpans: Array<{
        scopeSpans: Array<{
          spans: Array<{
            traceId: string;
            spanId: string;
            parentSpanId?: string;
            name: string;
            attributes: Array<{ key: string; value: Record<string, unknown> }>;
          }>;
        }>;
      }>;
    };
    const spans = payload.resourceSpans[0]!.scopeSpans[0]!.spans;
    expect(spans).toHaveLength(6);
    const traceId = spans[0]!.traceId;
    expect(new Set(spans.map((span) => span.traceId))).toEqual(new Set([traceId]));
    const byName = new Map(spans.map((span) => [span.name, span]));
    const chain: ReadonlyArray<readonly [string, string | null]> = [
      ['api.intake', null],
      ['outbox.publish', 'api.intake'],
      ['worker.consume', 'outbox.publish'],
      ['tool.call', 'worker.consume'],
      ['model.call', 'tool.call'],
      ['simulator.command', 'model.call'],
    ];
    for (const [name, parentName] of chain) {
      const span = byName.get(name);
      expect(span).toBeDefined();
      expect(span!.parentSpanId).toBe(
        parentName === null ? undefined : byName.get(parentName)!.spanId,
      );
    }
    const attributeKeys = spans.flatMap((span) => span.attributes.map((entry) => entry.key));
    for (const expected of [
      'intakeId',
      'publishId',
      'consumeId',
      'toolId',
      'modelId',
      'simulatorId',
    ]) {
      expect(attributeKeys).toContain(expected);
    }
    expect(JSON.stringify(payload)).not.toContain(CANARY);
    expect(runtime.dropped).toBe(0);
  });

  it('parses and formats W3C context and derives a stable event trace', () => {
    const context = parseTraceparent(`00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`);
    expect(context).not.toBeNull();
    expect(formatTraceparent(context!)).toBe(
      `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`,
    );
    expect(parseTraceparent(`00-${'0'.repeat(32)}-${'b'.repeat(16)}-01`)).toBeNull();
    expect(parseTraceparent('bogus')).toBeNull();
    const eventId = 'f5100000-0000-4000-8000-000000000001';
    const first = contextForEvent(eventId, 'c'.repeat(16));
    const second = contextForEvent(eventId, 'c'.repeat(16));
    expect(first?.traceId).toBe(second?.traceId);
    expect(first?.traceId).toHaveLength(32);
  });

  it('bounds the export queue and resolves a slow or failing exporter quickly', async () => {
    const runtime = new TelemetryRuntime(
      {
        enabled: true,
        serviceName: 'nexus-api',
        endpoint: 'http://127.0.0.1:4318',
        timeoutMs: 50,
        maxQueue: 4,
        sampleRatio: 1,
      },
      {
        transport: (_url, _body, signal) =>
          new Promise<void>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('timeout')));
          }),
      },
    );
    for (let index = 0; index < 20; index += 1) {
      const span = runtime.startSpan('http.request', null, { httpMethod: 'GET' });
      span.end({ httpStatus: 200 });
    }
    expect(runtime.buffered).toBeLessThanOrEqual(4);
    const started = Date.now();
    await runtime.flush();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(runtime.dropped).toBeGreaterThan(0);
    expect(runtime.buffered).toBe(0);
  });

  it('rejects secrets outside the attribute allowlist and keeps metric cardinality bounded', () => {
    const runtime = new TelemetryRuntime(telemetryConfigFromEnv({}, { serviceName: 'nexus-api' }));
    expect(runtime.enabled).toBe(false);
    expect(() => sanitizeTraceData({ prompt: CANARY })).toThrowError(/allowlisted/);
    expect(() => sanitizeTraceData({ address: CANARY })).toThrowError(/allowlisted/);

    const metrics = new MetricsRegistry(2);
    metrics.increment('nexus.model.calls.total', { role: 'analyse', mode: 'replay' });
    metrics.increment('nexus.model.calls.total', { role: 'verify', mode: 'replay' });
    metrics.increment('nexus.model.calls.total', { role: 'write', mode: 'replay' });
    expect(metrics.droppedSeries).toBe(1);
    expect(metrics.snapshot().length).toBeLessThanOrEqual(2);
    expect(() =>
      metrics.increment('nexus.model.calls.total', { role: 'case-123', mode: 'replay' }),
    ).not.toThrowError(MetricError);
    expect(() =>
      (metrics as unknown as {
        increment: (name: string, labels: Record<string, string>) => void;
      }).increment('nexus.model.calls.total', { caseId: 'case-123' }),
    ).toThrowError(MetricError);
    const allowed = new MetricsRegistry();
    allowed.increment('nexus.model.tokens.total', { kind: 'input' }, 10);
    allowed.observe('nexus.model.latency_ms', { role: 'analyse', mode: 'live' }, 120);
    const exported = otlpTracePayload('nexus-api', []);
    expect(JSON.stringify(exported)).not.toContain(CANARY);
  });
});

async function seedDeadLetter(): Promise<{
  deadLetterId: string;
  eventId: string;
  inboxId: string;
}> {
  const eventId = randomUUID();
  const inboxId = randomUUID();
  await superuser.query(
    `INSERT INTO nexus.event_inbox
       (id, sandbox_id, consumer_name, event_id, event_type, producer,
        correlation_id, causation_id, occurred_at, envelope, dispatch_state,
        attempt_count, next_attempt_at, received_at, updated_at)
     VALUES ($1, $2, 'nexus.worker.events.v1', $3, 'nexus.case.created.v1', 'api',
             'f51-correlation', NULL, clock_timestamp(), '{}'::jsonb, 'dead', 3,
             clock_timestamp(), clock_timestamp(), clock_timestamp())`,
    [inboxId, SANDBOX_ID, eventId],
  );
  const deadLetterId = randomUUID();
  await superuser.query(
    `INSERT INTO nexus.dead_letters
       (id, sandbox_id, consumer_name, event_id, event_type, exchange, routing_key,
        producer, message_id, body_sha256, body_bytes, reason_code, reason_detail, created_at)
     VALUES ($1, $2, 'nexus.worker.events.v1', $3, 'nexus.case.created.v1',
             'nexus.events', 'nexus.case.created.v1', 'api', $4, $5, 100,
             'SCHEMA_INVALID', 'deterministic poison payload', clock_timestamp())`,
    [deadLetterId, SANDBOX_ID, eventId, eventId, 'a'.repeat(64)],
  );
  return { deadLetterId, eventId, inboxId };
}

async function seedUnknownExecution(): Promise<string> {
  const caseId = randomUUID();
  const proposalId = randomUUID();
  const revisionId = randomUUID();
  const executionId = randomUUID();
  await superuser.query(
    `INSERT INTO nexus.cases
       (id, sandbox_id, title, summary, status, version, created_at, updated_at)
     VALUES ($1, $2, 'F51 unknown case', NULL, 'executing', 1,
             clock_timestamp(), clock_timestamp())`,
    [caseId, SANDBOX_ID],
  );
  await superuser.query(
    `INSERT INTO nexus.action_proposals
       (id, sandbox_id, case_id, current_revision_id, status, has_procurement,
        created_by_kind, created_by_id, version, created_at, updated_at)
     VALUES ($1, $2, $3, NULL, 'draft', false, 'workflow', 'f51', 1,
             clock_timestamp(), clock_timestamp())`,
    [proposalId, SANDBOX_ID, caseId],
  );
  await superuser.query(
    `INSERT INTO nexus.action_revisions
       (id, sandbox_id, proposal_id, revision_number, state, plan_hash, items,
        required_roles, aggregate_impact_minor, is_procurement, policy_revision,
        policy_content_hash, rationale, authored_by_kind, authored_by_id,
        authored_by_roles, expires_at, created_at, updated_at)
     VALUES ($1, $2, $3, 1, 'draft', $4, '[]'::jsonb, '[]'::jsonb, NULL, false,
             'f51-policy', $5, 'f51 test', 'workflow', 'f51', '[]'::jsonb,
             clock_timestamp() + interval '1 hour', clock_timestamp(), clock_timestamp())`,
    [revisionId, SANDBOX_ID, proposalId, 'b'.repeat(64), 'c'.repeat(64)],
  );
  await superuser.query(
    `INSERT INTO nexus.action_executions
       (id, sandbox_id, case_id, proposal_id, action_revision_id, item_id,
        command_kind, execution_key, plan_hash, item_hash, state,
        authorization_basis, policy_revision, policy_content_hash,
        committed_minor, receipt_key, receipt_id, result_entity_type,
        result_entity_id, result_entity_version, attempt_count,
        created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'enterprise.post_goods_receipt', 'f51-key',
             $7, $8, 'unknown', 'human', 'f51-policy', $9, NULL, NULL,
             NULL, NULL, NULL, NULL, 1, clock_timestamp(), clock_timestamp())`,
    [
      executionId,
      SANDBOX_ID,
      caseId,
      proposalId,
      revisionId,
      randomUUID(),
      'b'.repeat(64),
      'd'.repeat(64),
      'c'.repeat(64),
    ],
  );
  await superuser.query(
    `INSERT INTO nexus.action_execution_attempts
       (id, sandbox_id, execution_id, attempt_number, state, request_hash,
        execute_before, authorization_valid_until, error_code, receipt_key,
        started_at, finished_at, created_at)
     VALUES ($1, $2, $3, 1, 'unknown', $4, clock_timestamp() + interval '10 minutes',
             clock_timestamp() + interval '1 hour', 'TIMEOUT', NULL,
             clock_timestamp(), NULL, clock_timestamp())`,
    [randomUUID(), SANDBOX_ID, executionId, 'e'.repeat(64)],
  );
  return executionId;
}

describe('F51 failure inspection and safe retry', () => {
  const store = () => createAdminFailureStore(apiDb);
  const actor = { kind: 'human' as const, id: 'f51-admin', roles: ['admin', 'viewer'] };

  it('lists scoped dead letters and unknown executions with safe next actions', async () => {
    const { deadLetterId } = await seedDeadLetter();
    const executionId = await seedUnknownExecution();
    const failures = await store().list(SANDBOX_ID);
    const dead = failures.find((failure) => failure.id === deadLetterId);
    expect(dead).toMatchObject({
      kind: 'dead_letter',
      consumerName: 'nexus.worker.events.v1',
      reasonCode: 'SCHEMA_INVALID',
      retryable: true,
      nextAction: 'retry_event',
    });
    const unknown = failures.find((failure) => failure.id === executionId);
    expect(unknown).toMatchObject({
      kind: 'unknown_execution',
      commandKind: 'enterprise.post_goods_receipt',
      lastError: 'TIMEOUT',
      nextAction: 'receipt_reconciliation',
    });
    expect(await store().list(randomUUID())).toEqual([]);
  });

  it('retries the original inbox event and audits the admin action', async () => {
    const { deadLetterId, eventId, inboxId } = await seedDeadLetter();
    const outcome = await store().retryDeadLetter({
      sandboxId: SANDBOX_ID,
      failureId: deadLetterId,
      actor,
      requestId: 'f51-request',
      correlationId: 'f51-correlation',
    });
    expect(outcome).toEqual({ kind: 'retried', eventId });
    const inbox = await superuser.query(
      `SELECT dispatch_state, attempt_count FROM nexus.event_inbox WHERE id = $1`,
      [inboxId],
    );
    expect(inbox.rows[0]).toMatchObject({ dispatch_state: 'pending', attempt_count: 0 });
    const audit = await superuser.query(
      `SELECT action, target_type, target_id, outcome FROM nexus.audit_events
       WHERE sandbox_id = $1 AND target_id = $2`,
      [SANDBOX_ID, deadLetterId],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({
      action: 'admin.failure.retry',
      target_type: 'dead_letter',
      outcome: 'succeeded',
    });

    const second = await store().retryDeadLetter({
      sandboxId: SANDBOX_ID,
      failureId: deadLetterId,
      actor,
      requestId: 'f51-request-2',
      correlationId: 'f51-correlation',
    });
    expect(second).toEqual({ kind: 'already_retried', eventId });
  });

  it('keeps a poison repeat dead and never turns it into a success', async () => {
    const { deadLetterId, inboxId } = await seedDeadLetter();
    await store().retryDeadLetter({
      sandboxId: SANDBOX_ID,
      failureId: deadLetterId,
      actor,
      requestId: 'f51-poison-1',
      correlationId: 'f51-correlation',
    });
    // The consumer fails again on the same payload.
    await superuser.query(
      `UPDATE nexus.event_inbox
       SET dispatch_state = 'dead', attempt_count = attempt_count + 1, updated_at = clock_timestamp()
       WHERE id = $1`,
      [inboxId],
    );
    const failures = await store().list(SANDBOX_ID);
    const dead = failures.find((failure) => failure.id === deadLetterId);
    expect(dead).toMatchObject({ kind: 'dead_letter', retryable: true });
    const executions = await superuser.query(
      `SELECT count(*)::int AS total FROM nexus.action_executions WHERE state = 'succeeded'`,
    );
    expect(executions.rows[0]).toMatchObject({ total: 0 });
  });

  it('cannot force an unknown execution to succeeded', async () => {
    const executionId = await seedUnknownExecution();
    const outcome = await store().retryDeadLetter({
      sandboxId: SANDBOX_ID,
      failureId: executionId,
      actor,
      requestId: 'f51-unknown',
      correlationId: 'f51-correlation',
    });
    expect(outcome.kind).toBe('unknown_execution');
    const state = await superuser.query(
      `SELECT state FROM nexus.action_executions WHERE id = $1`,
      [executionId],
    );
    expect(state.rows[0]).toMatchObject({ state: 'unknown' });
  });

  it('keeps arbitrary inbox writes out of the ordinary API surface', async () => {
    const { inboxId } = await seedDeadLetter();
    await expect(
      apiClient.query(
        `INSERT INTO nexus.event_inbox
           (id, sandbox_id, consumer_name, event_id, event_type, producer, correlation_id,
            causation_id, occurred_at, envelope, dispatch_state, attempt_count,
            next_attempt_at, received_at, updated_at)
         VALUES ($1, $2, 'nexus.worker.events.v1', $3, 'nexus.case.created.v1', 'api',
                 'f51', NULL, clock_timestamp(), '{}'::jsonb, 'pending', 0,
                 clock_timestamp(), clock_timestamp(), clock_timestamp())`,
        [randomUUID(), SANDBOX_ID, randomUUID()],
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      apiClient.query(`DELETE FROM nexus.dead_letters WHERE sandbox_id = $1`, [SANDBOX_ID]),
    ).rejects.toMatchObject({ code: '42501' });
    // The API role may explain retryability but cannot rewrite delivery state
    // directly; only the narrow validated function may reset one dead row.
    await expect(
      apiClient.query(
        `UPDATE nexus.event_inbox SET dispatch_state = 'processed' WHERE id = $1`,
        [inboxId],
      ),
    ).rejects.toMatchObject({ code: '42501' });
    const readable = await apiClient.query(
      `SELECT dispatch_state FROM nexus.event_inbox WHERE id = $1`,
      [inboxId],
    );
    expect(readable.rows[0]).toMatchObject({ dispatch_state: 'dead' });
    const wrongFunctionCall = await apiClient.query(
      `SELECT nexus.f51_retry_dead_inbox($1, $2, $3) AS retried`,
      [randomUUID(), 'nexus.worker.events.v1', randomUUID()],
    );
    expect(wrongFunctionCall.rows[0]).toMatchObject({ retried: false });
  });
});
