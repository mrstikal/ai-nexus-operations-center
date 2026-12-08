import crypto from 'node:crypto';
import { chromium, type Browser, type Page } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createF66Project, waitForHttp, type F66Project } from '../helpers/f66-compose.js';

const LONG_HOOK = 30 * 60_000;
const LONG_TEST = 20 * 60_000;

let project: F66Project;
let browser: Browser;

function webOrigin(): string {
  return `http://127.0.0.1:${project.webPort}`;
}

async function signIn(page: Page, username: string): Promise<void> {
  const key = `NEXUS_LOCAL_PASSWORD_${username.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
  const password = project.env[key];
  if (!password) {
    throw new Error(`Test environment is missing ${key}`);
  }
  await page.goto(`${webOrigin()}/login`);
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL(`${webOrigin()}/`, { timeout: 30_000 });
}

async function csrfToken(page: Page): Promise<string> {
  const body = await page.evaluate(async () => {
    const response = await fetch('/api/v1/auth/csrf', { cache: 'no-store', credentials: 'same-origin' });
    return (await response.json()) as { csrfToken?: string };
  });
  return body.csrfToken ?? '';
}

async function launchScenario(page: Page, scenarioId: string): Promise<string> {
  const csrf = await csrfToken(page);
  const result = await page.evaluate(
    async ({ id, token }) => {
      const response = await fetch(`/api/v1/demo/scenarios/${id}/launch`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': token,
          'idempotency-key': globalThis.crypto.randomUUID(),
        },
        body: JSON.stringify({}),
      });
      const body = (await response.json()) as { caseId?: string };
      return { status: response.status, caseId: body.caseId };
    },
    { id: scenarioId, token: csrf },
  );
  expect(result.status, JSON.stringify(result)).toBe(201);
  expect(typeof result.caseId).toBe('string');
  return result.caseId as string;
}

function sql(query: string): string {
  return project
    .compose(['exec', '-T', 'postgres', 'psql', '-U', 'postgres', '-d', 'nexus', '-tAc', query], {
      timeoutMs: 120_000,
    })
    .stdout.trim();
}

async function downloadDocument(page: Page, documentId: string): Promise<{ status: number; sha256: string }> {
  const result = await page.evaluate(async (id) => {
    const response = await fetch(`/api/v1/documents/${id}/content`, { credentials: 'same-origin' });
    const buffer = new Uint8Array(await response.arrayBuffer());
    let binary = '';
    const chunk = 0x8000;
    for (let index = 0; index < buffer.length; index += chunk) {
      binary += String.fromCharCode(...buffer.subarray(index, index + chunk));
    }
    return { status: response.status, base64: btoa(binary) };
  }, documentId);
  return {
    status: result.status,
    sha256: crypto.createHash('sha256').update(Buffer.from(result.base64, 'base64')).digest('hex'),
  };
}

describe('F66 PostgreSQL and blob restore', () => {
  beforeAll(async () => {
    project = await createF66Project();
    try {
      project.upBuild();
    } catch (error) {
      const diagnostics = ['migrate', 'postgres', 'api']
        .map((service) => `${service}:\n${project.logs(service)}`)
        .join('\n');
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}\n--- diagnostics ---\n${diagnostics}`,
        { cause: error },
      );
    }
    browser = await chromium.launch();
  }, LONG_HOOK);

  afterAll(async () => {
    await browser?.close();
    project?.down();
  }, 5 * 60_000);

  it('restores PostgreSQL plus referenced blobs so replay history and downloads survive together', async () => {
    const page = await browser.newPage();
    let caseId!: string;
    let documentId!: string;
    let originalSha!: string;
    let originalRunStatus!: string;
    let originalHistory!: string;
    try {
      await signIn(page, 'operator');
      caseId = await launchScenario(page, 'a-supplier-delay');
      const statusDeadline = Date.now() + 60_000;
      let status = '';
      while (Date.now() < statusDeadline) {
        status = sql(
          `SELECT status FROM nexus.workflow_runs WHERE case_id = '${caseId}'
           ORDER BY created_at DESC, id DESC LIMIT 1`,
        );
        if (status === 'waiting_approval') {
          break;
        }
        if (status === 'failed' || status === 'blocked') {
          const detail = sql(
            `SELECT coalesce(last_error, '') FROM nexus.workflow_runs WHERE case_id = '${caseId}'
             ORDER BY created_at DESC, id DESC LIMIT 1`,
          );
          throw new Error(
            `Replay A ended in ${status}: ${detail}\n--- worker logs ---\n${project.logs('worker')}`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      expect(status, 'replay A reaches the human approval wait before backup').toBe(
        'waiting_approval',
      );
      await page.goto(`${webOrigin()}/cases/${caseId}`);
      await page.getByTestId('shell-main').last().waitFor();

      const document = sql(
        `SELECT d.id || '|' || v.sha256 FROM nexus.documents d
         JOIN nexus.document_versions v ON v.document_id = d.id
         WHERE d.case_id = '${caseId}'
         ORDER BY v.version_no DESC LIMIT 1`,
      );
      if (document === '') {
        throw new Error('The replay launch did not attach a source document to the case.');
      }
      [documentId, originalSha] = document.split('|') as [string, string];
      const downloaded = await downloadDocument(page, documentId);
      expect(downloaded.status, 'pre-restore document download').toBe(200);
      expect(downloaded.sha256).toBe(originalSha);

      originalRunStatus = sql(
        `SELECT status FROM nexus.workflow_runs WHERE case_id = '${caseId}'
         ORDER BY created_at DESC, id DESC LIMIT 1`,
      );
      originalHistory = sql(
        `SELECT count(*)::text FROM nexus.trace_events WHERE run_id = (
           SELECT id FROM nexus.workflow_runs WHERE case_id = '${caseId}'
           ORDER BY created_at DESC, id DESC LIMIT 1
         )`,
      );
      expect(Number(originalHistory)).toBeGreaterThan(0);
    } finally {
      await page.close();
    }

    const databaseDump = project.compose(
      [
        'exec',
        '-T',
        'postgres',
        'pg_dump',
        '-U',
        'postgres',
        '-d',
        'nexus',
        '--clean',
        '--if-exists',
      ],
      { timeoutMs: 120_000 },
    ).stdout;
    expect(databaseDump).toContain('CREATE TABLE');
    const blobArchive = project.composeBuffer(
      ['exec', '-T', 'api', 'tar', '-czf', '-', '-C', '/data', 'blobs'],
      Buffer.alloc(0),
      120_000,
    );
    expect(blobArchive.length).toBeGreaterThan(0);

    project.downVolumes();
    project.compose(['--profile', 'infra', 'up', '-d', '--wait'], { timeoutMs: 10 * 60_000 });
    project.composeBuffer(
      [
        'exec',
        '-T',
        'postgres',
        'psql',
        '-U',
        'postgres',
        '-d',
        'nexus',
        '-v',
        'ON_ERROR_STOP=1',
        '-f',
        '-',
      ],
      Buffer.from(databaseDump, 'utf8'),
      5 * 60_000,
    );
    project.composeBuffer(
      [
        'run',
        '--rm',
        '--no-deps',
        '-T',
        '--user',
        'root',
        'api',
        'sh',
        '-c',
        'mkdir -p /data/blobs && tar -xzf - -C /data',
      ],
      blobArchive,
      5 * 60_000,
    );
    try {
      project.compose(['--profile', 'app', 'up', '-d', '--wait'], { timeoutMs: 15 * 60_000 });
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}\n--- migrate logs ---\n${project.logs('migrate')}`,
        { cause: error },
      );
    }
    await waitForHttp(`http://127.0.0.1:${project.apiPort}/health`, (response) => response.ok, 120_000);

    const restored = await browser.newPage();
    try {
      await signIn(restored, 'operator');
      await restored.goto(`${webOrigin()}/cases/${caseId}`);
      await restored.getByTestId('shell-main').last().waitFor();
      const restoredDownload = await downloadDocument(restored, documentId);
      expect(restoredDownload.status, 'post-restore document download').toBe(200);
      expect(restoredDownload.sha256, 'blob bytes are identical after restore').toBe(originalSha);

      const history = await restored.evaluate(async (id) => {
        const response = await fetch(`/api/v1/cases/${id}/history?limit=25`, {
          credentials: 'same-origin',
        });
        const body = (await response.json()) as { items?: unknown[] };
        return { status: response.status, items: body.items?.length ?? 0 };
      }, caseId);
      expect(history.status).toBe(200);
      expect(history.items).toBeGreaterThan(0);
    } finally {
      await restored.close();
    }

    const restoredRunStatus = sql(
      `SELECT status FROM nexus.workflow_runs WHERE case_id = '${caseId}'
       ORDER BY created_at DESC, id DESC LIMIT 1`,
    );
    expect(restoredRunStatus).toBe(originalRunStatus);
    const restoredTraceCount = sql(
      `SELECT count(*)::text FROM nexus.trace_events WHERE run_id = (
         SELECT id FROM nexus.workflow_runs WHERE case_id = '${caseId}'
         ORDER BY created_at DESC, id DESC LIMIT 1
       )`,
    );
    expect(Number(restoredTraceCount)).toBe(Number(originalHistory));
  }, LONG_TEST);
});
