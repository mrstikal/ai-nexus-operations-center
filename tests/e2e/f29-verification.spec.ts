import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import type { Client } from 'pg';
import { RoleSchema, type Role } from '@nexus/contracts';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { createIdentityUser } from '@nexus/db/repositories/identity';
import { hashPassword } from '@nexus/application/identity/passwords';

const { Client: PgClient } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SANDBOX_ID = '00000000-0000-4000-8000-000000000001';
const testPassword = 'f29-e2e-password-only';
const webPort = requiredEnv('NEXUS_E2E_PORT');
const webOrigin = `http://127.0.0.1:${webPort}`;
const HASH = 'a'.repeat(64);
const SCREENSHOT_DIR = path.join(root, 'docs/evidence/F29');

const USERS = [
  { username: 'f29.operator', displayName: 'F29 Operator', roles: ['operator', 'viewer'] },
  { username: 'f29.viewer', displayName: 'F29 Viewer', roles: ['viewer'] },
] as const;

type ReviewStatus = 'supported' | 'disputed' | 'insufficient';
type Dispute = 'interpretive' | 'safety' | 'insufficient';

interface CaseSpec {
  readonly caseId: string;
  readonly runId: string;
  readonly inboxId: string;
  readonly triggerEventId: string;
  readonly title: string;
  readonly status: ReviewStatus;
  readonly dispute: Dispute;
  readonly review?: boolean;
  readonly runStatus?: string;
}

const SUPPORTED: CaseSpec = {
  caseId: 'f2900000-0000-4000-8000-000000000001',
  runId: 'd2900000-0000-4000-8000-000000000001',
  inboxId: 'e2900000-0000-4000-8000-000000000001',
  triggerEventId: 'a2900000-0000-4000-8000-000000000001',
  title: 'F29 supported review',
  status: 'supported',
  dispute: 'interpretive',
};
const DISPUTED: CaseSpec = {
  caseId: 'f2900000-0000-4000-8000-000000000002',
  runId: 'd2900000-0000-4000-8000-000000000002',
  inboxId: 'e2900000-0000-4000-8000-000000000002',
  triggerEventId: 'a2900000-0000-4000-8000-000000000002',
  title: 'F29 interpretive dispute',
  status: 'disputed',
  dispute: 'interpretive',
};
const ACK: CaseSpec = {
  caseId: 'f2900000-0000-4000-8000-000000000007',
  runId: 'd2900000-0000-4000-8000-000000000007',
  inboxId: 'e2900000-0000-4000-8000-000000000007',
  triggerEventId: 'a2900000-0000-4000-8000-000000000007',
  title: 'F29 acknowledgement dispute',
  status: 'disputed',
  dispute: 'interpretive',
};
const SAFETY: CaseSpec = {
  caseId: 'f2900000-0000-4000-8000-000000000003',
  runId: 'd2900000-0000-4000-8000-000000000003',
  inboxId: 'e2900000-0000-4000-8000-000000000003',
  triggerEventId: 'a2900000-0000-4000-8000-000000000003',
  title: 'F29 safety dispute',
  status: 'disputed',
  dispute: 'safety',
};
const INSUFFICIENT: CaseSpec = {
  caseId: 'f2900000-0000-4000-8000-000000000004',
  runId: 'd2900000-0000-4000-8000-000000000004',
  inboxId: 'e2900000-0000-4000-8000-000000000004',
  triggerEventId: 'a2900000-0000-4000-8000-000000000004',
  title: 'F29 insufficient review',
  status: 'insufficient',
  dispute: 'insufficient',
};
const ALL_CASES = [SUPPORTED, DISPUTED, SAFETY, INSUFFICIENT];
const NO_REVIEW: CaseSpec = {
  caseId: 'f2900000-0000-4000-8000-000000000005',
  runId: 'd2900000-0000-4000-8000-000000000005',
  inboxId: 'e2900000-0000-4000-8000-000000000005',
  triggerEventId: 'a2900000-0000-4000-8000-000000000005',
  title: 'F29 no review artifact',
  status: 'supported',
  dispute: 'interpretive',
  review: false,
};
ALL_CASES.push(NO_REVIEW);
ALL_CASES.push(ACK);
const FAILED: CaseSpec = {
  caseId: 'f2900000-0000-4000-8000-000000000006',
  runId: 'd2900000-0000-4000-8000-000000000006',
  inboxId: 'e2900000-0000-4000-8000-000000000006',
  triggerEventId: 'a2900000-0000-4000-8000-000000000006',
  title: 'F29 failed re-verification',
  status: 'disputed',
  dispute: 'safety',
  runStatus: 'failed',
};
ALL_CASES.push(FAILED);
const REVERIFY: CaseSpec = {
  caseId: 'f2900000-0000-4000-8000-000000000008',
  runId: 'd2900000-0000-4000-8000-000000000008',
  inboxId: 'e2900000-0000-4000-8000-000000000008',
  triggerEventId: 'a2900000-0000-4000-8000-000000000008',
  title: 'F29 queued re-verification',
  status: 'disputed',
  dispute: 'safety',
  runStatus: 'queued',
};
ALL_CASES.push(REVERIFY);
const ADVANCED: CaseSpec = {
  caseId: 'f2900000-0000-4000-8000-000000000009',
  runId: 'd2900000-0000-4000-8000-000000000009',
  inboxId: 'e2900000-0000-4000-8000-000000000009',
  triggerEventId: 'a2900000-0000-4000-8000-000000000009',
  title: 'F29 advanced run',
  status: 'supported',
  dispute: 'interpretive',
  runStatus: 'waiting_approval',
};
ALL_CASES.push(ADVANCED);

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:e2e F29`);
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
    application_name: 'f29-verification-test',
    connectionTimeoutMillis: 5000,
  };
}

async function signIn(page: Page, username: string): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(testPassword);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(`${webOrigin}/`);
  await expect(page.getByTestId('account-name')).toBeVisible();
}

async function openVerification(page: Page, caseId: string): Promise<void> {
  await page.goto(`/cases/${caseId}`);
  const response = await page.evaluate(async (id) => {
    const result = await fetch(`/api/v1/cases/${id}/verification`);
    return { status: result.status, body: await result.text() };
  }, caseId);
  expect(response.status, response.body).toBe(200);
  await page.getByRole('tab', { name: 'Verification', exact: true }).click();
  await expect(page.getByTestId('verification-panel')).toBeVisible();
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
  for (const user of USERS) {
    const roles: Role[] = RoleSchema.array().parse(user.roles);
    await createIdentityUser(db, {
      username: user.username,
      displayName: user.displayName,
      roles,
      password: await hashPassword(testPassword),
    });
  }
}

async function insertEvidence(input: {
  readonly caseId: string;
  readonly kind: 'calculation' | 'enterprise_snapshot' | 'ai_recommendation';
  readonly sourceType: string | null;
  readonly sourceId: string | null;
  readonly sourceVersion: number | null;
  readonly facts: unknown;
}): Promise<string> {
  const id = randomUUID();
  await superuser.query(
    `INSERT INTO nexus.evidence (
       id, sandbox_id, case_id, kind, source_status, source_system, source_type,
       source_id, source_version, source_sandbox_id, content_hash, locator,
       captured_facts, missing_reason, captured_at
     ) VALUES ($1, $2, $3, $4, 'available', $5, $6, $7, $8, $9, $10, NULL,
               $11::jsonb, NULL, clock_timestamp())`,
    [
      id,
      SANDBOX_ID,
      input.caseId,
      input.kind,
      input.sourceType === null ? null : 'enterprise',
      input.sourceType,
      input.sourceId,
      input.sourceVersion,
      input.sourceId === null ? null : SANDBOX_ID,
      createHash('sha256')
        .update(`${input.caseId}:${input.kind}:${input.sourceId ?? id}`)
        .digest('hex'),
      JSON.stringify(input.facts),
    ],
  );
  return id;
}

function findingsFor(spec: CaseSpec, calculationId: string, supplierId: string) {
  if (spec.status === 'supported') {
    return [];
  }
  if (spec.dispute === 'safety') {
    return [
      {
        code: 'CLAIM_VALUE_MISMATCH',
        evidenceIds: [calculationId],
        message: 'The claimed amount does not match the deterministic calculation.',
      },
    ];
  }
  if (spec.dispute === 'insufficient') {
    return [
      {
        code: 'MISSING_EVIDENCE',
        evidenceIds: [],
        message: 'The revised quantity has no authoritative source.',
      },
    ];
  }
  return [
    {
      code: 'DELIVERY_INTERPRETATION',
      evidenceIds: [supplierId],
      message: 'The arrival interpretation conflicts with the affected deadline.',
    },
  ];
}

async function seedCase(spec: CaseSpec): Promise<void> {
  await superuser.query(
    `INSERT INTO nexus.cases
       (id, sandbox_id, title, summary, status, version, created_at, updated_at)
     VALUES ($1, $2, $3, 'F29 verification UI case', 'needs_input', 2,
             clock_timestamp(), clock_timestamp())`,
    [spec.caseId, SANDBOX_ID, spec.title],
  );
  const calculationId = await insertEvidence({
    caseId: spec.caseId,
    kind: 'calculation',
    sourceType: null,
    sourceId: null,
    sourceVersion: null,
    facts: { ruleVersion: 'supply-rules-v1', inputHash: HASH, resultHash: HASH, result: {} },
  });
  const supplierId = await insertEvidence({
    caseId: spec.caseId,
    kind: 'enterprise_snapshot',
    sourceType: 'supplier',
    sourceId: '30000000-0000-4000-8000-000000000001',
    sourceVersion: 3,
    facts: { reference: 'SUP-NORTH' },
  });
  const recommendationId = await insertEvidence({
    caseId: spec.caseId,
    kind: 'ai_recommendation',
    sourceType: null,
    sourceId: null,
    sourceVersion: null,
    facts: {
      artifact: 'supply_recommendation',
      calculationEvidenceId: calculationId,
      recommendedOptionId: null,
      optionIds: [],
    },
  });
  if (spec.review !== false) {
    await insertEvidence({
      caseId: spec.caseId,
      kind: 'ai_recommendation',
      sourceType: null,
      sourceId: null,
      sourceVersion: null,
      facts: {
        artifact: 'verification_review',
        runId: spec.runId,
        recommendationEvidenceId: recommendationId,
        calculationEvidenceId: calculationId,
        mode: 'live',
        status: spec.status,
        verdict: spec.status,
        reasons: ['live_consequential'],
        findings: findingsFor(spec, calculationId, supplierId),
        evidenceIds: [calculationId, supplierId],
        blockedReason:
          spec.status === 'supported'
            ? null
            : spec.status === 'insufficient'
              ? 'REVIEW_INSUFFICIENT'
              : 'REVIEW_DISPUTED',
        reviewer: null,
      },
    });
  }
  await superuser.query(
    `INSERT INTO nexus.event_inbox (
       id, sandbox_id, consumer_name, event_id, event_type, producer, correlation_id,
       occurred_at, envelope, dispatch_state, received_at, updated_at
     ) VALUES ($1, $2, 'nexus.worker.events.v1', $3, 'nexus.case.created.v1', 'api', 'f29-e2e',
               clock_timestamp(), '{}'::jsonb, 'processed', clock_timestamp(), clock_timestamp())`,
    [spec.inboxId, SANDBOX_ID, spec.triggerEventId],
  );
  await superuser.query(
    `INSERT INTO nexus.workflow_runs (
       id, sandbox_id, case_id, inbox_id, trigger_event_id, trigger_event_type,
       definition_name, definition_version, status, ingress, ingress_hash, effective_at,
       wait_reason, policy_revision, model_revision, config_revision, prompt_revision,
       active_ms_limit, active_ms_used, deadline_at, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, 'nexus.case.created.v1', 'supply-v1', 'v1',
               $8, '{}'::jsonb, $6, '2026-11-02T09:00:00Z', $7::jsonb,
               'northstar-v1', 'replay-v1', 'models-default-2026-11-26', 'v1',
               300000, 300, clock_timestamp() + interval '1 day', clock_timestamp(),
               clock_timestamp())`,
    [
      spec.runId,
      SANDBOX_ID,
      spec.caseId,
      spec.inboxId,
      spec.triggerEventId,
      HASH,
      spec.runStatus === undefined || spec.runStatus === 'waiting_input'
        ? JSON.stringify({
            kind: 'human_input',
            prompt:
              'Independent review disputed. Correct the input or request reanalysis.',
          })
        : null,
      spec.runStatus ?? 'waiting_input',
    ],
  );
}

async function seedData(): Promise<void> {
  await superuser.query(
    `TRUNCATE TABLE
       nexus.workflow_jobs, nexus.workflow_steps, nexus.workflow_runs,
       nexus.event_inbox, nexus.evidence, nexus.audit_events, nexus.trace_events,
       nexus.cases, nexus.action_command_idempotency
     CASCADE`,
  );
  for (const spec of ALL_CASES) {
    await seedCase(spec);
  }
}

test.beforeAll(async () => {
  superuser = new PgClient(
    pgConfig(
      requiredEnv('NEXUS_TEST_SUPERUSER_USER'),
      requiredEnv('NEXUS_TEST_SUPERUSER_PASSWORD'),
    ),
  );
  await superuser.connect();
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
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
  await seedData();
});

test.afterAll(async () => {
  await seedPool?.end();
  await superuser?.end();
});

test('supported review shows deterministic and model checks with sources and no resolution', async ({
  page,
}) => {
  await signIn(page, 'f29.operator');
  await openVerification(page, SUPPORTED.caseId);
  await expect(page.getByTestId('verification-model')).toContainText('supported');
  await expect(page.getByTestId('verification-deterministic')).toContainText(
    'Passed before the independent review',
  );
  await expect(page.getByTestId('verification-reasons')).toContainText(
    'Live consequential recommendation',
  );
  await expect(page.getByTestId('verification-form')).toHaveCount(0);
  await expect(page.getByTestId('verification-closed')).toBeVisible();
  await expect(page.getByTestId('verification-closed')).toContainText(
    'correct the source input through the normal case controls',
  );
  await page.screenshot({
    path: path.join(SCREENSHOT_DIR, 'verification-supported.png'),
    fullPage: true,
  });
});

test('a review whose run no longer waits for input points at the trace, not a missing control', async ({
  page,
}) => {
  await signIn(page, 'f29.operator');
  await openVerification(page, ADVANCED.caseId);
  await expect(page.getByTestId('verification-form')).toHaveCount(0);
  const notice = page.getByTestId('verification-closed');
  await expect(notice).toBeVisible();
  await expect(notice).toContainText(
    'No resolution is available from this screen while the run is not waiting for human input.',
  );
  await expect(notice).not.toContainText('normal case controls');
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  await expect(page.getByTestId('input-supplier_name')).toHaveCount(0);
});

test('interpretive dispute exposes all allowed resolutions and records an acknowledgement', async ({
  page,
}) => {
  await signIn(page, 'f29.operator');
  await openVerification(page, ACK.caseId);
  await expect(page.getByTestId('verification-findings')).toContainText(
    'DELIVERY_INTERPRETATION',
  );
  await expect(page.getByTestId('verification-finding-sources')).toContainText(
    'enterprise supplier v3',
  );
  await expect(page.getByTestId('resolution-acknowledge')).toBeVisible();
  await expect(page.getByTestId('resolution-correct_input')).toBeVisible();
  await expect(page.getByTestId('resolution-reanalyse')).toBeVisible();
  await page.screenshot({
    path: path.join(SCREENSHOT_DIR, 'verification-disputed.png'),
    fullPage: true,
  });
  await page.getByTestId('resolution-acknowledge').check();
  await page.getByTestId('verification-reason').fill('The arrival interpretation is acceptable.');
  await page.getByTestId('verification-submit').click();
  await expect(page.getByTestId('verification-notice')).toContainText('acknowledgement');
  const run = await superuser.query<{ status: string }>(
    `SELECT status FROM nexus.workflow_runs WHERE id = $1`,
    [ACK.runId],
  );
  expect(run.rows[0]?.status).toBe('queued');
  const disagreement = await superuser.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM nexus.evidence
     WHERE case_id = $1 AND captured_facts->>'artifact' = 'verification_disagreement'`,
    [ACK.caseId],
  );
  expect(disagreement.rows[0]?.count).toBe(1);
});

test('safety dispute never offers acknowledgement and the server rejects a direct override', async ({
  page,
}) => {
  await signIn(page, 'f29.operator');
  await openVerification(page, SAFETY.caseId);
  await expect(page.getByTestId('resolution-acknowledge')).toHaveCount(0);
  await expect(page.getByTestId('resolution-correct_input')).toBeVisible();
  await expect(page.getByTestId('resolution-reanalyse')).toBeVisible();
  await page.screenshot({
    path: path.join(SCREENSHOT_DIR, 'verification-safety.png'),
    fullPage: true,
  });
  const result = await page.evaluate(
    async (input) => {
      const csrf = (await fetch('/api/v1/auth/csrf').then((response) =>
        response.json(),
      )) as { csrfToken: string };
      const response = await fetch(
        `/api/v1/cases/${input.caseId}/verification/disagreement`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-csrf-token': csrf.csrfToken,
            'idempotency-key': crypto.randomUUID(),
          },
          body: JSON.stringify({
            reason: 'Attempt to override a safety finding',
            resolution: 'acknowledge',
            fields: [],
          }),
        },
      );
      return { status: response.status, body: await response.json() };
    },
    { caseId: SAFETY.caseId },
  );
  expect(result.status).toBe(403);
  expect(result.body).toMatchObject({ code: 'FORBIDDEN' });
});

test('insufficient review requires a correction or reanalysis', async ({ page }) => {
  await signIn(page, 'f29.operator');
  await openVerification(page, INSUFFICIENT.caseId);
  await expect(page.getByTestId('verification-model')).toContainText('insufficient');
  await expect(page.getByTestId('verification-blocked-reason')).toContainText(
    'REVIEW_INSUFFICIENT',
  );
  await expect(page.getByTestId('resolution-acknowledge')).toHaveCount(0);
  await expect(page.getByTestId('resolution-correct_input')).toBeVisible();
  await expect(page.getByTestId('resolution-reanalyse')).toBeVisible();
  await page.screenshot({
    path: path.join(SCREENSHOT_DIR, 'verification-insufficient.png'),
    fullPage: true,
  });
  await page.getByTestId('resolution-correct_input').check();
  await page
    .getByTestId('verification-purchase_order_number')
    .fill('PO-2026-2002');
  await page
    .getByTestId('verification-reason')
    .fill('Corrected the purchase order from the supplier notice.');
  await page.getByTestId('verification-submit').click();
  await expect(page.getByTestId('verification-notice')).toContainText(
    'Correction recorded',
  );
  const disagreement = await superuser.query<{ resolution: string }>(
    `SELECT captured_facts->>'resolution' AS resolution FROM nexus.evidence
     WHERE case_id = $1 AND captured_facts->>'artifact' = 'verification_disagreement'`,
    [INSUFFICIENT.caseId],
  );
  expect(disagreement.rows[0]?.resolution).toBe('correct_input');
  const humanInput = await superuser.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM nexus.evidence
     WHERE case_id = $1 AND captured_facts->>'artifact' = 'supply_human_input'`,
    [INSUFFICIENT.caseId],
  );
  expect(humanInput.rows[0]?.count).toBe(1);
});

test('viewer can inspect the outcome but receives no resolution controls', async ({ page }) => {
  await signIn(page, 'f29.viewer');
  await openVerification(page, SAFETY.caseId);
  await expect(page.getByTestId('verification-readonly')).toBeVisible();
  await expect(page.getByTestId('verification-form')).toHaveCount(0);
  await expect(page.getByTestId('verification-findings')).toBeVisible();
  await page.screenshot({
    path: path.join(SCREENSHOT_DIR, 'verification-viewer.png'),
    fullPage: true,
  });
});

test('unrelated case actions do not produce a resolution banner', async ({ page }) => {
  await signIn(page, 'f29.operator');
  await page.goto(`/cases/${SUPPORTED.caseId}`);
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  await page.getByTestId('input-supplier_name').fill('Baltic Components OU');
  await page.getByTestId('input-reason').fill('Confirm the supplier for the review.');
  await page.getByTestId('input-submit').click();
  await expect(page.getByTestId('action-notice')).toBeVisible();
  await page.getByRole('tab', { name: 'Verification', exact: true }).click();
  await expect(page.getByTestId('verification-panel')).toBeVisible();
  await expect(page.getByTestId('verification-notice')).toHaveCount(0);
});

test('a failed run with an older review reports deterministic verification as not evaluated', async ({
  page,
}) => {
  await signIn(page, 'f29.operator');
  await openVerification(page, FAILED.caseId);
  await expect(page.getByTestId('verification-deterministic')).toContainText(
    'Not evaluated',
  );
  await expect(page.getByTestId('verification-deterministic')).not.toContainText(
    'Passed',
  );
  await expect(page.getByTestId('verification-form')).toHaveCount(0);
});

test('a queued re-verification reports deterministic verification as not evaluated', async ({
  page,
}) => {
  await signIn(page, 'f29.operator');
  await openVerification(page, REVERIFY.caseId);
  await expect(page.getByTestId('verification-deterministic')).toContainText(
    'Not evaluated',
  );
  await expect(page.getByTestId('verification-deterministic')).not.toContainText(
    'Passed',
  );
  await expect(page.getByTestId('verification-form')).toHaveCount(0);
});

test('no review artifact reports deterministic verification as not evaluated', async ({
  page,
}) => {
  await signIn(page, 'f29.operator');
  await openVerification(page, NO_REVIEW.caseId);
  await expect(page.getByTestId('verification-model')).toContainText(
    'Not required',
  );
  await expect(page.getByTestId('verification-deterministic')).toContainText(
    'Not evaluated',
  );
  await expect(page.getByTestId('verification-deterministic')).not.toContainText(
    'Passed',
  );
  await expect(page.getByTestId('verification-form')).toHaveCount(0);
});

test('verification panel and form remain keyboard and mobile accessible', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await signIn(page, 'f29.operator');
  await page.goto(`/cases/${DISPUTED.caseId}`);
  const tab = page.getByRole('tab', { name: 'Verification', exact: true });
  await tab.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('verification-panel')).toBeVisible();
  await page.getByTestId('resolution-correct_input').focus();
  await page.keyboard.press('Space');
  await expect(page.getByTestId('resolution-correct_input')).toBeChecked();
  await expect(page.getByLabel('Reason')).toBeVisible();
  await expect(page.getByLabel('Supplier name')).toBeVisible();
  await expect(page.getByTestId('verification-submit')).toBeVisible();
});
