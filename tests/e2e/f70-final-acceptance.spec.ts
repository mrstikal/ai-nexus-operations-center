import { expect, test, type Page } from '@playwright/test';
import { expectNoHorizontalOverflow } from '../helpers/accessibility.js';
import {
  createF65Case,
  prepareF65Environment,
  publishF65Policy,
  signInF65,
  startF65ReplayServices,
  switchF65User,
  type F65Environment,
  type F65ReplayServices,
} from '../helpers/f65.js';

let environment: F65Environment;
let services: F65ReplayServices;

test.describe.configure({ mode: 'serial', timeout: 300_000 });

test.beforeAll(async () => {
  environment = await prepareF65Environment({ enterprise: true });
  await publishF65Policy();
  services = await startF65ReplayServices();
});

test.afterAll(async () => {
  await services?.stop();
  await environment?.close();
});

async function csrfToken(page: Page): Promise<string> {
  const body = await page.evaluate(async () => {
    const response = await fetch('/api/v1/auth/csrf', { cache: 'no-store', credentials: 'same-origin' });
    return (await response.json()) as { csrfToken?: string };
  });
  return body.csrfToken ?? '';
}

async function launch(page: Page, scenarioId: string): Promise<string> {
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

async function waitForPause(caseId: string, allowed: readonly string[]): Promise<void> {
  const deadline = Date.now() + 60_000;
  let status: string | null = null;
  while (Date.now() < deadline) {
    status = await environment.runStatusForCase(caseId);
    if (status !== null && allowed.includes(status)) {
      return;
    }
    if (status === 'failed' || status === 'blocked' || status === 'cancelled') {
      throw new Error(`Scenario ended in ${status} instead of ${allowed.join('/')}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Scenario did not reach ${allowed.join('/')} (last status: ${status ?? 'none'})`);
}

test('A/B scenarios and a C request case remain operable with readable evidence/history', async ({ page }) => {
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

  await signInF65(page, 'f65.operator');

  const caseA = await launch(page, 'a-supplier-delay');
  await waitForPause(caseA, ['waiting_approval']);
  await page.goto(`/cases/${caseA}`);
  await expect(page.getByTestId('shell-main').last()).toBeVisible();
  const historyA = await page.evaluate(async (caseId) => {
    const response = await fetch(`/api/v1/cases/${caseId}/history?limit=25`, {
      credentials: 'same-origin',
    });
    const body = (await response.json()) as { items?: unknown[] };
    return { status: response.status, items: body.items?.length ?? 0 };
  }, caseA);
  expect(historyA.status).toBe(200);
  expect(historyA.items).toBeGreaterThan(0);

  const caseB = await launch(page, 'b-invoice-reconciliation');
  await waitForPause(caseB, ['waiting_input', 'waiting_approval', 'waiting_dependency']);
  await page.goto(`/cases/${caseB}`);
  await expect(page.getByTestId('shell-main').last()).toBeVisible();

  const caseC = await createF65Case(page, 'F70 final acceptance customer request');
  await page.goto(`/cases/${caseC}`);
  await expect(page.getByTestId('shell-main').last()).toBeVisible();
  const detail = await page.evaluate(async (caseId) => {
    const response = await fetch(`/api/v1/cases/${caseId}`, { credentials: 'same-origin' });
    return response.status;
  }, caseC);
  expect(detail).toBe(200);

  expect(externalRequests, 'no browser-initiated non-loopback requests in replay').toEqual([]);
});

test('all primary screens load at desktop and mobile without clipping', async ({ page }) => {
  const surfaces = ['/', '/cases', '/demo', '/documents', '/knowledge', '/approvals'];
  await page.setViewportSize({ width: 1440, height: 1000 });
  await signInF65(page, 'f65.operator');
  for (const surface of surfaces) {
    await page.goto(surface);
    await expect(page.getByTestId('shell-main').last()).toBeVisible();
    if (surface === '/documents') {
      await expect(page.getByTestId('document-table')).toBeVisible();
      expect(await page.getByTestId('document-table').locator('tbody tr').count()).toBeGreaterThan(0);
    }
    await expectNoHorizontalOverflow(page, `final acceptance ${surface} at 1440px`);
  }
  await page.setViewportSize({ width: 360, height: 800 });
  for (const surface of surfaces) {
    await page.goto(surface);
    await expect(page.getByTestId('shell-main').last()).toBeVisible();
    if (surface === '/documents') {
      await expect(page.getByTestId('document-table')).toBeVisible();
      expect(await page.getByTestId('document-table').locator('tbody tr').count()).toBeGreaterThan(0);
    }
    await expectNoHorizontalOverflow(page, `final acceptance ${surface} at 360px`);
  }
});

test('role boundaries hold and the approval queue renders the real approver surface', async ({ page }) => {
  await signInF65(page, 'f65.viewer');
  await page.goto('/approvals');
  await expect(page.getByTestId('approvals-forbidden')).toBeVisible();
  await expect(page.getByTestId('approval-center')).toHaveCount(0);

  await switchF65User(page, 'f65.ops');
  await page.goto('/approvals');
  await expect(page.getByTestId('approval-center')).toBeVisible();
  await expect(page.getByTestId('approval-table')).toBeVisible();
});
