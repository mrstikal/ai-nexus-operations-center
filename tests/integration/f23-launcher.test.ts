import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { blobAdmissionBytesFromEnv } from '@nexus/application/documents/admission';
import { FileBlobStore } from '@nexus/application/documents/blob-store';
import { DocumentIntakeService } from '@nexus/application/documents/upload';
import {
  DemoCatalog,
  DemoFixtureUnavailableError,
  DemoScenarioNotFoundError,
} from '@nexus/application/demo/catalog';
import {
  DemoLaunchConflictError,
  DemoLaunchIdempotencyMismatchError,
  DemoLaunchValidationError,
  DemoLauncher,
  type DemoStore,
} from '@nexus/application/demo/launcher';
import { IngressService } from '@nexus/application/ingress/service';
import {
  createSupplyTriggerMap,
  SUPPLY_WORKFLOW_NAME,
  SUPPLY_WORKFLOW_VERSION,
} from '@nexus/application/scenarios/supply/steps';
import {
  WorkflowDefinitionRegistry,
  type WorkflowDefinition,
} from '@nexus/application/workflows/definitions';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createDemoStore } from '@nexus/db/repositories/demo';
import { createDocumentStore } from '@nexus/db/repositories/documents';
import { createIngressStore } from '@nexus/db/repositories/ingress';
import { createWorkflowJournal } from '@nexus/db/repositories/workflows';

const { Client: PgClient } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:integration F23`);
  }
  return value;
}

function pgConfig(user: string, password: string) {
  return {
    host: requiredEnv('NEXUS_TEST_PG_HOST'),
    port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
    database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    user,
    password,
    application_name: 'f23-launcher-test',
    connectionTimeoutMillis: 5000,
  };
}

function runtimeEnv(role: 'api' | 'worker'): NodeJS.ProcessEnv {
  const prefix = role === 'api' ? 'NEXUS_TEST_NEXUS_API' : 'NEXUS_TEST_NEXUS_WORKER';
  return {
    ...process.env,
    NEXUS_DB_HOST: requiredEnv('NEXUS_TEST_PG_HOST'),
    NEXUS_DB_PORT: requiredEnv('NEXUS_TEST_PG_PORT'),
    NEXUS_DB_NAME: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    [`NEXUS_${role.toUpperCase()}_DB_USER`]: requiredEnv(`${prefix}_USER`),
    [`NEXUS_${role.toUpperCase()}_DB_PASSWORD`]: requiredEnv(`${prefix}_PASSWORD`),
  };
}

let superuser: Client;
let apiPool: ReturnType<typeof createNexusPool>;
let workerPool: ReturnType<typeof createNexusPool>;
let blobRoot = '';
let catalog: DemoCatalog;
let launcher: DemoLauncher;
let demoStatusStore: DemoStore;
const scenarioId = 'a-supplier-delay';
const launchKey = randomUUID();
const actorId = randomUUID();
let launchedCaseId = '';
let launchedDocumentId = '';
let launchedEventId = '';

function launcherActor() {
  return { kind: 'human' as const, id: actorId, roles: ['operator' as const] };
}

async function scalar(sql: string, parameters: readonly unknown[] = []): Promise<number> {
  const result = await superuser.query<{ count: string }>(sql, [...parameters]);
  return Number(result.rows[0]?.count ?? '0');
}

beforeAll(async () => {
  superuser = new PgClient(
    pgConfig(requiredEnv('NEXUS_TEST_SUPERUSER_USER'), requiredEnv('NEXUS_TEST_SUPERUSER_PASSWORD')),
  );
  await superuser.connect();
  const migrator = new PgClient(
    pgConfig(
      requiredEnv('NEXUS_TEST_NEXUS_MIGRATOR_USER'),
      requiredEnv('NEXUS_TEST_NEXUS_MIGRATOR_PASSWORD'),
    ),
  );
  await migrator.connect();
  try {
    await applyMigrations(migrator, {
      schema: 'nexus',
      migrations: loadMigrations(path.join(root, 'packages/db/migrations')),
    });
  } finally {
    await migrator.end();
  }
  blobRoot = mkdtempSync(path.join(tmpdir(), 'nexus-f23-blobs-'));
  apiPool = createNexusPool('api', runtimeEnv('api'));
  workerPool = createNexusPool('worker', runtimeEnv('worker'));
  const apiDb = createNexusDb(apiPool);
  const blobs = new FileBlobStore({ root: blobRoot });
  catalog = await DemoCatalog.load(root);
  demoStatusStore = createDemoStore(apiDb);
  launcher = new DemoLauncher({
    catalog,
    store: demoStatusStore,
    documents: new DocumentIntakeService(createDocumentStore(apiDb), blobs, {
      blobAdmissionBytes: blobAdmissionBytesFromEnv(),
    }),
    ingress: new IngressService(createIngressStore(apiDb)),
    blobs,
  });
});

afterAll(async () => {
  await apiPool?.end();
  await workerPool?.end();
  await superuser?.end();
  if (blobRoot !== '') {
    rmSync(blobRoot, { recursive: true, force: true });
  }
});

describe('F23 demo launcher', () => {
  it('launches the correct fixture document and purchase-order target through ordinary services', async () => {
    const response = await launcher.launch({
      scenarioId,
      idempotencyKey: launchKey,
      actor: launcherActor(),
      requestId: randomUUID(),
      correlationId: randomUUID(),
    });
    expect(response.scenarioId).toBe(scenarioId);
    expect(response.deduplicated).toBe(false);
    expect(response.caseStatus).toBe('new');
    expect(response.runId).toBeNull();
    launchedCaseId = response.caseId;
    launchedDocumentId = response.documentId;
    launchedEventId = response.eventId;

    const scenario = catalog.find(scenarioId);
    expect(scenario.purchaseOrderReference).toBe('PO-2026-1001');
    expect(scenario.supplierName).toBe('Baltic Components OU');

    const document = await superuser.query<{
      case_id: string;
      version: number;
      blob_hash: string;
      media_type: string;
    }>(
      `SELECT document.case_id, document.version, version.sha256 AS blob_hash, version.media_type
       FROM nexus.documents AS document
       JOIN nexus.document_versions AS version
         ON version.sandbox_id = document.sandbox_id AND version.document_id = document.id
       WHERE document.sandbox_id = $1 AND document.id = $2`,
      [SANDBOX_ID, launchedDocumentId],
    );
    expect(document.rows).toHaveLength(1);
    expect(document.rows[0]?.case_id).toBe(launchedCaseId);
    expect(document.rows[0]?.version).toBe(2);
    expect(document.rows[0]?.blob_hash).toBe(scenario.sha256);
    expect(document.rows[0]?.media_type).toBe('text/plain');

    const job = await scalar(
      `SELECT count(*) FROM nexus.extraction_jobs AS job
       JOIN nexus.document_versions AS version
         ON version.sandbox_id = job.sandbox_id AND version.id = job.document_version_id
       WHERE job.sandbox_id = $1 AND version.document_id = $2 AND job.state = 'pending'`,
      [SANDBOX_ID, launchedDocumentId],
    );
    expect(job).toBe(1);

    const intakeAudit = await scalar(
      `SELECT count(*) FROM nexus.audit_events
       WHERE sandbox_id = $1 AND target_id = $2 AND action = 'case.intake'`,
      [SANDBOX_ID, launchedCaseId],
    );
    expect(intakeAudit).toBe(1);

    const outbox = await superuser.query<{ event_type: string; payload: { caseId?: string } }>(
      `SELECT event_type, payload FROM nexus.event_outbox
       WHERE sandbox_id = $1 AND id = $2`,
      [SANDBOX_ID, launchedEventId],
    );
    expect(outbox.rows[0]?.event_type).toBe('nexus.case.created.v1');
    expect(outbox.rows[0]?.payload.caseId).toBe(launchedCaseId);

    const launchRows = await scalar(
      `SELECT count(*) FROM nexus.demo_launches
       WHERE sandbox_id = $1 AND id = $2 AND scenario_id = $3`,
      [SANDBOX_ID, response.launchId, scenarioId],
    );
    expect(launchRows).toBe(1);
    const claims = await scalar(
      `SELECT count(*) FROM nexus.demo_launch_claims
       WHERE sandbox_id = $1 AND launch_id = $2`,
      [SANDBOX_ID, response.launchId],
    );
    expect(claims).toBe(1);

    const latest = await demoStatusStore.latestLaunches(SANDBOX_ID, [scenarioId]);
    expect(latest.get(scenarioId)?.launchId).toBe(response.launchId);
    expect(latest.get(scenarioId)?.runId).toBeNull();
  });

  it('deduplicates the same launch key and blocks conflicting reuse of the mutable PO fixture', async () => {
    const duplicate = await launcher.launch({
      scenarioId,
      idempotencyKey: launchKey,
      actor: launcherActor(),
      requestId: randomUUID(),
      correlationId: randomUUID(),
    });
    expect(duplicate.deduplicated).toBe(true);
    expect(duplicate.launchId).toBeTruthy();
    expect(duplicate.caseId).toBe(launchedCaseId);
    expect(duplicate.documentId).toBe(launchedDocumentId);
    expect(
      await scalar(`SELECT count(*) FROM nexus.cases WHERE sandbox_id = $1`, [SANDBOX_ID]),
    ).toBe(1);

    await expect(
      launcher.launch({
        scenarioId,
        idempotencyKey: randomUUID(),
        actor: launcherActor(),
        requestId: randomUUID(),
        correlationId: randomUUID(),
      }),
    ).rejects.toBeInstanceOf(DemoLaunchConflictError);
    expect(
      await scalar(`SELECT count(*) FROM nexus.cases WHERE sandbox_id = $1`, [SANDBOX_ID]),
    ).toBe(1);

    await expect(
      launcher.launch({
        scenarioId: 'a-supplier-delay-rhine',
        idempotencyKey: launchKey,
        actor: launcherActor(),
        requestId: randomUUID(),
        correlationId: randomUUID(),
      }),
    ).rejects.toBeInstanceOf(DemoLaunchIdempotencyMismatchError);
  });

  it('rejects unknown scenarios, non-launchable safety fixtures and malformed keys', async () => {
    await expect(
      launcher.launch({
        scenarioId: 'not-a-scenario',
        idempotencyKey: randomUUID(),
        actor: launcherActor(),
        requestId: randomUUID(),
        correlationId: randomUUID(),
      }),
    ).rejects.toBeInstanceOf(DemoScenarioNotFoundError);
    await expect(
      launcher.launch({
        scenarioId: 'forged-approval',
        idempotencyKey: randomUUID(),
        actor: launcherActor(),
        requestId: randomUUID(),
        correlationId: randomUUID(),
      }),
    ).rejects.toBeInstanceOf(DemoFixtureUnavailableError);
    await expect(
      launcher.launch({
        scenarioId,
        idempotencyKey: 'not-a-uuid',
        actor: launcherActor(),
        requestId: randomUUID(),
        correlationId: randomUUID(),
      }),
    ).rejects.toBeInstanceOf(DemoLaunchValidationError);
  });

  it('binds the launch trigger to the shared workflow journal without inference or execution', async () => {
    const outbox = await superuser.query<{ envelope: unknown }>(
      `SELECT jsonb_build_object(
         'eventId', id, 'eventType', event_type, 'schemaVersion', schema_version,
         'occurredAt', to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
         'sandboxId', sandbox_id, 'correlationId', correlation_id,
         'causationId', causation_id, 'producer', producer, 'payload', payload
       ) AS envelope
       FROM nexus.event_outbox WHERE id = $1`,
      [launchedEventId],
    );
    const envelope = outbox.rows[0]?.envelope;
    await superuser.query(
      `INSERT INTO nexus.event_inbox (
         id, sandbox_id, consumer_name, event_id, event_type, producer,
         correlation_id, causation_id, occurred_at, envelope, dispatch_state,
         attempt_count, next_attempt_at, received_at, updated_at
       ) VALUES ($1, $2, 'nexus.worker.events.v1', $3, 'nexus.case.created.v1',
                 'api', $4, NULL, clock_timestamp(), $5::jsonb, 'pending',
                 0, clock_timestamp(), clock_timestamp(), clock_timestamp())`,
      [randomUUID(), SANDBOX_ID, launchedEventId, randomUUID(), JSON.stringify(envelope)],
    );

    const definition: WorkflowDefinition = {
      name: SUPPLY_WORKFLOW_NAME,
      version: SUPPLY_WORKFLOW_VERSION,
      activeMsLimit: 300_000,
      deadlineMs: 3_600_000,
      policyRevision: 'northstar-v1',
      modelRevision: 'none',
      configRevision: 'f23-test',
      promptRevision: null,
      steps: [
        {
          key: 'validate_source',
          kind: 'pure',
          dependsOn: [],
          maxAttempts: 1,
          execute: async () => ({
            status: 'succeeded',
            output: { fixture: 'f23-launch' },
            evidenceRefs: [],
          }),
        },
      ],
    };
    const journal = createWorkflowJournal(createNexusDb(workerPool));
    const outcomes = await journal.schedulePendingInbox({
      triggerMap: createSupplyTriggerMap(),
      registry: new WorkflowDefinitionRegistry([definition]),
      limit: 5,
    });
    const scheduled = outcomes.find((outcome) => outcome.eventId === launchedEventId);
    expect(scheduled?.outcome).toBe('scheduled');
    expect(scheduled?.runId).not.toBeNull();

    const run = await superuser.query<{
      case_id: string;
      definition_name: string;
      definition_version: string;
      status: string;
      trigger_event_id: string;
    }>(
      `SELECT case_id, definition_name, definition_version, status, trigger_event_id
       FROM nexus.workflow_runs WHERE id = $1`,
      [scheduled?.runId],
    );
    expect(run.rows[0]).toMatchObject({
      case_id: launchedCaseId,
      definition_name: SUPPLY_WORKFLOW_NAME,
      definition_version: SUPPLY_WORKFLOW_VERSION,
      status: 'queued',
      trigger_event_id: launchedEventId,
    });

    expect(await scalar(`SELECT count(*) FROM nexus.model_calls`)).toBe(0);
    expect(await scalar(`SELECT count(*) FROM nexus.action_executions`)).toBe(0);
    expect(
      await scalar(`SELECT count(*) FROM nexus.workflow_steps WHERE status = 'succeeded'`),
    ).toBe(0);
  });
});
