import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import type { Client } from 'pg';
import { RoleSchema, type Role } from '@nexus/contracts';
import { hashPassword } from '@nexus/application/identity/passwords';
import { createNexusDb, createNexusPool } from '@nexus/db/connection';
import { applyMigrations, loadMigrations } from '@nexus/db/migrate';
import { createIdentityUser } from '@nexus/db/repositories/identity';

// F63 browser/content-security gate: a document is inert text, downloads are
// authenticated attachments with a restrictive CSP, foreign document content is
// never disclosed, and the viewer page spawns no frame, object, embed or worker.

const { Client: PgClient } = pg;
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const sandboxId = '00000000-0000-4000-8000-000000000001';
const testPassword = 'f63-e2e-password-only';
const webPort = requiredEnv('NEXUS_E2E_PORT');
const webOrigin = `http://127.0.0.1:${webPort}`;
const blobRoot = path.resolve('.data/e2e-blobs');
const storageKey = randomUUID();
const foreignStorageKey = randomUUID();
let activeDocumentId = '';
let foreignDocumentId = '';
let superuser: Client;
let seedPool: ReturnType<typeof createNexusPool> | null = null;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value === 'string' && value !== '') {
    return value;
  }
  throw new Error(`Missing ${name}; run this suite through pnpm test:e2e F63`);
}

function pgConfig(user: string, password: string) {
  return {
    host: requiredEnv('NEXUS_TEST_PG_HOST'),
    port: Number(requiredEnv('NEXUS_TEST_PG_PORT')),
    database: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    user,
    password,
    application_name: 'f63-content-security',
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

function documentBytes(label: string): Buffer {
  return Buffer.from(
    [
      `${label} source text.`,
      '<script>window.__f63Xss = 1</script>',
      '<img src=x onerror=window.__f63Xss=1>',
      'https://evil.example/f63-remote.png',
      'file:///etc/passwd',
      'The text is inert and must never become executable markup.',
    ].join('\n'),
    'utf8',
  );
}

async function seedDocument(input: {
  readonly sandboxId: string;
  readonly filename: string;
  readonly label: string;
  readonly storageKey: string;
}): Promise<{ documentId: string; versionId: string; bytes: Buffer }> {
  const bytes = documentBytes(input.label);
  const blobDirectory = path.join(blobRoot, 'blobs', input.storageKey.slice(0, 2));
  mkdirSync(blobDirectory, { recursive: true });
  writeFileSync(path.join(blobDirectory, input.storageKey), bytes);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const blobId = randomUUID();
  const documentId = randomUUID();
  const versionId = randomUUID();
  await superuser.query(
    `INSERT INTO nexus.blobs
       (id, sandbox_id, sha256, size_bytes, media_type, storage_key, state)
     VALUES ($1, $2, $3, $4, 'text/plain', $5, 'available')`,
    [blobId, input.sandboxId, sha256, bytes.byteLength, input.storageKey],
  );
  await superuser.query(
    `INSERT INTO nexus.documents
       (id, sandbox_id, case_id, status, version)
     VALUES ($1, $2, NULL, 'ready', 1)`,
    [documentId, input.sandboxId],
  );
  await superuser.query(
    `INSERT INTO nexus.document_versions
       (id, sandbox_id, document_id, version_no, blob_id, filename, media_type,
        size_bytes, sha256, status, page_count, parser_version)
     VALUES ($1, $2, $3, 1, $4, $5, 'text/plain', $6, $7, 'ready', 1, 'f63-e2e')`,
    [versionId, input.sandboxId, documentId, blobId, input.filename, bytes.byteLength, sha256],
  );
  await superuser.query(
    `INSERT INTO nexus.document_page_texts
       (id, sandbox_id, document_version_id, page_no, text, char_count)
     VALUES ($1, $2, $3, 1, $4, $5)`,
    [randomUUID(), input.sandboxId, versionId, bytes.toString('utf8'), bytes.byteLength],
  );
  return { documentId, versionId, bytes };
}

test.describe.configure({ mode: 'serial', timeout: 180_000 });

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
  await superuser.query(
    `INSERT INTO nexus.sandboxes
       (id, name, status, business_effective_at, version, created_at, updated_at)
     VALUES ($1, 'F63 browser sandbox', 'active', '2026-11-02T09:00:00Z', 1,
             clock_timestamp(), clock_timestamp())
     ON CONFLICT (id) DO NOTHING`,
    [sandboxId],
  );
  await superuser.query(
    `UPDATE nexus.active_sandbox
     SET sandbox_id = $1, updated_at = clock_timestamp()
     WHERE singleton = true`,
    [sandboxId],
  );
  const foreignSandbox = randomUUID();
  await superuser.query(
    `INSERT INTO nexus.sandboxes
       (id, name, status, business_effective_at, version, created_at, updated_at)
     VALUES ($1, 'F63 foreign sandbox', 'active', '2026-11-02T09:00:00Z', 1,
             clock_timestamp(), clock_timestamp())`,
    [foreignSandbox],
  );
  const active = await seedDocument({
    sandboxId,
    filename: '../../etc/passwd <img src=x>.txt',
    label: 'F63 hostile active',
    storageKey,
  });
  activeDocumentId = active.documentId;
  const foreign = await seedDocument({
    sandboxId: foreignSandbox,
    filename: 'foreign.txt',
    label: 'F63 FOREIGN SECRET',
    storageKey: foreignStorageKey,
  });
  foreignDocumentId = foreign.documentId;

  seedPool = createNexusPool('api', {
    NEXUS_DB_HOST: requiredEnv('NEXUS_TEST_PG_HOST'),
    NEXUS_DB_PORT: requiredEnv('NEXUS_TEST_PG_PORT'),
    NEXUS_DB_NAME: requiredEnv('NEXUS_TEST_PG_DATABASE'),
    NEXUS_API_DB_USER: requiredEnv('NEXUS_TEST_NEXUS_API_USER'),
    NEXUS_API_DB_PASSWORD: requiredEnv('NEXUS_TEST_NEXUS_API_PASSWORD'),
  });
  const identityDb = createNexusDb(seedPool);
  const roles: Role[] = RoleSchema.array().parse(['viewer']);
  await createIdentityUser(identityDb, {
    username: 'f63.viewer',
    displayName: 'F63 Viewer',
    roles,
    password: await hashPassword(testPassword),
  });
});

test.afterAll(async () => {
  await seedPool?.end();
  await superuser?.end();
});

test('renders stored document text inertly without frames or external requests', async ({
  page,
}) => {
  const externalRequests: string[] = [];
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') {
      externalRequests.push(url.href);
      await route.abort();
      return;
    }
    await route.continue();
  });
  let dialogSeen = false;
  page.on('dialog', async (dialog) => {
    dialogSeen = true;
    await dialog.dismiss();
  });

  await signIn(page, 'f63.viewer');
  await page.goto(`/documents/${activeDocumentId}`);
  await expect(page.getByTestId('document-detail')).toBeVisible();
  await expect(page.getByTestId('source-viewer')).toContainText('<script>window.__f63Xss = 1</script>');
  const inspection = await page.evaluate(async () => ({
    xss: (window as { __f63Xss?: number }).__f63Xss,
    frames: document.querySelectorAll('iframe, object, embed').length,
    injectedImages: document.querySelectorAll('img[src="x"]').length,
    serviceWorkers: (await navigator.serviceWorker.getRegistrations()).length,
  }));
  expect(dialogSeen).toBe(false);
  expect(inspection.xss).toBeUndefined();
  expect(inspection.frames).toBe(0);
  expect(inspection.injectedImages).toBe(0);
  expect(inspection.serviceWorkers).toBe(0);
  expect(externalRequests).toEqual([]);
  const html = await page.content();
  expect(html).not.toContain(storageKey);
  const apiPassword = process.env['NEXUS_TEST_NEXUS_API_PASSWORD'];
  if (apiPassword) {
    expect(html).not.toContain(apiPassword);
  }
});

test('serves an authenticated attachment with restrictive headers and no traversal', async ({
  page,
}) => {
  await signIn(page, 'f63.viewer');
  await page.goto(`/documents/${activeDocumentId}`);
  const response = await page.request.get(`/api/v1/documents/${activeDocumentId}/content`);
  expect(response.status()).toBe(200);
  const headers = response.headers();
  expect(headers['content-type']).toBe('text/plain');
  expect(headers['content-disposition']).toContain('attachment;');
  expect(headers['content-disposition']).not.toContain('../');
  expect(headers['content-disposition']).not.toContain('/etc/');
  expect(headers['x-content-type-options']).toBe('nosniff');
  expect(headers['content-security-policy']).toBe("default-src 'none'; sandbox");
  expect(headers['cache-control']).toBe('private, no-store');
  expect(await response.text()).toContain('inert and must never become executable');
});

test('does not disclose a foreign document or serve its bytes', async ({ page, request }) => {
  await signIn(page, 'f63.viewer');
  const foreignRead = await page.request.get(`/api/v1/documents/${foreignDocumentId}/content`);
  expect(foreignRead.status()).toBe(404);
  expect(await foreignRead.text()).not.toContain('F63 FOREIGN SECRET');

  await page.goto(`/documents/${foreignDocumentId}`);
  await page.waitForLoadState('load');
  const content = await page.locator('body').innerText();
  expect(content).not.toContain('F63 FOREIGN SECRET');

  const anonymous = await request.get(`/api/v1/documents/${activeDocumentId}/content`, {
    maxRedirects: 0,
  });
  expect(anonymous.status()).toBe(401);
});

test.describe('mobile viewer safety', () => {
  test.use({ viewport: { width: 360, height: 800 } });

  test('keeps the inert source viewer usable without horizontal clipping at 360px', async ({
    page,
  }) => {
    await signIn(page, 'f63.viewer');
    await page.goto(`/documents/${activeDocumentId}`);
    await expect(page.getByTestId('document-detail')).toBeVisible();
    await expect(page.getByTestId('source-viewer')).toContainText(
      'inert and must never become executable',
    );
    const inspection = await page.evaluate(() => ({
      viewport: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      frames: document.querySelectorAll('iframe, object, embed').length,
      xss: (window as { __f63Xss?: number }).__f63Xss,
    }));
    expect(inspection.viewport).toBe(360);
    expect(inspection.scrollWidth).toBeLessThanOrEqual(inspection.viewport + 2);
    expect(inspection.frames).toBe(0);
    expect(inspection.xss).toBeUndefined();
  });
});
