import { randomUUID, createHash } from 'node:crypto';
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
const testPassword = 'f47-e2e-password-only';
const webPort = requiredEnv('NEXUS_E2E_PORT');
const webOrigin = `http://127.0.0.1:${webPort}`;
const HASH = 'a'.repeat(64);

const CASE_CONVERSATION = 'f4700000-0000-4000-8000-000000000001';
const CASE_CLARIFICATION = 'f4700000-0000-4000-8000-000000000002';
const CASE_PROVISIONAL = 'f4700000-0000-4000-8000-000000000003';

const EVIDENCE_SNAPSHOT = 'f47e0000-0000-4000-8000-000000000001';

const CONVERSATION = 'f47c0000-0000-4000-8000-000000000001';
const ASSISTANT_RUN = 'f47a0000-0000-4000-8000-000000000001';
const USER_MESSAGE = 'f47a0000-0000-4000-8000-000000000011';
const ASSISTANT_MESSAGE = 'f47a0000-0000-4000-8000-000000000012';

const PROVISIONAL_CONVERSATION = 'f47c0000-0000-4000-8000-000000000003';
const PROVISIONAL_RUN = 'f47a0000-0000-4000-8000-000000000003';

const INBOX_A = 'e4700000-0000-4000-8000-000000000001';
const TRIGGER_A = 'a4700000-0000-4000-8000-000000000001';
const RUN_A = 'd4700000-0000-4000-8000-000000000001';
const INBOX_B = 'e4700000-0000-4000-8000-000000000002';
const TRIGGER_B = 'a4700000-0000-4000-8000-000000000002';
const RUN_B = 'd4700000-0000-4000-8000-000000000002';
const INBOX_C = 'e4700000-0000-4000-8000-000000000003';
const TRIGGER_C = 'a4700000-0000-4000-8000-000000000003';
const RUN_C = 'd4700000-0000-4000-8000-000000000003';

const PROPOSAL = 'f47b0000-0000-4000-8000-000000000001';
const REVISION = 'f47b0000-0000-4000-8000-000000000002';
const ITEM = 'f47b0000-0000-4000-8000-000000000003';

const ASSISTANT_ANSWER =
  'Supplier SUP-NORTH v3 supports this case. <img src=x onerror="window.__xss=1"> [forged](javascript:window.__xss=2)';

const USERS = [
  { username: 'f47.operator', displayName: 'F47 Operator', roles: ['operator', 'viewer'] },
] as const;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:e2e F47`);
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
    application_name: 'f47-assistant-panel-test',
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

async function bindConversation(
  page: Page,
  caseId: string,
  conversationId: string,
  runId: string,
): Promise<void> {
  await page.addInitScript(
    (input) => {
      window.sessionStorage.setItem(
        `nexus.assistant.binding.${input.caseId}`,
        JSON.stringify({ conversationId: input.conversationId, runId: input.runId }),
      );
    },
    { caseId, conversationId, runId },
  );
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

async function seedCase(id: string, title: string): Promise<void> {
  await superuser.query(
    `INSERT INTO nexus.cases
       (id, sandbox_id, title, summary, status, version, created_at, updated_at)
     VALUES ($1, $2, $3, 'F47 assistant panel case', 'needs_input', 2,
             clock_timestamp(), clock_timestamp())`,
    [id, SANDBOX_ID, title],
  );
}

async function seedEvidence(): Promise<void> {
  await superuser.query(
    `INSERT INTO nexus.evidence (
       id, sandbox_id, case_id, kind, source_status, source_system, source_type,
       source_id, source_version, source_sandbox_id, content_hash, locator,
       captured_facts, missing_reason, captured_at
     ) VALUES ($1, $2, $3, 'enterprise_snapshot', 'available', 'enterprise',
               'supplier', $4, 3, $2, $5, NULL, $6::jsonb, NULL, clock_timestamp())`,
    [
      EVIDENCE_SNAPSHOT,
      SANDBOX_ID,
      CASE_CONVERSATION,
      '30000000-0000-4000-8000-000000000001',
      createHash('sha256').update('f47-supplier-snapshot').digest('hex'),
      JSON.stringify({ reference: 'SUP-NORTH', name: 'Northstar Components' }),
    ],
  );
}

async function seedWorkflowRun(input: {
  readonly runId: string;
  readonly inboxId: string;
  readonly triggerId: string;
  readonly caseId: string;
  readonly status: string;
  readonly waitPrompt: string | null;
}): Promise<void> {
  await superuser.query(
    `INSERT INTO nexus.event_inbox (
       id, sandbox_id, consumer_name, event_id, event_type, producer, correlation_id,
       occurred_at, envelope, dispatch_state, received_at, updated_at
     ) VALUES ($1, $2, 'nexus.worker.events.v1', $3, 'nexus.case.created.v1', 'api',
               'f47-e2e', clock_timestamp(), '{}'::jsonb, 'processed', clock_timestamp(),
               clock_timestamp())`,
    [input.inboxId, SANDBOX_ID, input.triggerId],
  );
  await superuser.query(
    `INSERT INTO nexus.workflow_runs (
       id, sandbox_id, case_id, inbox_id, trigger_event_id, trigger_event_type,
       definition_name, definition_version, status, ingress, ingress_hash, effective_at,
       wait_reason, policy_revision, model_revision, config_revision, prompt_revision,
       active_ms_limit, active_ms_used, deadline_at, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, 'nexus.case.created.v1', 'supply-v1', 'v1',
               $6, '{}'::jsonb, $7, '2026-11-02T09:00:00Z', $8::jsonb,
               'northstar-v1', 'replay-v1', 'models-default-2026-11-26', 'v1',
               300000, 300, clock_timestamp() + interval '1 day', clock_timestamp(),
               clock_timestamp())`,
    [
      input.runId,
      SANDBOX_ID,
      input.caseId,
      input.inboxId,
      input.triggerId,
      input.status,
      HASH,
      input.waitPrompt === null
        ? null
        : JSON.stringify({ kind: 'human_input', prompt: input.waitPrompt }),
    ],
  );
}

async function seedProposal(): Promise<void> {
  const items = [
    {
      itemId: ITEM,
      dependsOnItemIds: [],
      baseExpectedVersions: [],
      target: {
        system: 'nexus',
        type: 'case',
        id: CASE_CONVERSATION,
        version: 2,
      },
      evidenceIds: [EVIDENCE_SNAPSHOT],
      payload: {
        kind: 'case.add_internal_note',
        caseId: CASE_CONVERSATION,
        text: 'Draft internal note from the supplied context.',
      },
    },
  ];
  await superuser.query(
    `INSERT INTO nexus.action_proposals (
       id, sandbox_id, case_id, current_revision_id, status, has_procurement,
       created_by_kind, created_by_id, version, created_at, updated_at
     ) VALUES ($1, $2, $3, NULL, 'draft', false, 'workflow', 'supply-v1', 1,
               clock_timestamp(), clock_timestamp())`,
    [PROPOSAL, SANDBOX_ID, CASE_CONVERSATION],
  );
  await superuser.query(
    `INSERT INTO nexus.action_revisions (
       id, sandbox_id, proposal_id, revision_number, state, plan_hash, items,
       required_roles, aggregate_impact_minor, is_procurement, policy_revision,
       policy_content_hash, rationale, authored_by_kind, authored_by_id,
       authored_by_roles, expires_at, created_at, updated_at
     ) VALUES ($1, $2, $3, 1, 'draft', $4, $5::jsonb, '["operator"]'::jsonb, NULL,
               false, 'northstar-v1', $6, 'Draft context for the assistant panel.',
               'workflow', 'supply-v1', '[]'::jsonb,
               clock_timestamp() + interval '1 day', clock_timestamp(), clock_timestamp())`,
    [
      REVISION,
      SANDBOX_ID,
      PROPOSAL,
      'b'.repeat(64),
      JSON.stringify(items),
      'c'.repeat(64),
    ],
  );
  await superuser.query(
    `UPDATE nexus.action_proposals
     SET current_revision_id = $1
     WHERE id = $2`,
    [REVISION, PROPOSAL],
  );
  await superuser.query(
    `INSERT INTO nexus.action_revision_evidence (sandbox_id, revision_id, evidence_id)
     VALUES ($1, $2, $3)`,
    [SANDBOX_ID, REVISION, EVIDENCE_SNAPSHOT],
  );
}

async function seedConversation(input: {
  readonly conversationId: string;
  readonly caseId: string;
  readonly title: string;
}): Promise<void> {
  await superuser.query(
    `INSERT INTO nexus.assistant_conversations (
       id, sandbox_id, case_id, title, version, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, 2, clock_timestamp(), clock_timestamp())`,
    [input.conversationId, SANDBOX_ID, input.caseId, input.title],
  );
}

async function seedAssistantRun(input: {
  readonly runId: string;
  readonly conversationId: string;
  readonly caseId: string;
  readonly status: string;
  readonly question: string;
  readonly answer: string | null;
  readonly citations: unknown;
  readonly costMinor: string | null;
  readonly costBasis: string | null;
}): Promise<void> {
  await superuser.query(
    `INSERT INTO nexus.assistant_runs (
       id, sandbox_id, conversation_id, case_id, status, mode, question,
       idempotency_key, answer, citations, cost_amount_microusd, cost_basis,
       error_code, version, started_at, completed_at, cancelled_at, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, 'replay', $6, $7, $8, $9::jsonb, $10, $11,
               NULL, 3, clock_timestamp(), clock_timestamp(), NULL, clock_timestamp(),
               clock_timestamp())`,
    [
      input.runId,
      SANDBOX_ID,
      input.conversationId,
      input.caseId,
      input.status,
      input.question,
      randomUUID(),
      input.answer,
      JSON.stringify(input.citations),
      input.costMinor,
      input.costBasis,
    ],
  );
}

async function insertAssistantEvent(input: {
  readonly runId: string;
  readonly sequence: number;
  readonly event: string;
  readonly data: unknown;
}): Promise<void> {
  await superuser.query(
    `INSERT INTO nexus.assistant_run_events (
       id, sandbox_id, run_id, sequence, event, data, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, clock_timestamp())`,
    [randomUUID(), SANDBOX_ID, input.runId, input.sequence, input.event, JSON.stringify(input.data)],
  );
}

async function seedData(): Promise<void> {
  await superuser.query(
    `TRUNCATE TABLE
       nexus.assistant_run_events, nexus.assistant_messages, nexus.assistant_runs,
       nexus.assistant_conversations, nexus.action_revision_evidence,
       nexus.action_revisions, nexus.action_proposals, nexus.workflow_jobs,
       nexus.workflow_steps, nexus.workflow_runs, nexus.event_inbox, nexus.evidence,
       nexus.audit_events, nexus.trace_events, nexus.cases
     CASCADE`,
  );

  await seedCase(CASE_CONVERSATION, 'F47 assisted supply case');
  await seedCase(CASE_CLARIFICATION, 'F47 clarification case');
  await seedCase(CASE_PROVISIONAL, 'F47 provisional stream case');
  await seedEvidence();
  await seedProposal();
  await seedWorkflowRun({
    runId: RUN_A,
    inboxId: INBOX_A,
    triggerId: TRIGGER_A,
    caseId: CASE_CONVERSATION,
    status: 'waiting_input',
    waitPrompt: 'Supplier notice is incomplete. Record the exact missing fields.',
  });
  await seedWorkflowRun({
    runId: RUN_B,
    inboxId: INBOX_B,
    triggerId: TRIGGER_B,
    caseId: CASE_CLARIFICATION,
    status: 'waiting_input',
    waitPrompt: 'The supplier notice does not identify the purchase order.',
  });
  await seedWorkflowRun({
    runId: RUN_C,
    inboxId: INBOX_C,
    triggerId: TRIGGER_C,
    caseId: CASE_PROVISIONAL,
    status: 'running',
    waitPrompt: null,
  });

  const citation = {
    evidenceId: EVIDENCE_SNAPSHOT,
    label: 'Supplier snapshot SUP-NORTH',
  };
  await seedConversation({
    conversationId: CONVERSATION,
    caseId: CASE_CONVERSATION,
    title: 'F47 source-backed question',
  });
  await seedAssistantRun({
    runId: ASSISTANT_RUN,
    conversationId: CONVERSATION,
    caseId: CASE_CONVERSATION,
    status: 'completed',
    question: 'Which supplier snapshot supports this case?',
    answer: ASSISTANT_ANSWER,
    citations: [citation],
    costMinor: '0',
    costBasis: 'replay',
  });
  await superuser.query(
    `INSERT INTO nexus.assistant_messages (
       id, sandbox_id, conversation_id, run_id, role, content, citations, created_at
     ) VALUES ($1, $2, $3, $4, 'user', $5, '[]'::jsonb, clock_timestamp()),
              ($6, $2, $3, $4, 'assistant', $7, $8::jsonb, clock_timestamp())`,
    [
      USER_MESSAGE,
      SANDBOX_ID,
      CONVERSATION,
      ASSISTANT_RUN,
      'Which supplier snapshot supports this case?',
      ASSISTANT_MESSAGE,
      ASSISTANT_ANSWER,
      JSON.stringify([citation]),
    ],
  );
  await insertAssistantEvent({
    runId: ASSISTANT_RUN,
    sequence: 1,
    event: 'status',
    data: { kind: 'status', status: 'running', message: 'Assistant is investigating' },
  });
  await insertAssistantEvent({
    runId: ASSISTANT_RUN,
    sequence: 2,
    event: 'tool',
    data: {
      kind: 'tool',
      toolName: 'cases.search',
      ok: true,
      summary: 'One current case matched.',
      evidenceIds: [EVIDENCE_SNAPSHOT],
    },
  });
  await insertAssistantEvent({
    runId: ASSISTANT_RUN,
    sequence: 3,
    event: 'text_delta',
    data: {
      kind: 'text_delta',
      text: 'Supplier snapshot SUP-NORTH supports this case.',
      provisional: true,
    },
  });
  await insertAssistantEvent({
    runId: ASSISTANT_RUN,
    sequence: 4,
    event: 'final',
    data: {
      kind: 'final',
      answer: ASSISTANT_ANSWER,
      abstained: false,
      citations: [citation],
      suggestedAction: {
        kind: 'propose_action',
        summary: 'Review the current draft in the approval center.',
      },
      mode: 'replay',
      cost: { amountMicrousd: '0', basis: 'replay' },
    },
  });

  await seedConversation({
    conversationId: PROVISIONAL_CONVERSATION,
    caseId: CASE_PROVISIONAL,
    title: 'F47 provisional stream',
  });
  await seedAssistantRun({
    runId: PROVISIONAL_RUN,
    conversationId: PROVISIONAL_CONVERSATION,
    caseId: CASE_PROVISIONAL,
    status: 'running',
    question: 'What is the current status?',
    answer: null,
    citations: [],
    costMinor: null,
    costBasis: null,
  });
  await insertAssistantEvent({
    runId: PROVISIONAL_RUN,
    sequence: 1,
    event: 'status',
    data: { kind: 'status', status: 'running', message: 'Assistant is investigating' },
  });
  await insertAssistantEvent({
    runId: PROVISIONAL_RUN,
    sequence: 2,
    event: 'text_delta',
    data: {
      kind: 'text_delta',
      text: 'A provisional sentence that must not be announced token by token.',
      provisional: true,
    },
  });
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
  await seedData();
});

test.afterAll(async () => {
  await seedPool?.end();
  await superuser?.end();
});

test('source-backed answer, safe rendering, citations and draft navigation', async ({ page }) => {
  await signIn(page, 'f47.operator');
  await bindConversation(page, CASE_CONVERSATION, CONVERSATION, ASSISTANT_RUN);
  await page.goto(`/cases/${CASE_CONVERSATION}`);
  await expect(page.getByTestId('case-workbench')).toBeVisible();
  await page.getByTestId('assistant-toggle').click();

  await expect(page.getByTestId('assistant-panel')).toBeVisible();
  await expect(page.getByTestId('assistant-messages')).toContainText(
    'Which supplier snapshot supports this case?',
  );
  await expect(page.getByTestId('assistant-message-text').last()).toContainText(
    'Supplier SUP-NORTH v3 supports this case.',
  );
  await expect(page.getByTestId('assistant-last-run')).toContainText('Replay');
  await expect(page.getByTestId('assistant-cost')).toContainText('zero actual spend');

  // Model text is escaped: no HTML element and no markdown link becomes real.
  await expect(page.getByTestId('assistant-messages').locator('img')).toHaveCount(0);
  await expect(page.getByTestId('assistant-messages').locator('script')).toHaveCount(0);
  await expect(
    page.getByTestId('assistant-panel').locator('a[href^="javascript:"]'),
  ).toHaveCount(0);
  expect(
    await page.evaluate(() => (window as { __xss?: unknown }).__xss),
  ).toBeUndefined();

  // A current draft is described informationally with navigation to the real flow.
  await expect(page.getByTestId('descriptor-approval')).toContainText('Information only');
  const draftLink = page.getByTestId('approval-card-link');
  await expect(draftLink).toHaveAttribute('href', '/approvals');
  await expect(
    page.getByTestId('assistant-panel').getByRole('button', { name: /approve/i }),
  ).toHaveCount(0);

  const citation = page.getByTestId('assistant-citation').first();
  await expect(citation).toHaveAttribute(
    'href',
    `/cases/${CASE_CONVERSATION}?evidence=${EVIDENCE_SNAPSHOT}`,
  );
  await citation.click();
  await expect(page).toHaveURL(
    `${webOrigin}/cases/${CASE_CONVERSATION}?evidence=${EVIDENCE_SNAPSHOT}`,
  );
  await expect(page.getByTestId('evidence-panel')).toBeVisible();
  await expect(page.getByTestId('evidence-facts')).toContainText('SUP-NORTH');
});

test('clarification descriptor records a real server-validated input revision', async ({ page }) => {
  await signIn(page, 'f47.operator');
  await page.goto(`/cases/${CASE_CLARIFICATION}`);
  await expect(page.getByTestId('case-workbench')).toBeVisible();
  await page.getByTestId('assistant-toggle').click();
  const clarification = page.getByTestId('descriptor-clarification');
  await expect(clarification).toBeVisible();
  await page.getByTestId('descriptor-field-supplier_name').fill('Baltic Components OU');
  await page
    .getByTestId('descriptor-reason')
    .fill('Exact supplier name from the operator review.');
  await page.getByTestId('descriptor-submit').click();
  await expect(page.getByTestId('assistant-clarification-notice')).toContainText(
    'server-validated revision',
  );

  const evidence = await superuser.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM nexus.evidence
     WHERE case_id = $1 AND captured_facts->>'artifact' = 'supply_human_input'`,
    [CASE_CLARIFICATION],
  );
  expect(evidence.rows[0]?.count).toBe(1);
  const run = await superuser.query<{ status: string }>(
    `SELECT status FROM nexus.workflow_runs WHERE id = $1`,
    [RUN_B],
  );
  expect(run.rows[0]?.status).toBe('queued');
});

test('provisional text is visible but not a live announcement, and cancellation is explicit', async ({
  page,
}) => {
  await signIn(page, 'f47.operator');
  await bindConversation(page, CASE_PROVISIONAL, PROVISIONAL_CONVERSATION, PROVISIONAL_RUN);
  await page.goto(`/cases/${CASE_PROVISIONAL}`);
  await expect(page.getByTestId('case-workbench')).toBeVisible();
  await page.getByTestId('assistant-toggle').click();

  const provisional = page.getByTestId('assistant-provisional');
  await expect(provisional).toBeVisible();
  await expect(provisional).toContainText('must not be announced token by token');
  await expect(provisional).toHaveAttribute('aria-live', 'off');
  await expect(page.getByTestId('assistant-announcement')).toHaveCount(0);
  await expect(page.getByTestId('assistant-connection')).toContainText('live');

  await page.getByTestId('assistant-cancel').click();
  await expect(page.getByTestId('assistant-cancel-message')).toContainText(
    'Cancellation recorded',
  );
  const run = await superuser.query<{ status: string }>(
    `SELECT status FROM nexus.assistant_runs WHERE id = $1`,
    [PROVISIONAL_RUN],
  );
  expect(run.rows[0]?.status).toBe('cancelled');
});

test('assistant panel saves focus and closes on Escape at mobile width', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await signIn(page, 'f47.operator');
  await page.goto(`/cases/${CASE_CONVERSATION}`);
  const toggle = page.getByTestId('assistant-toggle');
  await toggle.click();
  await expect(page.getByTestId('assistant-question')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('assistant-panel')).toHaveCount(0);
  await expect(toggle).toBeFocused();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1,
  );
  expect(overflow).toBe(false);
});
