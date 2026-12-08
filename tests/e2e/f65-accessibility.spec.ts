import { expect, test, type Page } from '@playwright/test';
import {
  auditPage,
  expectNoHorizontalOverflow,
  focusedElement,
  tabUntil,
} from '../helpers/accessibility.js';
import {
  createF65Case,
  prepareF65Environment,
  signInF65,
  switchF65User,
  type F65Environment,
} from '../helpers/f65.js';

let environment: F65Environment;
let caseId = '';

test.describe.configure({ mode: 'serial', timeout: 300_000 });

test.beforeAll(async () => {
  environment = await prepareF65Environment({ enterprise: false });
});

test.afterAll(async () => {
  await environment.close();
});

async function countRows(table: string): Promise<number> {
  const result = await environment.superuser.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM ${table}`,
  );
  return Number(result.rows[0]?.count ?? '0');
}

async function blockedFetch(
  page: Page,
  path: string,
  request?: { method: 'POST'; payload: string },
): Promise<number> {
  return page.evaluate(
    async ({ requestPath, method, payload }) => {
      const init: RequestInit = { credentials: 'same-origin' };
      if (method === 'POST') {
        init.method = 'POST';
        init.headers = { 'content-type': 'application/json' };
        init.body = payload;
      }
      const response = await fetch(requestPath, init);
      return response.status;
    },
    { requestPath: path, method: request?.method ?? 'GET', payload: request?.payload ?? null },
  );
}

test('login page has no serious or critical automated accessibility violations', async ({ page }) => {
  await page.goto('/login');
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
  await auditPage(page, 'login');
});

test('read surfaces pass automated WCAG A/AA checks and keep keyboard focus visible', async ({
  page,
}) => {
  await signInF65(page, 'f65.operator');
  caseId = await createF65Case(page, 'F65 accessibility case');
  const surfaces: Array<{ path: string; label: string }> = [
    { path: '/', label: 'dashboard' },
    { path: '/cases', label: 'case list' },
    { path: `/cases/${caseId}`, label: 'case detail' },
    { path: '/demo', label: 'demo catalog' },
    { path: '/documents', label: 'document center' },
    { path: '/knowledge', label: 'knowledge center' },
  ];
  for (const surface of surfaces) {
    await page.goto(surface.path);
    await expect(page.getByTestId('shell-main').last()).toBeVisible();
    await expectNoHorizontalOverflow(page, surface.label);
    await auditPage(page, surface.label);
  }

  await page.goto('/demo');
  const focusTrail = await tabUntil(
    page,
    (focus) => focus.text.includes('Demo') || focus.text.includes('Launch'),
  );
  const demoFocus = focusTrail.at(-1);
  expect(demoFocus, 'keyboard reaches the demo navigation or launch control').toBeDefined();
  expect(demoFocus!.outlineStyle).not.toBe('none');
  expect(Number.parseFloat(demoFocus!.outlineWidth)).toBeGreaterThanOrEqual(2);

  await page.goto(`/cases/${caseId}`);
  const caseFocusTrail = await tabUntil(page, (focus) => focus.text.length > 0, 12);
  expect(caseFocusTrail.length).toBeGreaterThan(0);
  const first = await focusedElement(page);
  expect(first.tag).not.toBe('');

  await switchF65User(page, 'f65.ops');
  await page.goto('/approvals');
  await expect(page.getByTestId('approval-center').last()).toBeVisible();
  await expect(page.getByTestId('approval-table').last()).toBeVisible();
  await auditPage(page, 'approval center (approver queue)');
});

test('list, history and search inputs stay bounded', async ({ page }) => {
  await signInF65(page, 'f65.operator');
  caseId = caseId || (await createF65Case(page, 'F65 bounds case'));

  expect(await blockedFetch(page, '/api/v1/cases?limit=101')).toBe(400);
  expect(await blockedFetch(page, '/api/v1/cases?limit=0')).toBe(400);
  expect(await blockedFetch(page, `/api/v1/cases/${caseId}/history?limit=101`)).toBe(400);
  expect(
    await blockedFetch(page, '/api/v1/knowledge/search', {
      method: 'POST',
      payload: JSON.stringify({ query: 'x'.repeat(501) }),
    }),
  ).toBe(400);
});

test('dashboard refresh makes no briefing request and no paid model call', async ({ page }) => {
  await signInF65(page, 'f65.operator');
  const modelCallsBefore = await countRows('nexus.model_calls');
  const briefingsBefore = await countRows('nexus.dashboard_briefings');
  const mutations: string[] = [];
  const briefingRequests: string[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'GET' && request.method() !== 'HEAD') {
      mutations.push(`${request.method()} ${request.url()}`);
    }
    if (request.url().includes('/briefings')) {
      briefingRequests.push(request.url());
    }
  });

  await page.goto('/');
  await page.reload();
  await page.reload();
  await expect(page.getByTestId('dashboard-view')).toBeVisible();
  expect(briefingRequests).toEqual([]);
  expect(mutations).toEqual([]);
  expect(await countRows('nexus.model_calls')).toBe(modelCallsBefore);
  expect(await countRows('nexus.dashboard_briefings')).toBe(briefingsBefore);
});
