import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type Page } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createF66Project, freePort, waitForHttp, type F66Project } from '../helpers/f66-compose.js';

const LONG_HOOK = 30 * 60_000;
const LONG_TEST = 10 * 60_000;

let project: F66Project;
let browser: Browser;
let firstReplayCaseId = '';

function webOrigin(): string {
  return `http://127.0.0.1:${project.webPort}`;
}

async function signIn(page: Page, username: string): Promise<void> {
  const passwordKey = `NEXUS_LOCAL_PASSWORD_${username.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
  const password = project.env[passwordKey];
  if (!password) {
    throw new Error(`Test environment is missing ${passwordKey}`);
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

async function launchScenario(
  page: Page,
  scenarioId: string,
): Promise<{ status: number; caseId: string | undefined }> {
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
  return result;
}

async function createCustomerCase(page: Page): Promise<string> {
  const csrf = await csrfToken(page);
  const result = await page.evaluate(
    async ({ token }) => {
      const response = await fetch('/api/v1/cases', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': token,
          'idempotency-key': globalThis.crypto.randomUUID(),
        },
        body: JSON.stringify({
          title: 'F66 packaged C customer flow',
          summary: 'Customer-v1 intake case created through the packaged web proxy.',
          source: { type: 'text', identity: `f66-${globalThis.crypto.randomUUID()}`, content: 'F66 synthetic source content.' },
        }),
      });
      const body = (await response.json()) as { id?: string; case?: { id?: string } };
      return { status: response.status, caseId: body.id ?? body.case?.id };
    },
    { token: csrf },
  );
  expect([200, 201, 202], JSON.stringify(result)).toContain(result.status);
  expect(typeof result.caseId).toBe('string');
  return result.caseId as string;
}

function runStatus(caseId: string): string {
  return project
    .compose(
      [
        'exec',
        '-T',
        'postgres',
        'psql',
        '-U',
        'postgres',
        '-d',
        'nexus',
        '-tAc',
        `SELECT status FROM nexus.workflow_runs WHERE case_id = '${caseId}' ORDER BY created_at DESC, id DESC LIMIT 1`,
      ],
      { timeoutMs: 60_000 },
    )
    .stdout.trim();
}

async function waitForReplayPause(caseId: string, allowed: readonly string[]): Promise<void> {
  const deadline = Date.now() + 60_000;
  let status = '';
  while (Date.now() < deadline) {
    status = runStatus(caseId);
    if (allowed.includes(status)) {
      return;
    }
    if (status === 'failed' || status === 'blocked' || status === 'cancelled') {
      throw new Error(`Packaged replay ended in ${status}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(
    `Packaged replay did not reach ${allowed.join('/')} (last status: ${status || 'none'})`,
  );
}

describe('F66 clean packaged start', () => {  beforeAll(async () => {
    project = await createF66Project();
    try {
      project.upBuild();
    } catch (error) {
      const diagnostics = ['api', 'worker', 'migrate', 'web', 'enterprise-sim']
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

  it('starts the app profile with healthy dependencies and a successful one-shot migration', () => {
    const services = new Map(project.ps().map((entry) => [String(entry['Service']), entry]));
    for (const name of ['postgres', 'rabbitmq', 'valkey', 'api', 'worker', 'enterprise-sim', 'extractor', 'web']) {
      const service = services.get(name);
      expect(service, `${name} is present`).toBeDefined();
      expect(String(service?.['State']), `${name} state`).toBe('running');
      if (service?.['Health'] !== undefined) {
        expect(String(service['Health']), `${name} health`).toBe('healthy');
      }
    }
    const migrate = services.get('migrate');
    expect(migrate, 'migrate service is present').toBeDefined();
    expect(String(migrate?.['State'])).toBe('exited');
    expect(Number(migrate?.['ExitCode'] ?? 0)).toBe(0);
  }, LONG_TEST);

  it('serves A/B replay and a C customer flow in the browser without undeclared external requests', async () => {
    const page = await browser.newPage();
    const external: string[] = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (!['127.0.0.1', 'localhost'].includes(url.hostname) && url.protocol !== 'data:') {
        external.push(request.url());
      }
    });
    try {
      await signIn(page, 'operator');
      await page.goto(`${webOrigin()}/demo`);
      await page.getByTestId('shell-main').last().waitFor();

      const replayA = await launchScenario(page, 'a-supplier-delay');
      expect(replayA.status, JSON.stringify(replayA)).toBe(201);
      expect(typeof replayA.caseId).toBe('string');
      firstReplayCaseId = replayA.caseId as string;
      await waitForReplayPause(firstReplayCaseId, ['waiting_approval']);
      await page.goto(`${webOrigin()}/cases/${replayA.caseId}`);
      await page.getByTestId('shell-main').last().waitFor();

      const replayB = await launchScenario(page, 'b-invoice-reconciliation');
      expect(replayB.status, JSON.stringify(replayB)).toBe(201);
      await waitForReplayPause(replayB.caseId as string, [
        'waiting_approval',
        'waiting_input',
        'waiting_dependency',
      ]);
      await page.goto(`${webOrigin()}/cases/${replayB.caseId}`);
      await page.getByTestId('shell-main').last().waitFor();

      const customerCaseId = await createCustomerCase(page);
      await page.goto(`${webOrigin()}/cases/${customerCaseId}`);
      await page.getByTestId('shell-main').last().waitFor();
      const customerHtml = await page.locator('body').innerText();
      expect(customerHtml.length).toBeGreaterThan(0);

      expect(external, 'no undeclared CDN/API downloads').toEqual([]);
    } finally {
      await page.close();
    }
  }, LONG_TEST);

  it('restarts app/worker/broker, completes a sandbox reset and repeats the replay flow', async () => {
    project.compose(['restart', 'api', 'worker', 'rabbitmq'], { timeoutMs: 120_000 });
    await waitForHttp(`http://127.0.0.1:${project.apiPort}/health`, (response) => response.ok, 120_000);

    const admin = await browser.newPage();
    try {
      await signIn(admin, 'finance.admin');
      const csrf = await csrfToken(admin);
      const requested = await admin.evaluate(
        async (token) => {
          const response = await fetch('/api/v1/demo/reset', {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
              'content-type': 'application/json',
              'x-csrf-token': token,
              'idempotency-key': globalThis.crypto.randomUUID(),
            },
            body: JSON.stringify({ reason: 'F66 packaged acceptance reset' }),
          });
          const body = (await response.json()) as { reset?: { id?: string; state?: string } };
          return { status: response.status, id: body.reset?.id, state: body.reset?.state };
        },
        csrf,
      );
      expect(requested.status, JSON.stringify(requested)).toBe(202);
      expect(typeof requested.id).toBe('string');

      const deadline = Date.now() + 5 * 60_000;
      let state = requested.state ?? 'pending';
      while (Date.now() < deadline) {
        state =
          (await admin.evaluate(async (resetId) => {
            const response = await fetch(`/api/v1/demo/reset/${resetId}`, {
              credentials: 'same-origin',
            });
            const body = (await response.json()) as { reset?: { state?: string } };
            return body.reset?.state ?? 'unknown';
          }, requested.id as string)) ?? 'unknown';
        if (state === 'completed') {
          break;
        }
        if (state === 'failed' || state === 'blocked') {
          throw new Error(`Sandbox reset ended in ${state}: ${JSON.stringify(requested)}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      expect(state, 'sandbox reset completed').toBe('completed');
    } finally {
      await admin.close();
    }

    const page = await browser.newPage();
    try {
      await signIn(page, 'operator');
      const repeated = await launchScenario(page, 'a-supplier-delay');
      expect(repeated.status, JSON.stringify(repeated)).toBe(201);
      expect(repeated.caseId).not.toBe(firstReplayCaseId);
      await waitForReplayPause(repeated.caseId as string, ['waiting_approval']);
      await page.goto(`${webOrigin()}/cases/${repeated.caseId}`);
      await page.getByTestId('shell-main').last().waitFor();
    } finally {
      await page.close();
    }
  }, LONG_TEST);

  it('reports missing environment, a busy port and missing tools with actionable errors and no secret leak', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-f66-doctor-'));
    const missingKeyEnv = { ...project.env };
    delete missingKeyEnv['NEXUS_API_PASSWORD'];
    const missingKeyFile = path.join(directory, 'missing.env');
    fs.writeFileSync(
      missingKeyFile,
      Object.entries(missingKeyEnv)
        .map(([key, value]) => `${key}=${value}`)
        .join('\n') + '\n',
    );
    const missingKeyRun = spawnSync(process.execPath, ['tools/doctor.mjs'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: { ...process.env, ...project.env, NEXUS_DOCTOR_ENV_FILE: missingKeyFile },
      timeout: 60_000,
    });
    expect(missingKeyRun.status).toBe(1);
    expect(`${missingKeyRun.stdout}${missingKeyRun.stderr}`).toContain('NEXUS_API_PASSWORD');
    expect(`${missingKeyRun.stdout}${missingKeyRun.stderr}`).not.toMatch(/NEXUS_DB_PASSWORD=/);

    const sentinel = 'f66-sentinel-secret-value';
    const blockWebPort = await freePort();
    const blockApiPort = await freePort();
    const sentinelEnv: Record<string, string> = {
      ...project.env,
      NEXUS_WEB_PORT: String(blockWebPort),
      NEXUS_API_PORT: String(blockApiPort),
      NEXUS_LOCAL_PASSWORD_OPERATOR: sentinel,
    };
    const sentinelFile = path.join(directory, 'sentinel.env');
    fs.writeFileSync(
      sentinelFile,
      Object.entries(sentinelEnv)
        .map(([key, value]) => `${key}=${value}`)
        .join('\n') + '\n',
    );
    const blocker = await new Promise<net.Server>((resolve) => {
      const server = net.createServer();
      server.listen(blockWebPort, '127.0.0.1', () => resolve(server));
    });
    try {
      const busyRun = spawnSync(process.execPath, ['tools/doctor.mjs'], {
        cwd: process.cwd(),
        encoding: 'utf8',
        env: { ...process.env, ...sentinelEnv, NEXUS_DOCTOR_ENV_FILE: sentinelFile },
        timeout: 60_000,
      });
      expect(busyRun.status).toBe(1);
      const output = `${busyRun.stdout}${busyRun.stderr}`;
      expect(output).toContain(String(blockWebPort));
      expect(output).not.toContain(sentinel);
    } finally {
      blocker.close();
    }

    const noToolsRun = spawnSync(process.execPath, ['tools/doctor.mjs'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: { ...process.env, ...project.env, NEXUS_DOCTOR_ENV_FILE: sentinelFile, PATH: '/nonexistent' },
      timeout: 60_000,
    });
    expect(noToolsRun.status).toBe(1);
    expect(`${noToolsRun.stdout}${noToolsRun.stderr}`).toContain('pnpm');

    fs.rmSync(directory, { recursive: true, force: true });
  }, LONG_TEST);
});
