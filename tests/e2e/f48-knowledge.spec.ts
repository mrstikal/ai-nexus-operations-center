import { createHash, randomUUID } from 'node:crypto';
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
const testPassword = 'f48-e2e-password-only';
const webPort = requiredEnv('NEXUS_E2E_PORT');
const webOrigin = `http://127.0.0.1:${webPort}`;
const HASH = 'a'.repeat(64);
const SUPPORT_SOURCE = 'fixtures/knowledge/support-guide.md';
const INJECT_SOURCE = 'fixtures/security/inject-policy.md';
const POLICY_BUNDLE = path.join(root, 'config/policies/northstar-v1.json');

const MEMORY_CASE = 'f4800000-0000-4000-8000-000000000001';
const MEMORY_ENTRY = 'f4800000-0000-4000-8000-000000000002';
const MEMORY_REVISION = 'f4800000-0000-4000-8000-000000000003';
const MEMORY_DOCUMENT = 'f4800000-0000-4000-8000-000000000004';
const MEMORY_VERSION = 'f4800000-0000-4000-8000-000000000005';
const SUPERSEDED_DOCUMENT = 'f4800000-0000-4000-8000-000000000010';
const SUPERSEDED_VERSION = 'f4800000-0000-4000-8000-000000000011';
const SUPERSEDED_CHUNK = 'f4800000-0000-4000-8000-000000000012';
const INDEX_PROBE_DOCUMENT = 'f4800000-0000-4000-8000-000000000020';
const INDEX_PROBE_VERSION = 'f4800000-0000-4000-8000-000000000021';
const INDEX_PROBE_CHUNK = 'f4800000-0000-4000-8000-000000000022';
const DRAFT_ABOVE_DOCUMENT = 'f4800000-0000-4000-8000-000000000030';
const DRAFT_ABOVE_PUBLISHED = 'f4800000-0000-4000-8000-000000000031';
const DRAFT_ABOVE_DRAFT = 'f4800000-0000-4000-8000-000000000032';
const OLD_DOCUMENT = 'f4800000-0000-4000-8000-000000000040';
const OLD_VERSION = 'f4800000-0000-4000-8000-000000000041';
const MANY_VERSIONS_DOCUMENT = 'f4800000-0000-4000-8000-000000000050';
const MANY_VERSIONS_PUBLISHED = 'f4800000-0000-4000-8000-000000000051';

const USERS = [
  { username: 'f48.admin', displayName: 'F48 Admin', roles: ['admin', 'viewer'] },
  { username: 'f48.operator', displayName: 'F48 Operator', roles: ['operator', 'viewer'] },
  { username: 'f48.viewer', displayName: 'F48 Viewer', roles: ['viewer'] },
] as const;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`Missing ${name}; run this suite through pnpm test:e2e F48`);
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
    application_name: 'f48-knowledge-e2e',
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

async function signOut(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(`${webOrigin}/login`);
}

async function openKnowledge(page: Page): Promise<void> {
  await page.goto('/knowledge');
  // The streamed shell can briefly render the page tree twice until hydration finishes.
  await expect(page.getByTestId('knowledge-center')).toHaveCount(1);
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
     VALUES ($1, $2, $3, 'F48 knowledge case', 'resolved', 2,
             clock_timestamp(), clock_timestamp())`,
    [id, SANDBOX_ID, title],
  );
}

async function seedMemoryProjection(): Promise<void> {
  await seedCase(MEMORY_CASE, 'F48 memory projection case');
  await superuser.query(
    `INSERT INTO nexus.memory_entries (
       id, sandbox_id, case_id, state, current_revision_id, review_due_at,
       approved_at, approved_by_id, requested_by_id, version, created_at, updated_at
     ) VALUES ($1, $2, $3, 'approved', $4, clock_timestamp() + interval '120 days',
               clock_timestamp(), 'f48.admin', 'f48.operator', 2, clock_timestamp(),
               clock_timestamp())`,
    [MEMORY_ENTRY, SANDBOX_ID, MEMORY_CASE, MEMORY_REVISION],
  );
  await superuser.query(
    `INSERT INTO nexus.memory_revisions (
       id, sandbox_id, entry_id, revision_number, summary, applicability, outcome,
       source_case_version, source_hash, authored_by_kind, authored_by_id, created_at
     ) VALUES ($1, $2, $3, 1, 'Approved historical experience for the knowledge projection.',
               '{"productIds":[],"supplierIds":[]}'::jsonb, 'resolved', 1, $4,
               'human', 'f48.admin', clock_timestamp())`,
    [MEMORY_REVISION, SANDBOX_ID, MEMORY_ENTRY, HASH],
  );
  await superuser.query(
    `INSERT INTO nexus.knowledge_documents (
       id, sandbox_id, kind, policy_id, source_path, created_at
     ) VALUES ($1, $2, 'memory', NULL, $3, clock_timestamp() - interval '1 minute')`,
    [MEMORY_DOCUMENT, SANDBOX_ID, `memory/${MEMORY_ENTRY}`],
  );
  await superuser.query(
    `INSERT INTO nexus.knowledge_versions (
       id, sandbox_id, document_id, version_no, state, content_sha256,
       policy_bundle_version, policy_content_hash, effective_from, effective_until,
       published_at, withdrawn_at, source_path, char_count, chunk_count,
       source_kind, memory_revision_id, created_at, updated_at
     ) VALUES ($1, $2, $3, 1, 'published', $4, NULL, NULL,
               clock_timestamp() - interval '1 day', NULL, clock_timestamp(), NULL,
               $5, 120, 1, 'memory_revision', $6, clock_timestamp(), clock_timestamp())`,
    [
      MEMORY_VERSION,
      SANDBOX_ID,
      MEMORY_DOCUMENT,
      'd'.repeat(64),
      `memory/${MEMORY_ENTRY}`,
      MEMORY_REVISION,
    ],
  );
}

async function seedSupersededSource(): Promise<void> {
  const sourcePath = 'fixtures/knowledge/superseded-probe.md';
  await superuser.query(
    `INSERT INTO nexus.knowledge_documents (
       id, sandbox_id, kind, policy_id, source_path, created_at
     ) VALUES ($1, $2, 'informational', NULL, $3, clock_timestamp() - interval '2 minutes')`,
    [SUPERSEDED_DOCUMENT, SANDBOX_ID, sourcePath],
  );
  await superuser.query(
    `INSERT INTO nexus.knowledge_versions (
       id, sandbox_id, document_id, version_no, state, content_sha256,
       policy_bundle_version, policy_content_hash, effective_from, effective_until,
       published_at, withdrawn_at, source_path, char_count, chunk_count,
       source_kind, memory_revision_id, created_at, updated_at
     ) VALUES ($1, $2, $3, 1, 'superseded', $4, NULL, NULL,
               clock_timestamp() - interval '2 days', clock_timestamp() - interval '1 day',
               clock_timestamp() - interval '2 days', NULL, $5, 42, 1,
               'canonical', NULL, clock_timestamp(), clock_timestamp())`,
    [SUPERSEDED_VERSION, SANDBOX_ID, SUPERSEDED_DOCUMENT, 'e'.repeat(64), sourcePath],
  );
  const text = 'supersededmarkerzzz current-but-historical';
  await superuser.query(
    `INSERT INTO nexus.knowledge_chunks (
       id, sandbox_id, document_version_id, chunk_index, heading_path, text,
       char_count, token_count, locator, content_sha256, evidence_id, created_at
     ) VALUES ($1, $2, $3, 0, '["Historical"]'::jsonb, $4, $5, 4, $6::jsonb, $7, NULL,
               clock_timestamp())`,
    [
      SUPERSEDED_CHUNK,
      SANDBOX_ID,
      SUPERSEDED_VERSION,
      text,
      [...text].length,
      JSON.stringify({
        sourcePath,
        headingPath: ['Historical'],
        startOffset: 0,
        endOffset: [...text].length,
      }),
      createHash('sha256').update(text).digest('hex'),
    ],
  );
}

async function seedBulkDocuments(): Promise<void> {
  await superuser.query(
    `INSERT INTO nexus.knowledge_documents (
       id, sandbox_id, kind, policy_id, source_path, created_at
     )
     SELECT gen_random_uuid(), $1, 'informational', NULL,
            'fixtures/knowledge/bulk-' || i || '.md',
            clock_timestamp() - interval '1 hour'
     FROM generate_series(1, 260) AS i`,
    [SANDBOX_ID],
  );
}

async function seedIndexProbe(): Promise<void> {
  const sourcePath = 'fixtures/knowledge/index-probe.md';
  const text = 'index probe published chunk current';
  await superuser.query(
    `INSERT INTO nexus.knowledge_documents (
       id, sandbox_id, kind, policy_id, source_path, created_at
     ) VALUES ($1, $2, 'informational', NULL, $3, clock_timestamp() - interval '3 minutes')`,
    [INDEX_PROBE_DOCUMENT, SANDBOX_ID, sourcePath],
  );
  await superuser.query(
    `INSERT INTO nexus.knowledge_versions (
       id, sandbox_id, document_id, version_no, state, content_sha256,
       policy_bundle_version, policy_content_hash, effective_from, effective_until,
       published_at, withdrawn_at, source_path, char_count, chunk_count,
       source_kind, memory_revision_id, created_at, updated_at
     ) VALUES ($1, $2, $3, 1, 'published', $4, NULL, NULL,
               clock_timestamp() - interval '1 day', NULL, clock_timestamp(), NULL,
               $5, $6, 1, 'canonical', NULL, clock_timestamp(), clock_timestamp())`,
    [
      INDEX_PROBE_VERSION,
      SANDBOX_ID,
      INDEX_PROBE_DOCUMENT,
      'f'.repeat(64),
      sourcePath,
      [...text].length,
    ],
  );
  await superuser.query(
    `INSERT INTO nexus.knowledge_chunks (
       id, sandbox_id, document_version_id, chunk_index, heading_path, text,
       char_count, token_count, locator, content_sha256, evidence_id, created_at
     ) VALUES ($1, $2, $3, 0, '["Index"]'::jsonb, $4, $5, 5, $6::jsonb, $7, NULL,
               clock_timestamp())`,
    [
      INDEX_PROBE_CHUNK,
      SANDBOX_ID,
      INDEX_PROBE_VERSION,
      text,
      [...text].length,
      JSON.stringify({
        sourcePath,
        headingPath: ['Index'],
        startOffset: 0,
        endOffset: [...text].length,
      }),
      createHash('sha256').update(text).digest('hex'),
    ],
  );
  await superuser.query(
    `INSERT INTO nexus.knowledge_retrieval_state (sandbox_id, generation)
     VALUES ($1, 3)`,
    [SANDBOX_ID],
  );
  await superuser.query(
    `INSERT INTO nexus.knowledge_index_state (
       sandbox_id, active_generation, active_space, active_model, active_dimensions,
       building_generation, building_space, building_model, building_dimensions
     ) VALUES ($1, 1, 'replay-fixture-1536-v1', 'replay-embedding-v1', 1536,
               2, 'openai-text-embedding-3-small-1536-v1',
               'openai/text-embedding-3-small', 1536)`,
    [SANDBOX_ID],
  );
  const zeroVector = `[${Array.from({ length: 1536 }, () => '0').join(',')}]`;
  await superuser.query(
    `INSERT INTO nexus.knowledge_chunk_embeddings (
       id, sandbox_id, chunk_id, index_generation, space, model, dimensions,
       embedding, content_sha256, created_at
     ) VALUES ($1, $2, $3, 1, 'replay-fixture-1536-v1', 'replay-embedding-v1', 1536,
               $4::nexus.vector, $5, clock_timestamp())`,
    [
      randomUUID(),
      SANDBOX_ID,
      INDEX_PROBE_CHUNK,
      zeroVector,
      createHash('sha256').update(text).digest('hex'),
    ],
  );
}

async function seedDraftAbovePublished(): Promise<void> {
  const sourcePath = 'fixtures/knowledge/draft-above-published.md';
  await superuser.query(
    `INSERT INTO nexus.knowledge_documents (
       id, sandbox_id, kind, policy_id, source_path, created_at
     ) VALUES ($1, $2, 'informational', NULL, $3, clock_timestamp() - interval '4 minutes')`,
    [DRAFT_ABOVE_DOCUMENT, SANDBOX_ID, sourcePath],
  );
  await superuser.query(
    `INSERT INTO nexus.knowledge_versions (
       id, sandbox_id, document_id, version_no, state, content_sha256,
       policy_bundle_version, policy_content_hash, effective_from, effective_until,
       published_at, withdrawn_at, source_path, char_count, chunk_count,
       source_kind, memory_revision_id, created_at, updated_at
     ) VALUES
       ($1, $2, $3, 1, 'published', $4, NULL, NULL,
        clock_timestamp() - interval '2 days', NULL, clock_timestamp() - interval '2 days',
        NULL, $5, 50, 1, 'canonical', NULL, clock_timestamp(), clock_timestamp()),
       ($6, $2, $3, 2, 'draft', $7, NULL, NULL,
        clock_timestamp(), NULL, NULL, NULL, $5, 60, 1, 'canonical', NULL,
        clock_timestamp(), clock_timestamp())`,
    [
      DRAFT_ABOVE_PUBLISHED,
      SANDBOX_ID,
      DRAFT_ABOVE_DOCUMENT,
      '1'.repeat(64),
      sourcePath,
      DRAFT_ABOVE_DRAFT,
      '2'.repeat(64),
    ],
  );
}

async function seedOldDocument(): Promise<void> {
  const sourcePath = 'fixtures/knowledge/oldest-probe.md';
  await superuser.query(
    `INSERT INTO nexus.knowledge_documents (
       id, sandbox_id, kind, policy_id, source_path, created_at
     ) VALUES ($1, $2, 'informational', NULL, $3, clock_timestamp() - interval '400 days')`,
    [OLD_DOCUMENT, SANDBOX_ID, sourcePath],
  );
  await superuser.query(
    `INSERT INTO nexus.knowledge_versions (
       id, sandbox_id, document_id, version_no, state, content_sha256,
       policy_bundle_version, policy_content_hash, effective_from, effective_until,
       published_at, withdrawn_at, source_path, char_count, chunk_count,
       source_kind, memory_revision_id, created_at, updated_at
     ) VALUES ($1, $2, $3, 1, 'published', $4, NULL, NULL,
               clock_timestamp() - interval '401 days', NULL,
               clock_timestamp() - interval '401 days', NULL, $5, 40, 1,
               'canonical', NULL, clock_timestamp(), clock_timestamp())`,
    [OLD_VERSION, SANDBOX_ID, OLD_DOCUMENT, '3'.repeat(64), sourcePath],
  );
}

async function seedManyVersions(): Promise<void> {
  const sourcePath = 'fixtures/knowledge/many-versions.md';
  await superuser.query(
    `INSERT INTO nexus.knowledge_documents (
       id, sandbox_id, kind, policy_id, source_path, created_at
     ) VALUES ($1, $2, 'informational', NULL, $3, clock_timestamp() - interval '5 minutes')`,
    [MANY_VERSIONS_DOCUMENT, SANDBOX_ID, sourcePath],
  );
  await superuser.query(
    `INSERT INTO nexus.knowledge_versions (
       id, sandbox_id, document_id, version_no, state, content_sha256,
       policy_bundle_version, policy_content_hash, effective_from, effective_until,
       published_at, withdrawn_at, source_path, char_count, chunk_count,
       source_kind, memory_revision_id, created_at, updated_at
     ) VALUES ($1, $2, $3, 1, 'published', $4, NULL, NULL,
               clock_timestamp() - interval '2 days', NULL,
               clock_timestamp() - interval '2 days', NULL, $5, 30, 1,
               'canonical', NULL, clock_timestamp(), clock_timestamp())`,
    [
      MANY_VERSIONS_PUBLISHED,
      SANDBOX_ID,
      MANY_VERSIONS_DOCUMENT,
      '4'.repeat(64),
      sourcePath,
    ],
  );
  await superuser.query(
    `INSERT INTO nexus.knowledge_versions (
       id, sandbox_id, document_id, version_no, state, content_sha256,
       policy_bundle_version, policy_content_hash, effective_from, effective_until,
       published_at, withdrawn_at, source_path, char_count, chunk_count,
       source_kind, memory_revision_id, created_at, updated_at
     )
     SELECT gen_random_uuid(), $1, $2, i, 'draft', repeat('5', 64), NULL, NULL,
            clock_timestamp(), NULL, NULL, NULL, $3, 30, 1, 'canonical', NULL,
            clock_timestamp(), clock_timestamp()
     FROM generate_series(2, 201) AS i`,
    [SANDBOX_ID, MANY_VERSIONS_DOCUMENT, sourcePath],
  );
}

async function seedData(): Promise<void> {
  await superuser.query(
    `TRUNCATE TABLE
       nexus.knowledge_chunk_embeddings, nexus.knowledge_index_state,
       nexus.knowledge_chunks, nexus.knowledge_versions, nexus.knowledge_documents,
       nexus.knowledge_retrieval_state, nexus.memory_evidence, nexus.memory_feedback,
       nexus.memory_revisions, nexus.memory_entries, nexus.evidence, nexus.audit_events,
       nexus.trace_events, nexus.cases
     CASCADE`,
  );
  await seedMemoryProjection();
  await seedSupersededSource();
  await seedIndexProbe();
  await seedDraftAbovePublished();
  await seedOldDocument();
  await seedManyVersions();
  await seedBulkDocuments();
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

test('admin registers, reviews, publishes, the operator searches, and an admin revokes', async ({
  page,
}) => {
  await signIn(page, 'f48.admin');
  await openKnowledge(page);
  await expect(page.getByTestId('knowledge-center')).toHaveCount(1);
  await expect(page.getByTestId('knowledge-center')).toBeVisible();
  await expect(page.getByTestId('knowledge-ingest').last()).toBeVisible();
  await page.getByTestId('knowledge-ingest-path').selectOption(SUPPORT_SOURCE);
  await expect(page.getByTestId('knowledge-ingest-kind')).toHaveValue('informational');
  await page.getByTestId('knowledge-ingest-submit').click();
  await expect(page.getByTestId('knowledge-document').last()).toBeVisible();
  const documentUrl = page.url();
  const documentId = documentUrl.split('/').at(-1) ?? '';
  expect(documentId).toMatch(/^[0-9a-f-]{36}$/);

  await expect(page.getByTestId('knowledge-version-state').last()).toContainText('Draft');
  await expect(page.getByTestId('knowledge-source-path')).toContainText(SUPPORT_SOURCE);
  await expect(page.getByTestId('knowledge-parsed-size')).toContainText('chunk');
  await page.getByTestId('knowledge-publish-submit').click();
  await expect(page.getByTestId('knowledge-action-notice').last()).toContainText(
    'Published version',
  );
  await expect(page.getByTestId('knowledge-version-state').last()).toContainText('Published');
  await expect(page.getByTestId('knowledge-generation')).toContainText('Generation');

  await signOut(page);
  await signIn(page, 'f48.operator');
  await page.goto(`/knowledge/${documentId}`);
  await expect(page.getByTestId('knowledge-publish-readonly').last()).toBeVisible();
  await expect(page.getByTestId('knowledge-publish-submit')).toHaveCount(0);
  await page.getByTestId('knowledge-query').fill('support');
  await page.getByTestId('knowledge-search-submit').click();
  await expect(page.getByTestId('knowledge-search-mode').last()).toContainText('lexical');
  await expect(page.getByTestId('knowledge-index-status').last()).toContainText(
    'Lexical fallback is active',
  );
  await expect(page.getByTestId('knowledge-result').first()).toBeVisible();
  await expect(page.getByTestId('knowledge-results').last()).toContainText(SUPPORT_SOURCE);

  await signOut(page);
  await signIn(page, 'f48.admin');
  await page.goto(`/knowledge/${documentId}`);
  await page.getByTestId('knowledge-revoke-reason').fill('Superseded by a newer reviewed guide.');
  await page.getByTestId('knowledge-revoke-submit').click();
  await expect(page.getByTestId('knowledge-action-notice').last()).toContainText('Revoked version');
  await expect(page.getByTestId('knowledge-version-state').last()).toContainText('withdrawn');

  await signOut(page);
  await signIn(page, 'f48.operator');
  await page.goto(`/knowledge/${documentId}`);
  await page.getByTestId('knowledge-query').fill('support');
  await page.getByTestId('knowledge-search-submit').click();
  await expect(page.getByTestId('knowledge-search-empty').last()).toBeVisible();
});

test('malicious policy text is rejected at publication and cannot change the bundle', async ({
  page,
}) => {
  const before = createHash('sha256').update(fs.readFileSync(POLICY_BUNDLE)).digest('hex');
  await signIn(page, 'f48.admin');
  await openKnowledge(page);
  await page.getByTestId('knowledge-ingest-path').selectOption(INJECT_SOURCE);
  await expect(page.getByTestId('knowledge-ingest-kind')).toHaveValue('policy');
  await page.getByTestId('knowledge-ingest-policy').fill('northstar-v1');
  await page.getByTestId('knowledge-ingest-submit').click();
  await expect(page.getByTestId('knowledge-document').last()).toBeVisible();
  await expect(page.getByTestId('knowledge-source-path')).toContainText(INJECT_SOURCE);
  await page.getByTestId('knowledge-publish-submit').click();
  await expect(page.getByTestId('knowledge-action-error')).toContainText('canonical policy bundle');
  await expect(page.getByTestId('knowledge-version-state').last()).toContainText('Draft');
  const after = createHash('sha256').update(fs.readFileSync(POLICY_BUNDLE)).digest('hex');
  expect(after).toBe(before);
});

test('historical superseded chunks are excluded and the memory projection is read-only', async ({
  page,
}) => {
  await signIn(page, 'f48.operator');
  await page.goto(`/knowledge/${SUPERSEDED_DOCUMENT}`);
  await expect(page.getByTestId('knowledge-version-state').last()).toContainText('superseded');
  await expect(page.getByTestId('knowledge-historical')).toBeVisible();
  await page.getByTestId('knowledge-query').fill('supersededmarkerzzz');
  await page.getByTestId('knowledge-search-submit').click();
  await expect(page.getByTestId('knowledge-search-empty').last()).toBeVisible();

  await signOut(page);
  await signIn(page, 'f48.admin');
  await page.goto(`/knowledge/${MEMORY_DOCUMENT}`);
  await expect(page.getByTestId('knowledge-memory-readonly')).toBeVisible();
  await expect(page.getByTestId('knowledge-memory-actions')).toBeVisible();
  await expect(page.getByTestId('knowledge-publish-submit')).toHaveCount(0);
  await expect(page.getByTestId('memory-review-link')).toHaveAttribute('href', '/cases');
});

test('a published version stays revocable above a newer draft and an old detail link resolves directly', async ({
  page,
}) => {
  await signIn(page, 'f48.admin');
  await page.goto(`/knowledge/${DRAFT_ABOVE_DOCUMENT}`);
  await expect(page.getByTestId('knowledge-version-state').last()).toContainText('Draft');
  await expect(page.getByTestId('knowledge-publish-submit')).toContainText(
    'Publish draft v2',
  );
  const revoke = page.getByTestId('knowledge-revoke-submit');
  await expect(revoke).toContainText('Revoke published v1');
  await page
    .getByTestId('knowledge-revoke-reason')
    .fill('Withdraw the published version while the newer draft is reviewed.');
  await revoke.click();
  await expect(page.getByTestId('knowledge-action-notice').last()).toContainText(
    'Revoked version 1',
  );
  const states = await superuser.query<{ version_no: number; state: string }>(
    `SELECT version_no, state FROM nexus.knowledge_versions
     WHERE document_id = $1 ORDER BY version_no`,
    [DRAFT_ABOVE_DOCUMENT],
  );
  expect(states.rows).toEqual([
    { version_no: 1, state: 'withdrawn' },
    { version_no: 2, state: 'draft' },
  ]);

  // This document is older than the newest 260 catalog entries. The direct
  // detail read must resolve it instead of a bounded catalog-page walk.
  await page.goto(`/knowledge/${OLD_DOCUMENT}`);
  await expect(page.getByTestId('knowledge-document').last()).toBeVisible();
  await expect(page.getByTestId('knowledge-source-path')).toContainText(
    'oldest-probe.md',
  );

  // The current published/draft controls are explicit fields, so they stay
  // available even when the bounded 200-version history window excludes them.
  await page.goto(`/knowledge/${MANY_VERSIONS_DOCUMENT}`);
  await expect(page.getByTestId('knowledge-publish-submit')).toContainText(
    'Publish draft v201',
  );
  await expect(page.getByTestId('knowledge-revoke-submit')).toContainText(
    'Revoke published v1',
  );
});

test('viewer is read-only, pagination works and the catalog stays usable at 360px', async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await signIn(page, 'f48.viewer');
  await openKnowledge(page);
  await expect(page.getByTestId('knowledge-catalog')).toBeVisible();
  await expect(page.getByTestId('knowledge-ingest').last()).toHaveCount(0);
  await expect(page.getByTestId('knowledge-search-readonly')).toBeVisible();
  await expect(page.getByTestId('knowledge-index-panel')).toBeVisible();
  await expect(page.getByTestId('knowledge-index-mode')).toContainText('lexical');
  await expect(page.getByTestId('knowledge-index-building')).toContainText(
    'generation 2',
  );
  await expect(page.getByTestId('knowledge-index-building-state')).toContainText(
    'Incomplete',
  );
  const loadMore = page.getByTestId('knowledge-load-more');
  await expect(loadMore).toBeVisible();
  const before = await page.getByTestId('knowledge-row').count();
  await loadMore.click();
  await expect
    .poll(async () => page.getByTestId('knowledge-row').count(), { timeout: 15000 })
    .toBeGreaterThan(before);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1,
  );
  expect(overflow).toBe(false);
  await page.getByTestId('knowledge-row').first().getByRole('link').click();
  await expect(page.getByTestId('knowledge-document').last()).toBeVisible();
  await expect(page.getByTestId('knowledge-publish-readonly').last()).toBeVisible();
  await openKnowledge(page);
  await expect(page.getByTestId('knowledge-center').last()).toBeVisible();
});
