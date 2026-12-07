import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { RoleSchema, type Role } from '@nexus/contracts';
import { createFilePolicySource } from '@nexus/application/actions/policy-source';
import { hashPassword } from '@nexus/application/identity/passwords';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { createIdentityUser } from '@nexus/db/repositories/identity';
import {
  F65_PASSWORD,
  F65_ROOT,
  F65_WEB_ORIGIN,
  prepareF65Environment,
  requiredF65Env,
  signInF65,
  type F65Environment,
} from './f65.js';

export const TOUR_PASSWORD = F65_PASSWORD;
export const TOUR_WEB_ORIGIN = F65_WEB_ORIGIN;
export const TOUR_SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
export const TOUR_VIEWER = {
  username: 'f77.viewer',
  displayName: 'F77 Viewer',
  roles: ['viewer'],
} as const;

interface FixtureUser {
  readonly username: string;
  readonly displayName: string;
  readonly roles: readonly string[];
}

export interface TourEnvironment extends F65Environment {
  readonly operator: string;
  readonly ops: string;
  readonly finance: string;
  readonly viewer: string;
  seedCustomerCase(): Promise<string>;
  seedCaseWithRun(input: {
    readonly caseId: string;
    readonly caseTitle: string;
    readonly caseStatus: 'investigating' | 'needs_approval' | 'needs_input';
    readonly runId: string;
    readonly definitionName: 'supply-v1' | 'customer-v1';
    readonly runStatus: 'running' | 'waiting_input';
  }): Promise<void>;
  insertProposal(input: {
    readonly caseId: string;
    readonly proposalId: string;
    readonly revisionId: string;
    readonly requiredRoles: readonly Role[];
    readonly status?: 'pending_approval' | 'approved' | 'rejected' | 'expired' | 'superseded';
    readonly revisionState?:
      | 'pending_approval'
      | 'approved'
      | 'rejected'
      | 'expired'
      | 'superseded';
    readonly expiresAt?: string;
  }): Promise<{ itemId: string }>;
  insertExecutionReceipt(input: {
    readonly caseId: string;
    readonly proposalId: string;
    readonly revisionId: string;
    readonly itemId: string;
    readonly commandKind?: string;
  }): Promise<{ executionId: string; receiptId: string }>;
  seedDocument(input: {
    readonly caseId: string;
    readonly filename?: string;
  }): Promise<{ documentId: string; versionId: string }>;
}

export interface TourReplayServices {
  readonly simulatorBaseUrl: string;
  readonly extractorBaseUrl: string;
  stopWorker(): Promise<void>;
  startWorker(): Promise<void>;
  stop(): Promise<void>;
}

function fixtureUsers(): FixtureUser[] {
  const parsed = JSON.parse(
    readFileSync(path.join(F65_ROOT, 'fixtures/users/roles.json'), 'utf8'),
  ) as { users: FixtureUser[] };
  return parsed.users;
}

let policyFactsPromise: Promise<{ revision: string; contentHash: string }> | null = null;

function policyFacts(): Promise<{ revision: string; contentHash: string }> {
  policyFactsPromise ??= createFilePolicySource({ root: F65_ROOT })
    .load()
    .then((policy) => ({
      revision: policy.bundle.revision,
      contentHash: policy.contentHash,
    }));
  return policyFactsPromise;
}

async function seedUsers(): Promise<void> {
  const pool = createNexusPool('api', {
    NEXUS_DB_HOST: requiredF65Env('NEXUS_TEST_PG_HOST'),
    NEXUS_DB_PORT: requiredF65Env('NEXUS_TEST_PG_PORT'),
    NEXUS_DB_NAME: requiredF65Env('NEXUS_TEST_PG_DATABASE'),
    NEXUS_API_DB_USER: requiredF65Env('NEXUS_TEST_NEXUS_API_USER'),
    NEXUS_API_DB_PASSWORD: requiredF65Env('NEXUS_TEST_NEXUS_API_PASSWORD'),
  });
  try {
    const db = createNexusDb(pool);
    for (const user of [...fixtureUsers(), TOUR_VIEWER]) {
      const roles: Role[] = RoleSchema.array().parse(user.roles);
      await createIdentityUser(db, {
        username: user.username,
        displayName: user.displayName,
        roles,
        password: await hashPassword(TOUR_PASSWORD),
      });
    }
  } finally {
    await pool.end();
  }
}

/**
 * F77 browser fixture: the isolated F65 environment plus the three demo
 * fixture accounts, a viewer-only account and a customer-v1 case seeder.
 */
export async function prepareTourEnvironment(): Promise<TourEnvironment> {
  const environment = await prepareF65Environment({ enterprise: true });
  await seedUsers();
  return {
    ...environment,
    operator: 'operator',
    ops: 'ops.approver',
    finance: 'finance.admin',
    viewer: TOUR_VIEWER.username,
    async seedCustomerCase() {
      const caseId = 'f7700000-0000-4000-8000-000000000001';
      const inboxId = 'f7700000-0000-4000-8000-000000000002';
      const triggerId = 'f7700000-0000-4000-8000-000000000003';
      const runId = 'f7700000-0000-4000-8000-000000000004';
      await environment.superuser.query(
        `INSERT INTO nexus.cases (id, sandbox_id, title, summary, status, version,
           terminal_reason, created_at, updated_at)
         VALUES ($1, '00000000-0000-4000-8000-000000000001',
                 'F77 customer walkthrough case', NULL, 'needs_input', 1, NULL,
                 clock_timestamp(), clock_timestamp())
         ON CONFLICT (id) DO NOTHING`,
        [caseId],
      );
      await environment.superuser.query(
        `INSERT INTO nexus.event_inbox (id, sandbox_id, consumer_name, event_id,
           event_type, producer, correlation_id, occurred_at, envelope,
           dispatch_state, received_at, updated_at)
         VALUES ($1, '00000000-0000-4000-8000-000000000001',
                 'nexus.worker.events.v1', $2, 'nexus.case.created.v1', 'api',
                 'f77-e2e', clock_timestamp(), '{}'::jsonb, 'processed',
                 clock_timestamp(), clock_timestamp())
         ON CONFLICT (id) DO NOTHING`,
        [inboxId, triggerId],
      );
      await environment.superuser.query(
        `INSERT INTO nexus.workflow_runs (id, sandbox_id, case_id, inbox_id,
           trigger_event_id, trigger_event_type, definition_name,
           definition_version, status, ingress, ingress_hash, effective_at,
           wait_reason, policy_revision, model_revision, config_revision,
           prompt_revision, active_ms_limit, active_ms_used, deadline_at,
           created_at, updated_at)
         VALUES ($1, '00000000-0000-4000-8000-000000000001', $2, $3, $4,
                 'nexus.case.created.v1', 'customer-v1', 'v1', 'waiting_input',
                 '{}'::jsonb, $5, '2026-11-02T09:00:00Z',
                 '{"kind":"human_input","prompt":"Enter the exact customer request fields."}'::jsonb,
                 'northstar-v1', 'replay-v1', 'models-default-2026-11-26', 'v1',
                 300000, 300, clock_timestamp() + interval '1 day',
                 clock_timestamp(), clock_timestamp())
         ON CONFLICT (id) DO NOTHING`,
        [runId, caseId, inboxId, triggerId, 'a'.repeat(64)],
      );
      return caseId;
    },
    async seedCaseWithRun(input) {
      const inboxId = randomUUID();
      const triggerId = randomUUID();
      await environment.superuser.query(
        `INSERT INTO nexus.cases (id, sandbox_id, title, summary, status, version,
           terminal_reason, created_at, updated_at)
         VALUES ($1, $2, $3, NULL, $4, 1, NULL, clock_timestamp(), clock_timestamp())`,
        [input.caseId, TOUR_SANDBOX_ID, input.caseTitle, input.caseStatus],
      );
      await environment.superuser.query(
        `INSERT INTO nexus.event_inbox (id, sandbox_id, consumer_name, event_id,
           event_type, producer, correlation_id, occurred_at, envelope,
           dispatch_state, received_at, updated_at)
         VALUES ($1, $2, 'nexus.worker.events.v1', $3, 'nexus.case.created.v1', 'api',
                 'f77-e2e', clock_timestamp(), '{}'::jsonb, 'processed',
                 clock_timestamp(), clock_timestamp())`,
        [inboxId, TOUR_SANDBOX_ID, triggerId],
      );
      const waitReason =
        input.runStatus === 'waiting_input'
          ? JSON.stringify({
              kind: 'human_input',
              prompt: 'Enter the exact customer request fields.',
            })
          : null;
      await environment.superuser.query(
        `INSERT INTO nexus.workflow_runs (id, sandbox_id, case_id, inbox_id,
           trigger_event_id, trigger_event_type, definition_name,
           definition_version, status, ingress, ingress_hash, effective_at,
           wait_reason, policy_revision, model_revision, config_revision,
           prompt_revision, active_ms_limit, active_ms_used, deadline_at,
           created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'nexus.case.created.v1', $6,
                 'v1', $7, '{}'::jsonb, $8, '2026-11-02T09:00:00Z',
                 $9::jsonb, 'northstar-v1', 'replay-v1', 'models-default-2026-11-26',
                 'v1', 300000, 300, clock_timestamp() + interval '1 day',
                 clock_timestamp(), clock_timestamp())`,
        [
          input.runId,
          TOUR_SANDBOX_ID,
          input.caseId,
          inboxId,
          triggerId,
          input.definitionName,
          input.runStatus,
          'b'.repeat(64),
          waitReason,
        ],
      );
    },
    async insertProposal(input) {
      const planHash = createHash('sha256').update(`plan:${input.proposalId}`).digest('hex');
      const policy = await policyFacts();
      const items = [
        {
          itemId: randomUUID(),
          target: { system: 'nexus', type: 'case', id: input.caseId, version: 0 },
          evidenceIds: [],
          payload: {
            kind: 'case.add_internal_note',
            caseId: input.caseId,
            text: 'F77 tour fixture note.',
          },
          dependsOnItemIds: [],
          baseExpectedVersions: [],
        },
      ];
      await environment.superuser.query(
        `INSERT INTO nexus.action_proposals (
           id, sandbox_id, case_id, current_revision_id, status, has_procurement,
           created_by_kind, created_by_id, version, created_at, updated_at
         ) VALUES ($1, $2, $3, NULL, $4, false, 'workflow',
                   'supply-v1', 1, clock_timestamp(), clock_timestamp())`,
        [
          input.proposalId,
          TOUR_SANDBOX_ID,
          input.caseId,
          input.status ?? 'pending_approval',
        ],
      );
      await environment.superuser.query(
        `INSERT INTO nexus.action_revisions (
           id, sandbox_id, proposal_id, revision_number, state, plan_hash, items,
           required_roles, aggregate_impact_minor, is_procurement, policy_revision,
           policy_content_hash, rationale, authored_by_kind, authored_by_id,
           authored_by_roles, expires_at, created_at, updated_at
         ) VALUES ($1, $2, $3, 1, $4, $5, $6::jsonb,
                   $7::jsonb, NULL, false, $8, $9,
                   'F77 tour fixture approval', 'workflow', 'supply-v1',
                   '[]'::jsonb, $10::timestamptz,
                   clock_timestamp() - interval '1 hour', clock_timestamp())`,
        [
          input.revisionId,
          TOUR_SANDBOX_ID,
          input.proposalId,
          input.revisionState ?? 'pending_approval',
          planHash,
          JSON.stringify(items),
          JSON.stringify(input.requiredRoles),
          policy.revision,
          policy.contentHash,
          input.expiresAt ?? new Date(Date.now() + 86_400_000).toISOString(),
        ],
      );
      await environment.superuser.query(
        `UPDATE nexus.action_proposals SET current_revision_id = $1 WHERE id = $2`,
        [input.revisionId, input.proposalId],
      );
      return { itemId: items[0]!.itemId };
    },
    async insertExecutionReceipt(input) {
      const planHash = createHash('sha256').update(`plan:${input.proposalId}`).digest('hex');
      const executionId = randomUUID();
      const receiptId = randomUUID();
      const receiptKey = `f79-receipt-${randomUUID()}`;
      const itemHash = createHash('sha256').update(`item:${input.itemId}`).digest('hex');
      const resultEntityId = randomUUID();
      const commandKind = input.commandKind ?? 'case.add_internal_note';
      await environment.superuser.query(
        `INSERT INTO nexus.action_executions
           (id, sandbox_id, case_id, proposal_id, action_revision_id, item_id,
            command_kind, execution_key, plan_hash, item_hash, state,
            authorization_basis, policy_revision, policy_content_hash,
            committed_minor, receipt_key, receipt_id, result_entity_type,
            result_entity_id, result_entity_version, attempt_count, created_at,
            updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'succeeded',
                 'human', 'northstar-v1', NULL, NULL, $11, $12, 'note', $13, 1, 1,
                 clock_timestamp(), clock_timestamp())`,
        [
          executionId,
          TOUR_SANDBOX_ID,
          input.caseId,
          input.proposalId,
          input.revisionId,
          input.itemId,
          commandKind,
          `f79-execution-${randomUUID()}`,
          planHash,
          itemHash,
          receiptKey,
          receiptId,
          resultEntityId,
        ],
      );
      await environment.superuser.query(
        `INSERT INTO nexus.action_execution_receipts
           (id, sandbox_id, execution_id, receipt_key, command_kind,
            action_revision_id, item_id, plan_hash, item_hash, result_entity_type,
            result_entity_id, result_entity_version, receipt, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'note', $10, 1,
                 $11::jsonb, clock_timestamp())`,
        [
          receiptId,
          TOUR_SANDBOX_ID,
          executionId,
          receiptKey,
          commandKind,
          input.revisionId,
          input.itemId,
          planHash,
          itemHash,
          resultEntityId,
          JSON.stringify({ note: 'F79 receipt fixture' }),
        ],
      );
      return { executionId, receiptId };
    },
    async seedDocument(input) {
      const documentId = randomUUID();
      const versionId = randomUUID();
      const blobId = randomUUID();
      const sha256 = createHash('sha256').update(`f79:${documentId}`).digest('hex');
      const filename = input.filename ?? 'f79-receipt.txt';
      await environment.superuser.query(
        `INSERT INTO nexus.blobs
           (id, sandbox_id, sha256, size_bytes, media_type, storage_key, state, created_at)
         VALUES ($1, $2, $3, 24, 'text/plain', $4, 'available', clock_timestamp())`,
        [blobId, TOUR_SANDBOX_ID, sha256, blobId],
      );
      await environment.superuser.query(
        `INSERT INTO nexus.documents
           (id, sandbox_id, case_id, status, version, created_at, updated_at)
         VALUES ($1, $2, $3, 'ready', 1, clock_timestamp(), clock_timestamp())`,
        [documentId, TOUR_SANDBOX_ID, input.caseId],
      );
      await environment.superuser.query(
        `INSERT INTO nexus.document_versions
           (id, sandbox_id, document_id, version_no, blob_id, filename, media_type,
            size_bytes, sha256, status, page_count, parser_version, created_at)
         VALUES ($1, $2, $3, 1, $4, $5, 'text/plain', 24, $6, 'ready', 1,
                 'f16-v1', clock_timestamp())`,
        [versionId, TOUR_SANDBOX_ID, documentId, blobId, filename, sha256],
      );
      return { documentId, versionId };
    },
  };
}

export async function signInTour(page: Page, username: string): Promise<void> {
  await signInF65(page, username);
}

async function spawnReady(
  entry: string,
  env: Record<string, string | undefined>,
  readyPattern: RegExp,
): Promise<{ child: ChildProcess; match: RegExpExecArray }> {
  const child = spawn(process.execPath, [path.join(F65_ROOT, entry)], {
    cwd: F65_ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  const onData = (chunk: string): void => {
    output += chunk;
  };
  child.stdout?.on('data', onData);
  child.stderr?.on('data', onData);
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const match = readyPattern.exec(output);
    if (match) {
      return { child, match };
    }
    if (child.exitCode !== null) {
      throw new Error(`Service exited before ready: ${output.slice(0, 3000)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  child.kill('SIGKILL');
  throw new Error(`Service did not become ready: ${output.slice(0, 3000)}`);
}

function stopChild(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 5000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

/**
 * Owned simulator/extractor/worker processes. The worker has explicit
 * start/stop control for stopped-worker walkthroughs; simulator and extractor
 * stay up until the suite closes.
 */
export async function startTourReplayServices(): Promise<TourReplayServices> {
  const simulator = await spawnReady(
    'apps/enterprise-sim/dist/main.js',
    {
      PORT: '0',
      ENTERPRISE_DB_HOST: requiredF65Env('NEXUS_TEST_PG_HOST'),
      ENTERPRISE_DB_PORT: requiredF65Env('NEXUS_TEST_PG_PORT'),
      ENTERPRISE_DB_NAME: requiredF65Env('NEXUS_TEST_PG_DATABASE'),
      ENTERPRISE_APP_DB_USER: requiredF65Env('NEXUS_TEST_ENTERPRISE_APP_USER'),
      ENTERPRISE_APP_DB_PASSWORD: requiredF65Env('NEXUS_TEST_ENTERPRISE_APP_PASSWORD'),
      ENTERPRISE_SIM_READ_TOKEN: requiredF65Env('NEXUS_TEST_ENTERPRISE_READ_TOKEN'),
      ENTERPRISE_SIM_COMMAND_TOKEN: requiredF65Env('NEXUS_TEST_ENTERPRISE_COMMAND_TOKEN'),
    },
    /ENTERPRISE_SIM_READY port=(\d+)/,
  );
  const extractor = await spawnReady(
    'apps/document-extractor/dist/main.js',
    { PORT: '0' },
    /NEXUS_EXTRACTOR_READY port=(\d+)/,
  );
  const simulatorBaseUrl = `http://127.0.0.1:${simulator.match[1]}`;
  const extractorBaseUrl = `http://127.0.0.1:${extractor.match[1]}`;
  const workerEnv = {
    NEXUS_DB_HOST: requiredF65Env('NEXUS_TEST_PG_HOST'),
    NEXUS_DB_PORT: requiredF65Env('NEXUS_TEST_PG_PORT'),
    NEXUS_DB_NAME: requiredF65Env('NEXUS_TEST_PG_DATABASE'),
    NEXUS_WORKER_DB_USER: requiredF65Env('NEXUS_TEST_NEXUS_WORKER_USER'),
    NEXUS_WORKER_DB_PASSWORD: requiredF65Env('NEXUS_TEST_NEXUS_WORKER_PASSWORD'),
    NEXUS_RABBIT_HOST: requiredF65Env('NEXUS_TEST_RABBIT_HOST'),
    NEXUS_RABBIT_PORT: requiredF65Env('NEXUS_TEST_RABBIT_PORT'),
    NEXUS_RABBIT_USER: requiredF65Env('NEXUS_TEST_RABBIT_USER'),
    NEXUS_RABBIT_PASSWORD: requiredF65Env('NEXUS_TEST_RABBIT_PASSWORD'),
    NEXUS_RABBIT_VHOST: requiredF65Env('NEXUS_TEST_RABBIT_VHOST'),
    ENTERPRISE_SIM_BASE_URL: simulatorBaseUrl,
    ENTERPRISE_SIM_READ_TOKEN: requiredF65Env('NEXUS_TEST_ENTERPRISE_READ_TOKEN'),
    ENTERPRISE_SIM_COMMAND_TOKEN: requiredF65Env('NEXUS_TEST_ENTERPRISE_COMMAND_TOKEN'),
    NEXUS_EXTRACTOR_URL: extractorBaseUrl,
    NEXUS_BLOB_ROOT: path.resolve('.data/e2e-blobs'),
  };
  let worker: ChildProcess | null = (await spawnReady(
    'apps/worker/dist/main.js',
    workerEnv,
    /NEXUS_WORKER_READY/,
  )).child;
  return {
    simulatorBaseUrl,
    extractorBaseUrl,
    async stopWorker() {
      if (worker !== null) {
        await stopChild(worker);
        worker = null;
      }
    },
    async startWorker() {
      if (worker === null) {
        worker = (await spawnReady('apps/worker/dist/main.js', workerEnv, /NEXUS_WORKER_READY/)).child;
      }
    },
    async stop() {
      if (worker !== null) {
        await stopChild(worker);
        worker = null;
      }
      await stopChild(extractor.child);
      await stopChild(simulator.child);
    },
  };
}
