import { mkdir, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import type { Client } from 'pg';
import { calculateSupply } from '@nexus/domain/supply/calculate';
import type { SupplyCalculationRequest } from '@nexus/contracts';
import { RoleSchema, type Role } from '@nexus/contracts';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { createIdentityUser } from '@nexus/db/repositories/identity';
import { hashPassword } from '@nexus/application/identity/passwords';

const { Client: PgClient } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const testPassword = 'f21-e2e-password-only';
const webPort = requiredEnv('NEXUS_E2E_PORT');
const webOrigin = `http://127.0.0.1:${webPort}`;
const CASE_A = 'a1000000-0000-4000-8000-000000000001';
const CASE_B = 'a2000000-0000-4000-8000-000000000002';
const CASE_C = 'a4000000-0000-4000-8000-000000000003';
const DOCUMENT_A = 'd1000000-0000-4000-8000-000000000001';
const BLOB_A = 'd2000000-0000-4000-8000-000000000002';
const VERSION_A = 'd3000000-0000-4000-8000-000000000003';
const EVIDENCE_ENTITY = 'e1000000-0000-4000-8000-000000000001';
const EVIDENCE_DOC = 'e2000000-0000-4000-8000-000000000002';
const EVIDENCE_CALC = 'e3000000-0000-4000-8000-000000000003';
const EVIDENCE_REC = 'e4000000-0000-4000-8000-000000000004';
const EVIDENCE_MISSING = 'e5000000-0000-4000-8000-000000000005';
const PROPOSAL_A = 'b1000000-0000-4000-8000-000000000001';
const REVISION_A = 'c1000000-0000-4000-8000-000000000001';
const RUN_A = 'f1000000-0000-4000-8000-000000000001';
const INBOX_A = 'f2000000-0000-4000-8000-000000000002';
const PROPOSAL_B = 'b2000000-0000-4000-8000-000000000002';
const REVISION_B = 'c2000000-0000-4000-8000-000000000002';
const RUN_B = 'f3000000-0000-4000-8000-000000000003';
const INBOX_B = 'f4000000-0000-4000-8000-000000000004';
const RUN_C = 'f7000000-0000-4000-8000-000000000007';
const INBOX_C = 'f8000000-0000-4000-8000-000000000008';
const HASH = 'a'.repeat(64);
const BLOB_TEXT = 'PO-2026-1001';
const BLOB_PATH = path.join(root, '.data/e2e-blobs/blobs', BLOB_A.slice(0, 2), BLOB_A);
const SCREENSHOT_DIR = path.join(root, 'docs/evidence/F21');

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:e2e F21`);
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
    application_name: 'f21-workbench-test',
    connectionTimeoutMillis: 5000,
  };
}

async function signIn(page: Page, username = 'f21.viewer'): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(testPassword);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(`${webOrigin}/`);
  await expect(page.getByTestId('account-name')).toBeVisible();
}

let superuser: Client;
let seedPool: ReturnType<typeof createNexusPool> | null = null;

async function seedUsers(): Promise<void> {
  seedPool = createNexusPool('api', {
    NEXUS_DB_HOST: requiredEnv('NEXUS_TEST_PG_HOST'),
    NEXUS_DB_PORT: requiredEnv('NEXUS_TEST_PG_PORT'),
    NEXUS_DB_NAME: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    NEXUS_API_DB_USER: requiredEnv('NEXUS_TEST_NEXUS_API_USER'),
    NEXUS_API_DB_PASSWORD: requiredEnv('NEXUS_TEST_NEXUS_API_PASSWORD'),
  });
  const db = createNexusDb(seedPool);
  const users = [
    { username: 'f21.viewer', displayName: 'F21 Viewer', roles: ['viewer'] },
    { username: 'f21.operator', displayName: 'F21 Operator', roles: ['operator', 'viewer'] },
  ] as const;
  for (const user of users) {
    const roles: Role[] = RoleSchema.array().parse(user.roles);
    await createIdentityUser(db, {
      username: user.username,
      displayName: user.displayName,
      roles,
      password: await hashPassword(testPassword),
    });
  }
}

function fixtureCalculation(): ReturnType<typeof calculateSupply> {
  const fixture = JSON.parse(
    readFileSync(path.join(root, 'fixtures/scenarios/a-partial-split.json'), 'utf8'),
  ) as { request: SupplyCalculationRequest };
  return calculateSupply(fixture.request);
}

async function seedData(): Promise<void> {
  const calculation = fixtureCalculation();
  const option = calculation.optionSets.at(-1)?.options[0];
  if (!option) {
    throw new Error('F21 fixture produced no procurement option');
  }
  const firstItem = option.items[0];
  if (!firstItem) {
    throw new Error('F21 fixture option has no items');
  }
  const customerId = '30000000-0000-4000-8000-000000000001';
  const supplierId = firstItem.supplierId;
  const poId = '50000000-0000-4000-8000-000000000001';
  const productId = firstItem.productId;
  const agreementId = firstItem.agreementId;
  const planItems = [
    {
      itemId: '90000000-0000-4000-8000-000000000001',
      target: { system: 'enterprise', type: 'supplier', id: supplierId, version: 3 },
      evidenceIds: [EVIDENCE_CALC, EVIDENCE_REC, EVIDENCE_ENTITY, EVIDENCE_DOC, EVIDENCE_MISSING],
      payload: {
        kind: 'enterprise.create_purchase_order',
        supplierId,
        sourcePurchaseOrderId: poId,
        lines: [
          {
            productId,
            quantity: firstItem.quantity,
            agreementId,
            unitPriceMinor: firstItem.unitPriceMinor,
            arrivalAt: firstItem.latestArrivalAt,
          },
        ],
        expediteChargeMinor: '0',
      },
      dependsOnItemIds: [],
      baseExpectedVersions: [],
    },
    {
      itemId: '90000000-0000-4000-8000-000000000002',
      target: { system: 'enterprise', type: 'customer', id: customerId, version: 3 },
      evidenceIds: [EVIDENCE_CALC, EVIDENCE_REC, EVIDENCE_ENTITY],
      payload: {
        kind: 'enterprise.send_message',
        recipient: { system: 'enterprise', type: 'customer', id: customerId, version: 3 },
        subject: 'Delivery schedule update',
        parts: [{ kind: 'text', text: 'We have secured replacement stock.' }],
      },
      dependsOnItemIds: ['90000000-0000-4000-8000-000000000001'],
      baseExpectedVersions: [],
    },
  ];
  const requiredRoles = calculation.impact.financeApprovalRequired
    ? ['approver_ops', 'approver_finance']
    : ['approver_ops'];
  const recommendation = {
    artifact: 'supply_recommendation',
    calculationEvidenceId: EVIDENCE_CALC,
    recommendedOptionId: option.optionId,
    optionIds: [option.optionId],
    claims: [
      {
        claimId: 'recommended-commitment',
        kind: 'option_additional_commitment',
        optionId: option.optionId,
        productId: null,
        deadline: null,
        value: option.additionalCommitmentMinor,
        evidenceIds: [EVIDENCE_CALC],
      },
    ],
    draft: {
      subject: 'Delivery schedule update',
      body: 'We have secured replacement stock and are updating your delivery schedule.',
      recipientKind: 'customer',
    },
    findingsText:
      'The complete alternative plan covers the shortage; the model text is interpretation, not a source fact.',
    model: { provider: 'replay', model: 'replay-v1', cost: { amountMicrousd: '0', basis: 'replay' } },
  };

  await superuser.query(
    `TRUNCATE TABLE
       nexus.workflow_runs, nexus.action_proposals, nexus.event_inbox,
       nexus.evidence, nexus.audit_events, nexus.trace_events, nexus.cases,
       nexus.documents, nexus.document_versions, nexus.blobs
     CASCADE`,
  );

  await superuser.query(
    `INSERT INTO nexus.cases (id, sandbox_id, title, summary, status, version, terminal_reason, created_at, updated_at)
     VALUES ($1, $2, 'Supplier delay PO-2026-1001', 'The supplier revised the delivery and the operator selected a split alternative plan.', 'resolved', 4, 'resolved', clock_timestamp() + interval '1 minute', clock_timestamp() + interval '1 minute'),
            ($3, $2, 'Supplier delay awaiting approval', 'A pending whole-plan approval must be cancelled in the operator test.', 'needs_approval', 2, NULL, clock_timestamp() + interval '2 minutes', clock_timestamp() + interval '2 minutes'),
            ($4, $2, 'Supplier delay without feasible option', 'The deterministic calculation failed and the run must show its failed step.', 'escalated', 3, 'Deterministic calculation could not find a feasible option', clock_timestamp() + interval '3 minutes', clock_timestamp() + interval '3 minutes')`,
    [CASE_A, SANDBOX_ID, CASE_B, CASE_C],
  );
  for (let index = 0; index < 25; index += 1) {
    const id = `a3000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`;
    await superuser.query(
      `INSERT INTO nexus.cases (id, sandbox_id, title, summary, status, version, created_at, updated_at)
       VALUES ($1, $2, $3, NULL, 'new', 1, clock_timestamp(), clock_timestamp())`,
      [id, SANDBOX_ID, `F21 filler case ${String(index + 1).padStart(2, '0')}`],
    );
  }

  await superuser.query(
    `INSERT INTO nexus.blobs (id, sandbox_id, sha256, size_bytes, media_type, storage_key, state, created_at)
     VALUES ($1, $2, $3, 12, 'text/plain', $4, 'available', clock_timestamp())`,
    [BLOB_A, SANDBOX_ID, HASH, BLOB_A],
  );
  await superuser.query(
    `INSERT INTO nexus.documents (id, sandbox_id, case_id, status, version, created_at, updated_at)
     VALUES ($1, $2, $3, 'ready', 1, clock_timestamp(), clock_timestamp())`,
    [DOCUMENT_A, SANDBOX_ID, CASE_A],
  );
  await superuser.query(
    `INSERT INTO nexus.document_versions (
       id, sandbox_id, document_id, version_no, blob_id, filename, media_type,
       size_bytes, sha256, status, page_count, parser_version, created_at
     ) VALUES ($1, $2, $3, 1, $4, 'supplier-delay.txt', 'text/plain', 12, $5,
               'ready', 1, 'f16-v1', clock_timestamp())`,
    [VERSION_A, SANDBOX_ID, DOCUMENT_A, BLOB_A, HASH],
  );

  const evidenceRows: Array<{
    id: string;
    kind: string;
    sourceSystem: string | null;
    sourceType: string | null;
    sourceId: string | null;
    sourceVersion: number | null;
    locator: unknown;
    facts: unknown;
  }> = [
    {
      id: EVIDENCE_ENTITY,
      kind: 'enterprise_snapshot',
      sourceSystem: 'enterprise',
      sourceType: 'purchase_order',
      sourceId: poId,
      sourceVersion: 5,
      locator: null,
      facts: { reference: 'PO-2026-1001', status: 'delayed', lines: 2 },
    },
    {
      id: EVIDENCE_DOC,
      kind: 'document_page',
      sourceSystem: 'nexus',
      sourceType: 'document_version',
      sourceId: VERSION_A,
      sourceVersion: 1,
      locator: {
        documentVersionId: VERSION_A,
        page: 1,
        startOffset: 0,
        endOffset: 12,
      },
      facts: {
        field: 'purchase_order_number',
        value: 'PO-2026-1001',
        status: 'extracted',
        documentVersionId: VERSION_A,
        page: 1,
        start: 0,
        end: 12,
      },
    },
    {
      id: EVIDENCE_CALC,
      kind: 'calculation',
      sourceSystem: null,
      sourceType: null,
      sourceId: null,
      sourceVersion: null,
      locator: null,
      facts: {
        ruleVersion: calculation.ruleVersion,
        inputHash: calculation.inputHash,
        resultHash: calculation.resultHash,
        result: calculation,
      },
    },
    {
      id: EVIDENCE_REC,
      kind: 'ai_recommendation',
      sourceSystem: null,
      sourceType: null,
      sourceId: null,
      sourceVersion: null,
      locator: null,
      facts: recommendation,
    },
    {
      id: EVIDENCE_MISSING,
      kind: 'document_page',
      sourceSystem: null,
      sourceType: null,
      sourceId: null,
      sourceVersion: null,
      locator: null,
      facts: { field: 'delivery_date', value: null, status: 'missing' },
    },
  ];
  for (const row of evidenceRows) {
    const missing = row.id === EVIDENCE_MISSING;
    await superuser.query(
      `INSERT INTO nexus.evidence (
         id, sandbox_id, case_id, kind, source_status, source_system, source_type,
         source_id, source_version, source_sandbox_id, content_hash, locator,
         captured_facts, missing_reason, captured_at
       ) VALUES ($1, $2, $3, $4, $13, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb, $14, clock_timestamp())`,
      [
        row.id,
        SANDBOX_ID,
        CASE_A,
        row.kind,
        row.sourceSystem,
        row.sourceType,
        row.sourceId,
        row.sourceVersion,
        row.sourceId === null ? null : SANDBOX_ID,
        HASH,
        row.locator === null ? null : JSON.stringify(row.locator),
        JSON.stringify(row.facts),
        missing ? 'missing' : 'available',
        missing ? 'Source document version was superseded' : null,
      ],
    );
  }

  await superuser.query(
    `INSERT INTO nexus.action_proposals (
       id, sandbox_id, case_id, current_revision_id, status, has_procurement,
       created_by_kind, created_by_id, version, created_at, updated_at
     ) VALUES ($1, $2, $3, NULL, 'approved', true, 'workflow', 'supply-v1', 1, clock_timestamp(), clock_timestamp()),
              ($4, $2, $5, NULL, 'pending_approval', true, 'workflow', 'supply-v1', 1, clock_timestamp(), clock_timestamp())`,
    [PROPOSAL_A, SANDBOX_ID, CASE_A, PROPOSAL_B, CASE_B],
  );
  await superuser.query(
    `INSERT INTO nexus.action_revisions (
       id, sandbox_id, proposal_id, revision_number, state, plan_hash, items,
       required_roles, aggregate_impact_minor, is_procurement, policy_revision,
       policy_content_hash, rationale, authored_by_kind, authored_by_id,
       authored_by_roles, expires_at, created_at, updated_at
     ) VALUES ($1, $2, $3, 1, 'approved', $4, $5::jsonb, $6::jsonb, $7, true,
               'northstar-v1', $8, 'Supply exception plan for PO-2026-1001', 'workflow', 'supply-v1',
               '[]'::jsonb, clock_timestamp() + interval '20 hours', clock_timestamp(), clock_timestamp()),
              ($9, $2, $10, 1, 'pending_approval', $11, $5::jsonb, $6::jsonb, $7, true,
               'northstar-v1', $8, 'Pending plan for cancellation', 'workflow', 'supply-v1',
               '[]'::jsonb, clock_timestamp() + interval '20 hours', clock_timestamp(), clock_timestamp())`,
    [
      REVISION_A,
      SANDBOX_ID,
      PROPOSAL_A,
      'b'.repeat(64),
      JSON.stringify(planItems),
      JSON.stringify(requiredRoles),
      agreementId ? option.additionalCommitmentMinor : '0',
      HASH,
      REVISION_B,
      PROPOSAL_B,
      'c'.repeat(64),
    ],
  );
  await superuser.query(
    `UPDATE nexus.action_proposals AS proposal
     SET current_revision_id = source.revision_id
     FROM (
       VALUES ($1::uuid, $2::uuid), ($3::uuid, $4::uuid)
     ) AS source(proposal_id, revision_id)
     WHERE proposal.id = source.proposal_id`,
    [PROPOSAL_A, REVISION_A, PROPOSAL_B, REVISION_B],
  );
  for (const evidenceId of [
    EVIDENCE_ENTITY,
    EVIDENCE_DOC,
    EVIDENCE_CALC,
    EVIDENCE_REC,
    EVIDENCE_MISSING,
  ]) {
    await superuser.query(
      `INSERT INTO nexus.action_revision_evidence (sandbox_id, revision_id, evidence_id)
       VALUES ($1, $2, $3)`,
      [SANDBOX_ID, REVISION_A, evidenceId],
    );
  }

  await superuser.query(
    `INSERT INTO nexus.event_inbox (
       id, sandbox_id, consumer_name, event_id, event_type, producer, correlation_id,
       occurred_at, envelope, dispatch_state, received_at, updated_at
     ) VALUES ($1, $2, 'nexus.worker.events.v1', $3, 'nexus.case.created.v1', 'api', 'f21-e2e',
               clock_timestamp(), '{}'::jsonb, 'processed', clock_timestamp(), clock_timestamp()),
              ($4, $2, 'nexus.worker.events.v1', $5, 'nexus.case.created.v1', 'api', 'f21-e2e',
               clock_timestamp(), '{}'::jsonb, 'processed', clock_timestamp(), clock_timestamp()),
              ($6, $2, 'nexus.worker.events.v1', $7, 'nexus.case.created.v1', 'api', 'f21-e2e',
               clock_timestamp(), '{}'::jsonb, 'processed', clock_timestamp(), clock_timestamp())`,
    [
      INBOX_A,
      SANDBOX_ID,
      'f5000000-0000-4000-8000-000000000005',
      INBOX_B,
      'f6000000-0000-4000-8000-000000000006',
      INBOX_C,
      'f9000000-0000-4000-8000-000000000009',
    ],
  );
  await superuser.query(
    `INSERT INTO nexus.workflow_runs (
       id, sandbox_id, case_id, inbox_id, trigger_event_id, trigger_event_type,
       definition_name, definition_version, status, ingress, ingress_hash, effective_at,
       wait_reason, policy_revision, model_revision, config_revision, prompt_revision,
       active_ms_limit, active_ms_used, deadline_at, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, 'nexus.case.created.v1', 'supply-v1', 'v1', 'completed',
               '{}'::jsonb, $6, '2026-11-02T09:00:00Z', NULL, 'northstar-v1', 'replay-v1',
               'models-default-2026-11-26', 'v1', 300000, 1200, clock_timestamp() + interval '1 day',
               clock_timestamp(), clock_timestamp()),
              ($7, $2, $8, $9, $10, 'nexus.case.created.v1', 'supply-v1', 'v1', 'waiting_approval',
               '{}'::jsonb, $6, '2026-11-02T09:00:00Z', $11::jsonb, 'northstar-v1', 'replay-v1',
               'models-default-2026-11-26', 'v1', 300000, 300, clock_timestamp() + interval '1 day',
               clock_timestamp(), clock_timestamp()),
              ($12, $2, $13, $14, $15, 'nexus.case.created.v1', 'supply-v1', 'v1', 'failed',
               '{}'::jsonb, $6, '2026-11-02T09:00:00Z', NULL, 'northstar-v1', 'replay-v1',
               'models-default-2026-11-26', 'v1', 300000, 600, clock_timestamp() + interval '1 day',
               clock_timestamp(), clock_timestamp())`,
    [
      RUN_A,
      SANDBOX_ID,
      CASE_A,
      INBOX_A,
      'f5000000-0000-4000-8000-000000000005',
      HASH,
      RUN_B,
      CASE_B,
      INBOX_B,
      'f6000000-0000-4000-8000-000000000006',
      JSON.stringify({
        kind: 'approval',
        proposalId: PROPOSAL_B,
        actionRevisionId: REVISION_B,
      }),
      RUN_C,
      CASE_C,
      INBOX_C,
      'f9000000-0000-4000-8000-000000000009',
    ],
  );
  const stepsA = [
    ['validate_source', 'pure', 'succeeded'],
    ['read_enterprise', 'read', 'succeeded'],
    ['calculate', 'pure', 'succeeded'],
    ['propose', 'pure', 'succeeded'],
    ['execute', 'read', 'succeeded'],
    ['summarize', 'pure', 'succeeded'],
  ] as const;
  let stepIndex = 0;
  for (const [key, kind, status] of stepsA) {
    stepIndex += 1;
    await superuser.query(
      `INSERT INTO nexus.workflow_steps (
         id, sandbox_id, run_id, step_key, step_kind, status, input_hash, output_hash,
         output, evidence_refs, attempt_count, max_attempts, error_class, started_at,
         finished_at, version, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, '{}'::jsonb, '[]'::jsonb, 1, 2, NULL,
                 clock_timestamp(), clock_timestamp(), 0, clock_timestamp(), clock_timestamp())`,
      [
        `91000000-0000-4000-8000-${String(stepIndex).padStart(12, '0')}`,
        SANDBOX_ID,
        RUN_A,
        key,
        kind,
        status,
        HASH,
        HASH,
      ],
    );
  }
  await superuser.query(
    `INSERT INTO nexus.workflow_steps (
       id, sandbox_id, run_id, step_key, step_kind, status, input_hash, output_hash,
       output, evidence_refs, attempt_count, max_attempts, error_class, started_at,
       finished_at, version, created_at, updated_at
     ) VALUES ('91000000-0000-4000-8000-000000000101', $1, $2, 'propose', 'pure', 'waiting',
               $3, NULL, '{}'::jsonb, '[]'::jsonb, 1, 2, NULL, clock_timestamp(), NULL, 0,
               clock_timestamp(), clock_timestamp())`,
    [SANDBOX_ID, RUN_B, HASH],
  );
  await superuser.query(
    `INSERT INTO nexus.workflow_steps (
       id, sandbox_id, run_id, step_key, step_kind, status, input_hash, output_hash,
       output, evidence_refs, attempt_count, max_attempts, error_class, started_at,
       finished_at, version, created_at, updated_at
     ) VALUES ('91000000-0000-4000-8000-000000000202', $1, $2, 'calculate', 'pure',
               'permanent_failure', $3, NULL, '{}'::jsonb, '[]'::jsonb, 2, 2,
               'CALCULATION_FAILED', clock_timestamp(), clock_timestamp(), 0,
               clock_timestamp(), clock_timestamp())`,
    [SANDBOX_ID, RUN_C, HASH],
  );

  const traceA = [
    ['workflow.scheduled', { status: 'queued' }],
    ['workflow.step.succeeded', { step: 'validate_source', status: 'succeeded', attempt: 1, durationMs: 4, errorClass: null, count: 0 }],
    ['workflow.step.succeeded', { step: 'calculate', status: 'succeeded', attempt: 1, durationMs: 12, errorClass: null, count: 0 }],
    ['workflow.step.waiting', { step: 'propose', status: 'waiting', attempt: 1, durationMs: 8, errorClass: null, count: 0 }],
    ['workflow.run.resumed', { status: 'queued' }],
    ['workflow.step.succeeded', { step: 'propose', status: 'succeeded', attempt: 2, durationMs: 3, errorClass: null, count: 0 }],
    ['workflow.case.completed', { status: 'resolved', version: 4, count: 4 }],
  ] as const;
  let sequence = 1;
  for (const [event, data] of traceA) {
    await superuser.query(
      `INSERT INTO nexus.trace_events (id, sandbox_id, run_id, sequence, level, event, data, created_at)
       VALUES ($1, $2, $3, $4, 'info', $5, $6::jsonb, clock_timestamp())`,
      [
        `92000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`,
        SANDBOX_ID,
        RUN_A,
        sequence,
        event,
        JSON.stringify(data),
      ],
    );
    sequence += 1;
  }
  for (const [event, data] of [
    ['workflow.scheduled', { status: 'queued' }],
    ['workflow.step.succeeded', { step: 'validate_source', status: 'succeeded', attempt: 1, durationMs: 3, errorClass: null, count: 0 }],
    ['workflow.step.waiting', { step: 'propose', status: 'waiting', attempt: 1, durationMs: 5, errorClass: null, count: 0 }],
  ] as const) {
    await superuser.query(
      `INSERT INTO nexus.trace_events (id, sandbox_id, run_id, sequence, level, event, data, created_at)
       VALUES ($1, $2, $3, $4, 'info', $5, $6::jsonb, clock_timestamp())`,
      [
        `92000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`,
        SANDBOX_ID,
        RUN_B,
        sequence,
        event,
        JSON.stringify(data),
      ],
    );
    sequence += 1;
  }
  await superuser.query(
    `INSERT INTO nexus.sequence_counters (sandbox_id, stream, last_value)
     VALUES ($1, 'trace', $2)
     ON CONFLICT (sandbox_id, stream)
     DO UPDATE SET last_value = GREATEST(nexus.sequence_counters.last_value, EXCLUDED.last_value)`,
    [SANDBOX_ID, sequence - 1],
  );
}

test.beforeAll(async () => {
  superuser = new PgClient(
    pgConfig(
      requiredEnv('NEXUS_TEST_SUPERUSER_USER'),
      requiredEnv('NEXUS_TEST_SUPERUSER_PASSWORD'),
    ),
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
  await seedUsers();
  await mkdir(path.dirname(BLOB_PATH), { recursive: true, mode: 0o700 });
  await mkdir(SCREENSHOT_DIR, { recursive: true });
  await writeFile(BLOB_PATH, BLOB_TEXT, { mode: 0o600 });
  await seedData();
});

test.afterAll(async () => {
  await rm(BLOB_PATH, { force: true });
  await seedPool?.end();
  await superuser?.end();
});

test('viewer inspects the real case, calculation, evidence and persisted trace', async ({ page }) => {
  await signIn(page);
  await page.goto('/cases');
  await expect(page.getByTestId('case-table').last()).toBeVisible();
  await expect(page.getByRole('link', { name: 'Supplier delay PO-2026-1001' })).toBeVisible();

  await page.getByTestId('case-status-filter').last().selectOption('resolved');
  await expect(page.getByRole('link', { name: 'Supplier delay PO-2026-1001' })).toBeVisible();
  await expect(page.getByTestId('case-table').last().locator('tbody tr')).toHaveCount(1);

  await page.getByRole('link', { name: 'Supplier delay PO-2026-1001' }).click();
  await expect(page).toHaveURL(`${webOrigin}/cases/${CASE_A}`);
  await expect(page.getByTestId('case-workbench')).toBeVisible();
  await expect(page.getByTestId('plan-hash')).toBeVisible();
  await expect(page.getByTestId('case-overview')).toContainText('verified_fact');
  await expect(page.getByTestId('case-overview')).toContainText('€');
  await expect(page.getByTestId('recommended-option')).toContainText('Recommended option');

  const overviewTab = page.getByRole('tab', { name: 'Overview' });
  await overviewTab.focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab', { name: 'Alternatives' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(page.getByTestId('option-table').first()).toBeVisible();
  await expect(page.getByTestId('option-table').first()).toContainText('Recommended');
  await expect(page.getByTestId('alternatives')).toContainText('Rejected options');

  await page.getByRole('tab', { name: 'Evidence' }).click();
  const calculationItem = page.getByTestId('evidence-item').filter({ hasText: 'calculation' }).first();
  await calculationItem.click();
  await expect(page.getByTestId('calculation-result-hash')).toContainText(/^[a-f0-9]{64}$/);
  await expect(page.getByTestId('source-locator')).toBeVisible();

  const documentItem = page.getByTestId('evidence-item').filter({ hasText: 'document_page' }).first();
  await documentItem.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('source-text')).toContainText(BLOB_TEXT);
  await expect(page.getByTestId('source-highlight')).toHaveText(BLOB_TEXT);
  await expect(page.getByTestId('source-download')).toHaveAttribute(
    'href',
    `/api/v1/documents/${DOCUMENT_A}/content`,
  );

  const missingItem = page.getByTestId('evidence-item').filter({ hasText: 'missing' }).first();
  await missingItem.click();
  await expect(page.getByTestId('evidence-panel')).toContainText(
    'Source document version was superseded',
  );

  await page.getByRole('tab', { name: 'Run trace' }).click();
  await expect(page.getByTestId('run-trace')).toBeVisible();
  await expect(page.getByTestId('trace-cost-basis')).toContainText('cost basis replay');
  await expect(page.getByTestId('trace-cost-basis')).toContainText('0 µUSD');
  const eventCount = await page.getByTestId('trace-event').count();
  expect(eventCount).toBeGreaterThan(3);
  await expect(page.getByTestId('cancel-run')).toHaveCount(0);

  const forbiddenCancel = await page.evaluate(async () => {
    const csrf = await fetch('/api/v1/auth/csrf').then((response) => response.json());
    const response = await fetch('/api/v1/runs/f1000000-0000-4000-8000-000000000001/cancel', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': (csrf as { csrfToken: string }).csrfToken,
      },
      body: JSON.stringify({ cause: 'operator_request' }),
    });
    return response.status;
  });
  expect(forbiddenCancel).toBe(403);

  await page.reload();
  await page.getByRole('tab', { name: 'Run trace' }).click();
  await expect(async () => {
    expect(await page.getByTestId('trace-event').count()).toBe(eventCount);
  }).toPass();

  await page.getByRole('tab', { name: 'Overview' }).click();
  await page.setViewportSize({ width: 360, height: 800 });
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
  await page.screenshot({
    path: path.join(SCREENSHOT_DIR, 'case-workbench-360.png'),
    fullPage: true,
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await expect(page.getByTestId('case-workbench')).toBeVisible();
  await page.screenshot({
    path: path.join(SCREENSHOT_DIR, 'case-workbench-1440.png'),
    fullPage: true,
  });
});

test('case list paginates and shows an empty filter state', async ({ page }) => {
  await signIn(page);
  await page.goto('/cases');
  await expect(page.getByTestId('case-row-link')).toHaveCount(25);
  await page.getByRole('button', { name: 'Next' }).click();
  await expect(page.getByTestId('case-row-link')).toHaveCount(3);
  await page.getByTestId('case-status-filter').last().selectOption('cancelled');
  await expect(page.getByTestId('case-table').last()).toContainText('No cases match this filter.');
  await expect(page.getByTestId('case-row-link')).toHaveCount(0);
});

test('case list shows an explicit error and recovers on retry', async ({ page }) => {
  await signIn(page);
  await page.route('**/api/v1/cases?*', (route) => route.abort());
  await page.goto('/cases');
  await expect(page.getByTestId('case-list-error')).toBeVisible();
  await page.unroute('**/api/v1/cases?*');
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByTestId('case-table').last()).toBeVisible();
});

test('viewer sees no cancellation control on a non-terminal run', async ({ page }) => {
  await signIn(page);
  await page.goto(`/cases/${CASE_B}`);
  await page.getByRole('tab', { name: 'Run trace' }).click();
  await expect(page.getByTestId('run-trace')).toBeVisible();
  await expect(page.getByTestId('cancel-run')).toHaveCount(0);
  await expect(page.getByTestId('cancel-readonly')).toBeVisible();
});

test('operator cancels a waiting run with confirmation and no hidden rollback', async ({ page }) => {
  await signIn(page, 'f21.operator');
  await page.goto(`/cases/${CASE_B}`);
  await page.getByRole('tab', { name: 'Run trace' }).click();
  await expect(page.getByTestId('cancel-run')).toBeVisible();
  page.once('dialog', (dialog) => {
    void dialog.accept();
  });
  await page.getByTestId('cancel-run').click();
  await expect(page.getByTestId('cancel-message')).toBeVisible();
  await expect(page.getByTestId('cancel-message')).toContainText('Unresolved effects remain visible');
  const status = await page.evaluate(async (caseId) => {
    const response = await fetch(`/api/v1/cases/${caseId}/run`, { cache: 'no-store' });
    const body = (await response.json()) as { status?: string };
    return body.status;
  }, CASE_B);
  expect(['cancel_requested', 'cancelled']).toContain(status);
});

test('a failed step and missing option are visible instead of a blank success panel', async ({
  page,
}) => {
  await signIn(page);
  await page.goto(`/cases/${CASE_C}`);
  await expect(page.getByTestId('case-workbench')).toBeVisible();
  await expect(page.getByTestId('case-overview')).toContainText('escalated');
  await expect(page.getByTestId('case-overview')).toContainText(
    'No whole-plan proposal exists',
  );

  await page.getByRole('tab', { name: 'Alternatives' }).click();
  await expect(page.getByTestId('alternatives-empty')).toBeVisible();

  await page.getByRole('tab', { name: 'History' }).click();
  await expect(page.getByTestId('run-step-table')).toContainText('permanent_failure');
  await expect(page.getByTestId('run-step-table')).toContainText('CALCULATION_FAILED');
  await expect(page.getByTestId('run-step-table')).toContainText('2/2');
});
