import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page, type Request } from '@playwright/test';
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
const testPassword = 'f50-e2e-password-only';
const webPort = requiredEnv('NEXUS_E2E_PORT');
const webOrigin = `http://127.0.0.1:${webPort}`;
const SECRET_CANARY = 'f50-canary-token-must-not-appear';
const HASH = 'a'.repeat(64);

const CASE_ID = 'f5000000-0000-4000-8000-000000000001';
const INBOX_ID = 'f5000000-0000-4000-8000-000000000002';
const RUN_ID = 'f5000000-0000-4000-8000-000000000003';
const ACCOUNT_ID = 'f5000000-0000-4000-8000-000000000010';

const USERS = [
  {
    username: 'f50.admin',
    displayName: 'F50 Admin',
    roles: ['admin', 'viewer'],
  },
  { username: 'f50.operator', displayName: 'F50 Operator', roles: ['operator', 'viewer'] },
  { username: 'f50.viewer', displayName: 'F50 Viewer', roles: ['viewer'] },
] as const;

const EXTERNAL_REQUESTS: string[] = [];

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:e2e F50`);
  }
  return value;
}

function trackExternal(request: Request): void {
  const url = new URL(request.url());
  if (
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    url.hostname !== '127.0.0.1' &&
    url.hostname !== 'localhost'
  ) {
    EXTERNAL_REQUESTS.push(request.url());
  }
}

async function signIn(page: Page, username: string): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(testPassword);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(`${webOrigin}/`);
  await expect(page.getByTestId('account-name')).toBeVisible();
}

/**
 * The streamed app-shell fallback is a separate <main>. Wait until React has
 * replaced it before matching page content so a strict locator cannot match
 * both the fallback and the resolved page during a slow stream.
 */
async function gotoSettled(page: Page, path: string): Promise<void> {
  await page.goto(path, { waitUntil: 'networkidle' });
  await expect(page.getByTestId('loading-state')).toHaveCount(0);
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

async function seedModelValidation(): Promise<void> {
  await superuser.query(
    `INSERT INTO nexus.model_config_validations (
       id, sandbox_id, config_revision, config_hash, mode, status, key_configured,
       config_content, route_checks, privacy_zdr_only, privacy_attested_at,
       privacy_attested_by, privacy_attestation_source, expires_at, validated_at,
       created_at, updated_at, version
     ) VALUES (
       $1, $2, 'live-f50-e2e', $3, 'live', 'candidate', true,
       $4::jsonb, '[]'::jsonb, false, NULL, NULL, NULL, NULL, NULL,
       clock_timestamp(), clock_timestamp(), 1
     ) ON CONFLICT (id) DO NOTHING`,
    [
      'f5000000-0000-4000-8000-000000000020',
      SANDBOX_ID,
      'b'.repeat(64),
      JSON.stringify({
        revision: 'live-f50-e2e',
        mode: 'live',
        roles: {
          classify: {
            provider: 'azure',
            model: 'anthropic/claude-haiku-5.5',
            promptVersion: 'v1',
          },
        },
        apiKey: SECRET_CANARY,
      }),
    ],
  );
}

async function seedLedger(): Promise<void> {
  await superuser.query(
    `INSERT INTO nexus.budget_accounts (
       id, sandbox_id, owner_kind, owner_id, parent_account_id, depth,
       cap_microusd, used_microusd, reserved_microusd, state, created_at, updated_at
     ) VALUES ($1, $2, 'run', 'f50-account', NULL, 0, 200000, 150, 120, 'active',
               clock_timestamp(), clock_timestamp()) ON CONFLICT (id) DO NOTHING`,
    [ACCOUNT_ID, SANDBOX_ID],
  );
  const calls = [
    {
      id: 'f5000000-0000-4000-8000-000000000031',
      mode: 'live',
      state: 'settled',
      reserved: '100',
      settled: '120',
      basis: 'reported',
      role: 'classify',
      attempt: 1,
    },
    {
      id: 'f5000000-0000-4000-8000-000000000032',
      mode: 'live',
      state: 'settled',
      reserved: '40',
      settled: '30',
      basis: 'estimated',
      role: 'verify',
      attempt: 2,
    },
    {
      id: 'f5000000-0000-4000-8000-000000000033',
      mode: 'replay',
      state: 'settled',
      reserved: '0',
      settled: '0',
      basis: 'replay',
      role: 'analyse',
      attempt: 1,
    },
    {
      id: 'f5000000-0000-4000-8000-000000000034',
      mode: 'live',
      state: 'reserved',
      reserved: '50',
      settled: null,
      basis: null,
      role: 'write',
      attempt: 1,
    },
    {
      id: 'f5000000-0000-4000-8000-000000000035',
      mode: 'live',
      state: 'uncertain',
      reserved: '70',
      settled: null,
      basis: null,
      role: 'write',
      attempt: 2,
    },
  ];
  for (const call of calls) {
    await superuser.query(
      `INSERT INTO nexus.model_calls (
         id, sandbox_id, budget_account_id, gateway_invocation_id, physical_attempt,
         role, output_schema_id, schema_version, prompt_version, config_revision,
         provider, model, mode, replay_key, request_hash, state, reserved_microusd,
         settled_microusd, settled_basis, reservations, usage, failure_code,
         diagnostics, started_at, settled_at, created_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, 'document.classification.v1', 1, $7, 'f50-scenario',
         $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::jsonb, $18::jsonb, NULL,
         '[]'::jsonb, clock_timestamp(), clock_timestamp(), clock_timestamp()
       ) ON CONFLICT (id) DO NOTHING`,
      [
        call.id,
        SANDBOX_ID,
        ACCOUNT_ID,
        randomUUID(),
        call.attempt,
        call.role,
        HASH,
        call.mode === 'replay' ? 'replay' : 'azure',
        call.mode === 'replay' ? 'replay-v1' : 'anthropic/claude-haiku-5.5',
        call.mode,
        call.mode === 'replay' ? 'c'.repeat(64) : null,
        'd'.repeat(64),
        call.state,
        call.reserved,
        call.settled,
        call.basis,
        JSON.stringify([{ accountId: ACCOUNT_ID, reservedMicrousd: call.reserved }]),
        call.mode === 'live' ? JSON.stringify({ inputTokens: 10, outputTokens: 5 }) : null,
      ],
    );
  }
}

async function seedPinnedRun(): Promise<void> {
  await superuser.query(
    `INSERT INTO nexus.cases
       (id, sandbox_id, title, summary, status, version, created_at, updated_at)
     VALUES ($1, $2, 'F50 pinned case', 'F50 pinned case', 'new', 1,
             clock_timestamp(), clock_timestamp()) ON CONFLICT (id) DO NOTHING`,
    [CASE_ID, SANDBOX_ID],
  );
  const eventId = randomUUID();
  await superuser.query(
    `INSERT INTO nexus.event_inbox
       (id, sandbox_id, consumer_name, event_id, event_type, producer,
        correlation_id, causation_id, occurred_at, envelope, dispatch_state,
        attempt_count, next_attempt_at, received_at, updated_at)
     VALUES ($1, $2, 'nexus.worker.events.v1', $3, 'nexus.case.created.v1', 'api',
             'f50-e2e', NULL, clock_timestamp(), '{}'::jsonb, 'scheduled', 0,
             clock_timestamp(), clock_timestamp(), clock_timestamp())
     ON CONFLICT (id) DO NOTHING`,
    [INBOX_ID, SANDBOX_ID, eventId],
  );
  await superuser.query(
    `INSERT INTO nexus.workflow_runs (
       id, sandbox_id, case_id, inbox_id, trigger_event_id, trigger_event_type,
       definition_name, definition_version, status, ingress, ingress_hash, effective_at,
       wait_reason, policy_revision, model_revision, config_revision, prompt_revision,
       active_ms_limit, active_ms_used, deadline_at, cancel_requested, resume_cause,
       cancel_cause, partial_effects, last_error, version, created_at, updated_at
     ) VALUES (
       $1, $2, $3, $4, $5, 'nexus.case.created.v1',
       'supply-v1', 'v1', 'queued', '{}'::jsonb, $6, clock_timestamp(),
       NULL, 'northstar-v1', 'none', 'f11-test-v1', NULL,
       300000, 0, clock_timestamp() + interval '1 hour', false, NULL, NULL,
       '[]'::jsonb, NULL, 0, clock_timestamp(), clock_timestamp()
     ) ON CONFLICT (id) DO NOTHING`,
    [RUN_ID, SANDBOX_ID, CASE_ID, INBOX_ID, eventId, HASH],
  );
}

test.beforeAll(async () => {
  superuser = new PgClient({
    host: requiredEnv('NEXUS_TEST_PG_HOST'),
    port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
    database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    user: requiredEnv('NEXUS_TEST_SUPERUSER_USER'),
    password: requiredEnv('NEXUS_TEST_SUPERUSER_PASSWORD'),
    connectionTimeoutMillis: 5000,
  });
  await superuser.connect();
  const migrator = new PgClient({
    host: requiredEnv('NEXUS_TEST_PG_HOST'),
    port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
    database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    user: requiredEnv('NEXUS_TEST_NEXUS_MIGRATOR_USER'),
    password: requiredEnv('NEXUS_TEST_NEXUS_MIGRATOR_PASSWORD'),
    connectionTimeoutMillis: 5000,
  });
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
  await seedModelValidation();
  await seedLedger();
  await seedPinnedRun();
});

test.afterAll(async () => {
  await seedPool?.end();
  await superuser?.end();
});

test.beforeEach(async ({ page }) => {
  page.on('request', trackExternal);
});

test('viewer and operator are denied model and cost administration', async ({ page }) => {
  for (const username of ['f50.viewer', 'f50.operator']) {
    await signIn(page, username);
    await gotoSettled(page, '/admin/models');
    // A streamed shell can transiently contribute a second copy before React
    // reconciles it; the denial itself is what this test asserts.
    await expect(page.getByTestId('admin-denied').first()).toBeVisible();
    await gotoSettled(page, '/admin/usage');
    await expect(page.getByTestId('admin-denied').first()).toBeVisible();
    const status = await page.evaluate(async () => {
      const response = await fetch('/api/v1/admin/models', {
        cache: 'no-store',
        credentials: 'same-origin',
      });
      return response.status;
    });
    expect(status).toBe(403);
    const write = await page.evaluate(async () => {
      const csrfResponse = await fetch('/api/v1/auth/csrf', {
        cache: 'no-store',
        credentials: 'same-origin',
      });
      const csrf = (await csrfResponse.json()) as { csrfToken?: string };
      const response = await fetch('/api/v1/admin/limits/revisions', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrf.csrfToken ?? '',
          'idempotency-key': crypto.randomUUID(),
        },
        body: JSON.stringify({
          revision: 'operator-write',
          config: { maxActiveMs: 1000, maxStepAttempts: 1 },
        }),
      });
      return response.status;
    });
    expect(write).toBe(403);
    await page.goto('/');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(`${webOrigin}/login`);
  }
  expect(EXTERNAL_REQUESTS).toEqual([]);
});

test('admin inspects configuration and cost without leaking a secret', async ({ page }) => {
  await signIn(page, 'f50.admin');
  await gotoSettled(page, '/admin/models');
  await expect(page.getByTestId('admin-models')).toBeVisible();
  await expect(page.getByTestId('admin-validation')).toBeVisible();
  await expect(page.getByTestId('admin-role-classify')).toContainText(
    'azure/anthropic/claude-haiku-5.5',
  );
  await expect(page.getByTestId('admin-role-classify')).toContainText('live azure');
  await expect(page.getByText('f11-test-v1', { exact: false })).toBeVisible();
  await expect(page.getByTestId('capability-disabled-reason')).toContainText(
    'candidate',
  );

  const html = await page.content();
  expect(html).not.toContain(SECRET_CANARY);
  expect(html).not.toContain('OPENROUTER_API_KEY');
  const scripts = await page.evaluate(() =>
    Array.from(document.querySelectorAll('script[src]'))
      .map((script) => script.getAttribute('src') ?? '')
      .filter((source) => source !== ''),
  );
  for (const source of scripts) {
    const absolute = source.startsWith('http')
      ? source
      : `${webOrigin}${source.startsWith('/') ? '' : '/'}${source}`;
    if (!absolute.startsWith(webOrigin)) {
      continue;
    }
    const body = await page.evaluate(async (url) => {
      const response = await fetch(url, { credentials: 'same-origin' });
      return response.text();
    }, absolute);
    expect(body).not.toContain(SECRET_CANARY);
    expect(body).not.toContain('OPENROUTER_API_KEY');
  }

  await gotoSettled(page, '/admin/usage');
  await expect(page.getByTestId('usage-totals')).toBeVisible();
  await expect(page.getByTestId('usage-calls')).toContainText('5 / 1 / 4');
  await expect(page.getByTestId('usage-replay-cost')).toContainText('$0.000000');
  await expect(page.getByTestId('usage-reported-cost')).toContainText('$0.000120');
  await expect(page.getByTestId('usage-estimated-cost')).toContainText('$0.000030');
  await expect(page.getByTestId('usage-reserved')).toContainText('$0.000050');
  await expect(page.getByTestId('usage-uncertain')).toContainText('$0.000070');
  await expect(
    page.getByRole('rowheader', { name: 'azure/anthropic/claude-haiku-5.5' }),
  ).toBeVisible();
  expect(EXTERNAL_REQUESTS).toEqual([]);
});

test('admin rejects unsafe changes and activates a bounded revision', async ({ page }) => {
  await signIn(page, 'f50.admin');

  const unsafe = await page.evaluate(async () => {
    const csrfResponse = await fetch('/api/v1/auth/csrf', {
      cache: 'no-store',
      credentials: 'same-origin',
    });
    const csrf = (await csrfResponse.json()) as { csrfToken?: string };
    const headers = {
      'content-type': 'application/json',
      'x-csrf-token': csrf.csrfToken ?? '',
      'idempotency-key': crypto.randomUUID(),
    };
    const aboveCeiling = await fetch('/api/v1/admin/limits/revisions', {
      method: 'POST',
      credentials: 'same-origin',
      headers,
      body: JSON.stringify({
        revision: 'too-high',
        config: { maxActiveMs: 600000, maxStepAttempts: 2 },
      }),
    });
    const disableApproval = await fetch('/api/v1/admin/limits/revisions', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { ...headers, 'idempotency-key': crypto.randomUUID() },
      body: JSON.stringify({
        revision: 'disable-approval',
        config: { maxActiveMs: 60000, maxStepAttempts: 2 },
        approvalRequired: false,
      }),
    });
    const unknownModel = await fetch('/api/v1/admin/models/revisions', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { ...headers, 'idempotency-key': crypto.randomUUID() },
      body: JSON.stringify({
        configRevision: 'unknown-model',
        mode: 'live',
        chatModel: 'unknown/model',
        verifyModel: 'anthropic/claude-sonnet-5.5',
        embedModel: 'openai/text-embedding-3-small',
        fallbackModel: null,
      }),
    });
    return {
      aboveCeiling: aboveCeiling.status,
      disableApproval: disableApproval.status,
      unknownModel: unknownModel.status,
    };
  });
  expect(unsafe.aboveCeiling).toBe(400);
  expect(unsafe.disableApproval).toBe(400);
  expect(unsafe.unknownModel).toBe(400);

  await gotoSettled(page, '/admin/models');
  await expect(page.getByTestId('admin-models')).toBeVisible();
  await page.getByTestId('admin-model-revision').fill('f50-e2e-model');
  await page.getByTestId('admin-chat-model').selectOption('anthropic/claude-haiku-5.5');
  await page.getByTestId('admin-verify-model').selectOption('anthropic/claude-sonnet-5.5');
  await page
    .getByTestId('admin-embed-model')
    .selectOption('openai/text-embedding-3-small');
  await page.getByTestId('admin-model-submit').click();
  await expect(page.getByTestId('admin-models-notice')).toContainText('candidate');
  await expect(page.getByTestId('admin-validation')).toContainText('f50-e2e-model');

  await gotoSettled(page, '/admin/workflows');
  await expect(page.getByTestId('admin-workflows')).toBeVisible();
  await page.getByTestId('admin-limit-revision').fill('f50-e2e-limits');
  await page.getByTestId('admin-limit-active-ms').fill('120000');
  await page.getByTestId('admin-limit-step-attempts').fill('2');
  await page.getByTestId('admin-limit-submit').click();
  await expect(page.getByTestId('admin-limits-notice')).toContainText('candidate');
  await expect(page.getByTestId('admin-limit-row-f50-e2e-limits')).toContainText('candidate');

  const stale = await page.evaluate(async () => {
    const csrfResponse = await fetch('/api/v1/auth/csrf', {
      cache: 'no-store',
      credentials: 'same-origin',
    });
    const csrf = (await csrfResponse.json()) as { csrfToken?: string };
    const list = await fetch('/api/v1/admin/limits', {
      cache: 'no-store',
      credentials: 'same-origin',
    });
    const view = (await list.json()) as {
      revisions: Array<{ id: string; revision: string }>;
    };
    const candidate = view.revisions.find((revision) => revision.revision === 'f50-e2e-limits');
    if (!candidate) {
      return 0;
    }
    const response = await fetch(
      `/api/v1/admin/limits/revisions/${candidate.id}/activate`,
      {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrf.csrfToken ?? '',
          'idempotency-key': crypto.randomUUID(),
          'if-match': '99',
        },
        body: '{}',
      },
    );
    return response.status;
  });
  expect(stale).toBe(409);

  await page.getByTestId('admin-limit-activate-f50-e2e-limits').click();
  await expect(page.getByTestId('admin-limits-notice')).toContainText('is active');
  await expect(page.getByTestId('admin-limit-row-f50-e2e-limits')).toContainText('active');

  await gotoSettled(page, '/admin/models');
  await expect(page.getByText('f11-test-v1', { exact: false })).toBeVisible();
  expect(EXTERNAL_REQUESTS).toEqual([]);
});

test('the administration pages remain operable at 360px', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await signIn(page, 'f50.admin');
  for (const path of ['/admin/models', '/admin/usage', '/admin/workflows']) {
    await page.goto(path);
    await expect(page.getByRole('main')).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(2);
  }
});
