import { randomUUID } from 'node:crypto';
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
const testPassword = 'f88-e2e-password-only';
const webPort = requiredEnv('NEXUS_E2E_PORT');
const webOrigin = `http://127.0.0.1:${webPort}`;
const HASH = 'a'.repeat(64);

const CASE_ID = 'f88c0000-0000-4000-8000-000000000001';
const INBOX_ID = 'f88e0000-0000-4000-8000-000000000001';
const TRIGGER_ID = 'f88e0000-0000-4000-8000-000000000002';
const RUN_ID = 'f88d0000-0000-4000-8000-000000000001';
const ACCOUNT_ID = 'f88a0000-0000-4000-8000-000000000001';
const CALL_ID = 'f88a0000-0000-4000-8000-000000000002';
const CONVERSATION_ID = 'f88c0000-0000-4000-8000-000000000003';
const ASSISTANT_RUN_ID = 'f88d0000-0000-4000-8000-000000000003';

const ATTRIBUTION = {
  requestedTransport: 'openrouter',
  requestedModel: 'anthropic/claude-haiku-5.5',
  upstreamConstraint: 'Anthropic',
  reportedProvider: 'Anthropic',
  reportedModel: 'anthropic/claude-haiku-5.5',
  providerRequestId: 'req-f88-e2e',
  invocationId: 'f88a0000-0000-4000-8000-000000000009',
  metadataIdentity: 'models-live-f88',
};

const USERS = [
  { username: 'f88.admin', displayName: 'F88 Admin', roles: ['admin', 'operator', 'viewer'] },
] as const;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:e2e F88`);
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
    application_name: 'f88-attribution-e2e',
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

async function seedData(): Promise<void> {
  await superuser.query(
    `TRUNCATE TABLE
       nexus.assistant_run_events, nexus.assistant_messages,
       nexus.assistant_runs, nexus.assistant_conversations,
       nexus.model_calls, nexus.budget_accounts, nexus.workflow_steps,
       nexus.workflow_runs, nexus.event_inbox, nexus.evidence, nexus.cases
     CASCADE`,
  );
  await superuser.query(
    `INSERT INTO nexus.sandboxes
       (id, name, status, business_effective_at, version, created_at, updated_at)
     VALUES ($1, 'F88 E2E sandbox', 'active', clock_timestamp(), 1,
             clock_timestamp(), clock_timestamp())
     ON CONFLICT (id) DO NOTHING`,
    [SANDBOX_ID],
  );
  await superuser.query(
    `UPDATE nexus.active_sandbox
     SET sandbox_id = $1, updated_at = clock_timestamp()
     WHERE singleton = true`,
    [SANDBOX_ID],
  );
  await superuser.query(
    `INSERT INTO nexus.cases (
       id, sandbox_id, title, summary, status, version, created_at, updated_at
     ) VALUES ($1, $2, 'F88 attribution case', 'A F88 attribution case.', 'resolved',
               1, clock_timestamp(), clock_timestamp())`,
    [CASE_ID, SANDBOX_ID],
  );
  await superuser.query(
    `INSERT INTO nexus.event_inbox (
       id, sandbox_id, consumer_name, event_id, event_type, producer, correlation_id,
       occurred_at, envelope, dispatch_state, received_at, updated_at
     ) VALUES ($1, $2, 'nexus.worker.events.v1', $3, 'nexus.case.created.v1', 'api',
               'f88-e2e', clock_timestamp(), '{}'::jsonb, 'processed',
               clock_timestamp(), clock_timestamp())`,
    [INBOX_ID, SANDBOX_ID, TRIGGER_ID],
  );
  await superuser.query(
    `INSERT INTO nexus.workflow_runs (
       id, sandbox_id, case_id, inbox_id, trigger_event_id, trigger_event_type,
       definition_name, definition_version, status, ingress, ingress_hash, effective_at,
       wait_reason, policy_revision, model_revision, config_revision, prompt_revision,
       active_ms_limit, active_ms_used, deadline_at, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, 'nexus.case.created.v1', 'supply-v1', 'v1',
               'completed', '{}'::jsonb, $6, '2026-11-02T09:00:00Z', NULL,
               'northstar-v1', 'replay-v1', 'models-live-f88', 'v1',
               300000, 300, clock_timestamp() + interval '1 day', clock_timestamp(),
               clock_timestamp())`,
    [RUN_ID, SANDBOX_ID, CASE_ID, INBOX_ID, TRIGGER_ID, HASH],
  );
  await superuser.query(
    `INSERT INTO nexus.budget_accounts (
       id, sandbox_id, owner_kind, owner_id, parent_account_id, depth,
       cap_microusd, used_microusd, reserved_microusd, state, created_at, updated_at
     ) VALUES ($1, $2, 'run', $3, NULL, 0, 100000, 3, 0, 'active',
               clock_timestamp(), clock_timestamp())`,
    [ACCOUNT_ID, SANDBOX_ID, RUN_ID],
  );
  await superuser.query(
    `INSERT INTO nexus.model_calls (
       id, sandbox_id, budget_account_id, gateway_invocation_id, physical_attempt,
       workflow_run_id, role, output_schema_id, schema_version, prompt_version,
       config_revision, provider, model, requested_model, requested_transport,
       upstream_constraint, model_metadata_identity, reported_provider, reported_model,
       provider_request_id, mode, replay_key, request_hash, state, reserved_microusd,
       settled_microusd, settled_basis, reservations, usage, failure_code,
       diagnostics, started_at, settled_at, created_at
     ) VALUES ($1, $2, $3, $4, 1, $5, 'write', 'evaluation.communication_draft.v1', 1,
               $6, 'models-live-f88', 'openrouter', 'anthropic/claude-haiku-5.5',
               'anthropic/claude-haiku-5.5', 'openrouter', 'Anthropic', 'models-live-f88',
               'Anthropic', 'anthropic/claude-haiku-5.5', 'req-f88-e2e', 'live', NULL,
               $6, 'settled', 5, 3, 'reported', $7::jsonb,
               '{"inputTokens":20,"outputTokens":10}'::jsonb, NULL, '[]'::jsonb,
               clock_timestamp(), clock_timestamp(), clock_timestamp())`,
    [
      CALL_ID,
      SANDBOX_ID,
      ACCOUNT_ID,
      randomUUID(),
      RUN_ID,
      HASH,
      JSON.stringify([{ accountId: ACCOUNT_ID, reservedMicrousd: '5' }]),
    ],
  );

  await superuser.query(
    `INSERT INTO nexus.assistant_conversations (
       id, sandbox_id, case_id, title, version, created_at, updated_at
     ) VALUES ($1, $2, $3, 'F88 attribution conversation', 1,
               clock_timestamp(), clock_timestamp())`,
    [CONVERSATION_ID, SANDBOX_ID, CASE_ID],
  );
  await superuser.query(
    `INSERT INTO nexus.assistant_runs (
       id, sandbox_id, conversation_id, case_id, status, mode, admission_id,
       config_revision, max_microusd, question, answer, citations,
       cost_amount_microusd, cost_basis, error_code, version, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, 'running', 'live', NULL, 'models-live-f88', 50000,
               'Which supplier supports this case?', 'The cited evidence supports it.',
               '[]'::jsonb, 3, 'reported', NULL, 1, clock_timestamp(), clock_timestamp())`,
    [ASSISTANT_RUN_ID, SANDBOX_ID, CONVERSATION_ID, CASE_ID],
  );
  await superuser.query(
    `INSERT INTO nexus.assistant_run_events (
       id, sandbox_id, run_id, sequence, event, data, created_at
     ) VALUES ($1, $2, $3, 1, 'final', $4::jsonb, clock_timestamp())`,
    [
      randomUUID(),
      SANDBOX_ID,
      ASSISTANT_RUN_ID,
      JSON.stringify({
        kind: 'final',
        answer: 'The cited evidence supports it.',
        abstained: false,
        citations: [],
        suggestedAction: null,
        mode: 'live',
        configRevision: 'models-live-f88',
        attribution: ATTRIBUTION,
        cost: { amountMicrousd: '3', basis: 'reported' },
      }),
    ],
  );
}

async function bindConversation(page: Page): Promise<void> {
  await page.addInitScript(
    (input) => {
      window.sessionStorage.setItem(
        `nexus.assistant.binding.${input.caseId}`,
        JSON.stringify({ conversationId: input.conversationId, runId: input.runId }),
      );
    },
    {
      caseId: CASE_ID,
      conversationId: CONVERSATION_ID,
      runId: ASSISTANT_RUN_ID,
    },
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
  await seedData();
});

test.afterAll(async () => {
  await seedPool?.end();
  await superuser?.end();
});

test('case workbench distinguishes requested from reported serving identity', async ({ page }) => {
  await signIn(page, 'f88.admin');
  await page.goto(`/cases/${CASE_ID}`);
  await expect(page.getByTestId('case-workbench')).toBeVisible();
  const attribution = page.getByTestId('run-provider-attribution');
  await expect(attribution).toContainText('anthropic/claude-haiku-5.5');
  await expect(attribution).toContainText('Anthropic');
  await expect(attribution).toContainText('req-f88-e2e');
});

test('admin usage shows requested routing and the reported identity', async ({ page }) => {
  await signIn(page, 'f88.admin');
  await page.goto('/admin/usage');
  await expect(page.getByTestId('usage-provider-reported').first()).toContainText(
    'Anthropic',
  );
  await expect(page.getByTestId('usage-provider-reported').first()).toContainText(
    'req-f88-e2e',
  );
});

test('assistant final event exposes the attribution honestly', async ({ page }) => {
  await signIn(page, 'f88.admin');
  await bindConversation(page);
  await page.goto(`/cases/${CASE_ID}`);
  await expect(page.getByTestId('case-workbench')).toBeVisible();
  await page.getByTestId('assistant-toggle').click();
  const attribution = page.getByTestId('assistant-attribution');
  await expect(attribution).toContainText('Requested anthropic/claude-haiku-5.5');
  await expect(attribution).toContainText('reported Anthropic');
  await expect(attribution).toContainText('req-f88-e2e');
});
