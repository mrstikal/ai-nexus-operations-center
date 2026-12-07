import { randomUUID } from 'node:crypto';
import { expect, test, type Page, type Route } from '@playwright/test';
import {
  TOUR_PASSWORD,
  TOUR_SANDBOX_ID,
  TOUR_WEB_ORIGIN,
  prepareTourEnvironment,
  signInTour,
  startTourReplayServices,
  type TourEnvironment,
  type TourReplayServices,
} from '../helpers/tour.js';

let environment: TourEnvironment;
let services: TourReplayServices;

const EMPTY_BINDINGS = {
  scenarioId: null,
  launchId: null,
  caseId: null,
  documentId: null,
  runId: null,
  proposalId: null,
  actionRevisionId: null,
  customerTemplateId: null,
} as const;

async function installTourState(
  page: Page,
  input: {
    readonly tourId: string;
    readonly stepId: string;
    readonly bindings?: Record<string, string | null>;
  },
): Promise<void> {
  await page.evaluate(
    (state) => {
      window.sessionStorage.setItem('nexus.demoTour.v1', JSON.stringify(state));
    },
    {
      version: 1,
      sandboxId: TOUR_SANDBOX_ID,
      tourId: input.tourId,
      stepId: input.stepId,
      visitedStepIds: [input.stepId],
      manualDoneStepIds: [],
      bindings: { ...EMPTY_BINDINGS, ...(input.bindings ?? {}) },
      collapsed: false,
      stage: 'playing',
      startedAt: new Date().toISOString(),
    },
  );
}

async function storedTour(page: Page): Promise<unknown> {
  return page.evaluate(() => {
    const raw = window.sessionStorage.getItem('nexus.demoTour.v1');
    return raw === null ? null : (JSON.parse(raw) as unknown);
  });
}

async function approveInUi(page: Page, note?: string): Promise<void> {
  await expect(page.getByTestId('proposal-review')).toBeVisible();
  await expect(page.getByTestId('decision-form')).toBeVisible();
  if (note !== undefined) {
    await page.getByTestId('decision-reason').fill(note);
  }
  await page.getByTestId('decision-confirm').check();
  // The fixed tour dock overlaps the page; activate the decision with the
  // keyboard so the real control is exercised without a pointer conflict.
  await page.getByTestId('decision-submit').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('approval-notice')).toBeVisible({
    timeout: 15000,
  });
}

test.beforeAll(async () => {
  environment = await prepareTourEnvironment();
  services = await startTourReplayServices();
});

test.afterAll(async () => {
  await services.stop();
  await environment.close();
});

test('a supply tour switches operator, operations and finance in one tab', async ({ page }) => {
  const caseId = randomUUID();
  const runId = randomUUID();
  const proposalId = randomUUID();
  const revisionId = randomUUID();
  await environment.seedCaseWithRun({
    caseId,
    caseTitle: 'F78 two-role supply case',
    caseStatus: 'needs_approval',
    runId,
    definitionName: 'supply-v1',
    runStatus: 'running',
  });
  await environment.insertProposal({
    caseId,
    proposalId,
    revisionId,
    requiredRoles: ['approver_ops', 'approver_finance'] as const,
  });

  await signInTour(page, environment.operator);
  await installTourState(page, {
    tourId: 'supply-5m',
    stepId: 'operations-approval',
    bindings: {
      scenarioId: 'a-supplier-delay',
      launchId: randomUUID(),
      caseId,
      documentId: randomUUID(),
      runId,
      proposalId,
      actionRevisionId: revisionId,
    },
  });
  await page.reload();
  await expect(page.getByTestId('tour-status')).toContainText(
    'This step needs the approver_ops role',
    { timeout: 15000 },
  );
  await expect(page.getByTestId('tour-switch-account')).toBeVisible();
  expect(JSON.stringify(await storedTour(page))).not.toMatch(
    /password|csrf|token|approver_|ops\.approver|finance\.admin/i,
  );

  await page.getByTestId('tour-switch-account-button').click();
  await expect(page).toHaveURL(`${TOUR_WEB_ORIGIN}/login`);
  await expect(page.getByTestId('tour-login-banner')).toBeVisible();
  await expect(page.getByTestId('tour-login-message')).toHaveText(
    'Demo tour in progress — sign in to continue',
  );
  await expect(page.getByTestId('tour-login-ids')).toContainText(
    'supply-5m / operations-approval',
  );
  await expect(page.getByTestId('tour-login-account')).toContainText('ops.approver');

  const anonymousRequests: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (/^\/api\/v1\/(cases|proposals|sandbox|demo)/.test(url.pathname)) {
      anonymousRequests.push(`${request.method()} ${url.pathname}`);
    }
  });
  await page.waitForTimeout(800);
  expect(anonymousRequests).toEqual([]);

  await signInTour(page, environment.ops);
  await expect(page.getByTestId('tour-post-login')).toBeVisible({ timeout: 15000 });
  await page.getByTestId('tour-post-login-continue').click();
  await expect(page).toHaveURL(
    new RegExp(`/approvals\\?proposal=${proposalId}$`),
  );
  await approveInUi(page, 'Operations approves the two-role plan.');
  await expect(page.getByTestId('approval-notice')).toContainText('approver_finance');

  await expect(page.getByTestId('tour-status')).toContainText('Done', {
    timeout: 20000,
  });
  await page.getByTestId('tour-next').click();
  await expect(page.getByTestId('tour-progress-text')).toContainText('Step 8 of 9');
  await expect(page.getByTestId('tour-status')).toContainText(
    'This step needs the approver_finance role',
    { timeout: 20000 },
  );
  await expect(page.getByTestId('tour-switch-account')).toBeVisible();

  await page.getByTestId('tour-switch-account-button').click();
  await expect(page).toHaveURL(`${TOUR_WEB_ORIGIN}/login`);
  await expect(page.getByTestId('tour-login-account')).toContainText('finance.admin');

  await signInTour(page, environment.finance);
  await expect(page.getByTestId('tour-post-login')).toBeVisible({ timeout: 15000 });
  await page.getByTestId('tour-post-login-continue').click();
  await expect(page).toHaveURL(
    new RegExp(`/approvals\\?proposal=${proposalId}$`),
  );
  await approveInUi(page, 'Finance approves the remaining slot.');
  await expect(page.getByTestId('tour-status')).toContainText('Done', {
    timeout: 20000,
  });
  const urlAfterDecision = page.url();
  await page.waitForTimeout(1200);
  expect(page.url()).toBe(urlAfterDecision);
  expect(JSON.stringify(await storedTour(page))).toMatch(
    new RegExp(`"proposalId":"${proposalId}"`),
  );
});

test('a C whole-plan step keeps finance guidance and a generic login banner', async ({
  page,
}) => {
  const caseId = await environment.seedCustomerCase();
  const proposalId = randomUUID();
  const revisionId = randomUUID();
  await environment.insertProposal({
    caseId,
    proposalId,
    revisionId,
    requiredRoles: ['approver_ops', 'approver_finance'] as const,
  });
  await signInTour(page, environment.ops);
  await installTourState(page, {
    tourId: 'customer-5m',
    stepId: 'operations-approval',
    bindings: { caseId, proposalId, actionRevisionId: revisionId },
  });
  await page.reload();
  await expect(page.getByTestId('tour-action')).toContainText(
    'The current whole-plan approval needs approver_ops',
    { timeout: 15000 },
  );
  await page.getByTestId('tour-show-target').click();
  await expect(page).toHaveURL(
    new RegExp(`/approvals\\?proposal=${proposalId}$`),
  );
  await approveInUi(page, 'Operations approves the customer plan.');
  await expect(page.getByTestId('tour-status')).toContainText(
    'This step needs the approver_finance role',
    { timeout: 20000 },
  );
  await expect(page.getByTestId('tour-switch-account')).toBeVisible();
  await expect(page.getByTestId('tour-action')).toContainText('approver_finance');

  await page.getByTestId('tour-switch-account-button').click();
  await expect(page).toHaveURL(`${TOUR_WEB_ORIGIN}/login`);
  await expect(page.getByTestId('tour-login-banner')).toBeVisible();
  await expect(page.getByTestId('tour-login-message')).toHaveText(
    'Demo tour in progress — sign in to continue',
  );
  await expect(page.getByTestId('tour-login-ids')).toContainText(
    'customer-5m / operations-approval',
  );
  await expect(page.getByTestId('tour-login-account')).toHaveCount(0);

  await signInTour(page, environment.finance);
  await expect(page.getByTestId('tour-post-login')).toBeVisible({ timeout: 15000 });
  await page.getByTestId('tour-post-login-continue').click();
  await expect(page).toHaveURL(
    new RegExp(`/approvals\\?proposal=${proposalId}$`),
  );
  await expect(page.getByTestId('tour-status')).toContainText(
    'Still missing: approver_finance',
    { timeout: 15000 },
  );
  await approveInUi(page, 'Finance approves the remaining customer slot.');
  await expect(page.getByTestId('tour-status')).toContainText('Done', {
    timeout: 20000,
  });
  const stored = await storedTour(page);
  expect(JSON.stringify(stored)).toMatch(new RegExp(`"proposalId":"${proposalId}"`));
  expect(JSON.stringify(stored)).toMatch(new RegExp(`"actionRevisionId":"${revisionId}"`));
});

test('an operations-only C plan does not fabricate a finance requirement', async ({ page }) => {
  const caseId = await environment.seedCustomerCase();
  const proposalId = randomUUID();
  const revisionId = randomUUID();
  await environment.insertProposal({
    caseId,
    proposalId,
    revisionId,
    requiredRoles: ['approver_ops'] as const,
  });
  await signInTour(page, environment.ops);
  await installTourState(page, {
    tourId: 'customer-5m',
    stepId: 'operations-approval',
    bindings: { caseId, proposalId, actionRevisionId: revisionId },
  });
  await page.reload();
  await expect(page.getByTestId('tour-action')).toContainText(
    'needs approver_ops',
    { timeout: 15000 },
  );
  await expect(page.getByTestId('tour-action')).not.toContainText('finance');
  await expect(page.getByTestId('tour-switch-account')).toHaveCount(0);
});

test('an expired session suspends observation and offers sign-in again', async ({ page }) => {
  await signInTour(page, environment.viewer);
  await page.goto('/demo');
  await page.getByTestId('tour-start-supply-5m').click();
  await expect(page.getByTestId('demo-tour-dock')).toBeVisible();
  await page.route('**/api/v1/sandbox', (route) =>
    route.fulfill({
      status: 401,
      contentType: 'application/problem+json',
      body: JSON.stringify({ title: 'Unauthorized', status: 401 }),
    }),
  );
  await expect(page.getByTestId('tour-login-required')).toBeVisible({
    timeout: 25000,
  });
  await expect(page.getByTestId('tour-sign-in-again')).toBeVisible();
  expect(JSON.stringify(await storedTour(page))).toContain('supply-5m');
});

test('tour state does not cross browser tabs', async ({ page, context }) => {
  await signInTour(page, environment.viewer);
  await page.goto('/demo');
  await page.getByTestId('tour-start-overview-60s').click();
  await expect(page.getByTestId('demo-tour-dock')).toBeVisible();

  const second = await context.newPage();
  try {
    await second.goto('/');
    await expect(second.getByTestId('shell-main')).toBeVisible();
    await expect(second.getByTestId('demo-tour-dock')).toHaveCount(0);
    await expect(page.getByTestId('demo-tour-dock')).toBeVisible();
  } finally {
    await second.close();
  }
});

test('a sandbox change during sign-out discards the stored tour', async ({ page }) => {
  await signInTour(page, environment.viewer);
  await page.goto('/demo');
  await page.getByTestId('tour-start-overview-60s').click();
  await expect(page.getByTestId('demo-tour-dock')).toBeVisible();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(`${TOUR_WEB_ORIGIN}/login`);
  await expect(page.getByTestId('tour-login-banner')).toBeVisible();

  const replacementSandbox = '00000000-0000-4000-8000-00000000f78f';
  try {
    await environment.superuser.query(
      `INSERT INTO nexus.sandboxes
         (id, name, status, business_effective_at, version, created_at, updated_at)
       VALUES ($1, 'F78 replaced sandbox', 'active', '2026-11-02T09:00:00Z', 1,
               clock_timestamp(), clock_timestamp())
       ON CONFLICT (id) DO NOTHING`,
      [replacementSandbox],
    );
    await environment.superuser.query(
      `UPDATE nexus.active_sandbox
       SET sandbox_id = $1, updated_at = clock_timestamp()
       WHERE singleton = true`,
      [replacementSandbox],
    );
  } finally {
    // handled after login below
  }
  try {
    await signInTour(page, environment.viewer);
    await expect(page.getByTestId('shell-main')).toBeVisible();
    await expect(page.getByTestId('demo-tour-dock')).toHaveCount(0);
    expect(await storedTour(page)).toBeNull();
  } finally {
    await environment.superuser.query(
      `UPDATE nexus.active_sandbox
       SET sandbox_id = $1, updated_at = clock_timestamp()
       WHERE singleton = true`,
      [TOUR_SANDBOX_ID],
    );
  }
});

test('a supply plan without a finance slot skips the finance step', async ({ page }) => {
  const caseId = randomUUID();
  const runId = randomUUID();
  const proposalId = randomUUID();
  const revisionId = randomUUID();
  await environment.seedCaseWithRun({
    caseId,
    caseTitle: 'F78 operations-only supply case',
    caseStatus: 'needs_approval',
    runId,
    definitionName: 'supply-v1',
    runStatus: 'running',
  });
  await environment.insertProposal({
    caseId,
    proposalId,
    revisionId,
    requiredRoles: ['approver_ops'] as const,
  });
  await signInTour(page, environment.ops);
  await installTourState(page, {
    tourId: 'supply-5m',
    stepId: 'finance-approval',
    bindings: {
      scenarioId: 'a-supplier-delay',
      launchId: randomUUID(),
      caseId,
      documentId: randomUUID(),
      runId,
      proposalId,
      actionRevisionId: revisionId,
    },
  });
  await page.reload();
  await expect(page.getByTestId('tour-status')).toContainText('does not apply', {
    timeout: 15000,
  });
  await expect(page.getByTestId('tour-action')).toContainText('next applicable step');
  await expect(page.getByTestId('tour-switch-account')).toHaveCount(0);
});

test('a viewer browses an approval step with exact role guidance', async ({ page }) => {
  const caseId = randomUUID();
  const runId = randomUUID();
  const proposalId = randomUUID();
  const revisionId = randomUUID();
  await environment.seedCaseWithRun({
    caseId,
    caseTitle: 'F78 viewer browse case',
    caseStatus: 'needs_approval',
    runId,
    definitionName: 'supply-v1',
    runStatus: 'running',
  });
  await environment.insertProposal({
    caseId,
    proposalId,
    revisionId,
    requiredRoles: ['approver_ops'] as const,
  });
  await signInTour(page, environment.viewer);
  await installTourState(page, {
    tourId: 'supply-5m',
    stepId: 'operations-approval',
    bindings: {
      scenarioId: 'a-supplier-delay',
      launchId: randomUUID(),
      caseId,
      documentId: randomUUID(),
      runId,
      proposalId,
      actionRevisionId: revisionId,
    },
  });
  await page.reload();
  await expect(page.getByTestId('tour-status')).toContainText(
    'This step needs the approver_ops role',
    { timeout: 15000 },
  );
  await expect(page.getByTestId('tour-switch-account')).toContainText(
    'Signed in as f77.viewer',
  );
  await expect(page.getByTestId('tour-switch-account')).toContainText('approver_ops');
});

test('a failed sign-out keeps the tour and shows the auth failure', async ({ page }) => {
  const caseId = randomUUID();
  const runId = randomUUID();
  const proposalId = randomUUID();
  const revisionId = randomUUID();
  await environment.seedCaseWithRun({
    caseId,
    caseTitle: 'F78 logout failure case',
    caseStatus: 'needs_approval',
    runId,
    definitionName: 'supply-v1',
    runStatus: 'running',
  });
  await environment.insertProposal({
    caseId,
    proposalId,
    revisionId,
    requiredRoles: ['approver_ops', 'approver_finance'] as const,
  });
  await signInTour(page, environment.operator);
  await installTourState(page, {
    tourId: 'supply-5m',
    stepId: 'operations-approval',
    bindings: {
      scenarioId: 'a-supplier-delay',
      launchId: randomUUID(),
      caseId,
      documentId: randomUUID(),
      runId,
      proposalId,
      actionRevisionId: revisionId,
    },
  });
  await page.reload();
  await expect(page.getByTestId('tour-switch-account')).toBeVisible({
    timeout: 15000,
  });
  await page.route('**/api/v1/auth/logout', (route) =>
    route.fulfill({
      status: 500,
      contentType: 'application/problem+json',
      body: JSON.stringify({ title: 'Unavailable', status: 500 }),
    }),
  );
  await page.getByTestId('tour-switch-account-button').click();
  await expect(page.getByTestId('signout-error')).toBeVisible({ timeout: 15000 });
  await page.waitForTimeout(500);
  expect(page.url()).not.toContain('/login');
  await expect(page.getByTestId('tour-switch-account')).toBeVisible();
  expect(JSON.stringify(await storedTour(page))).toContain('supply-5m');
});

test('a full login-page reload keeps the bounded banner without private reads', async ({
  page,
}) => {
  await signInTour(page, environment.viewer);
  await page.goto('/demo');
  await page.getByTestId('tour-start-overview-60s').click();
  await expect(page.getByTestId('demo-tour-dock')).toBeVisible();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(`${TOUR_WEB_ORIGIN}/login`);
  await expect(page.getByTestId('tour-login-banner')).toBeVisible();

  const anonymousRequests: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (/^\/api\/v1\/(cases|proposals|sandbox|demo)/.test(url.pathname)) {
      anonymousRequests.push(`${request.method()} ${url.pathname}`);
    }
  });
  await page.reload();
  await expect(page.getByTestId('tour-login-banner')).toBeVisible();
  await expect(page.getByTestId('tour-login-message')).toHaveText(
    'Demo tour in progress — sign in to continue',
  );
  await expect(page.getByTestId('tour-login-ids')).toContainText(
    'overview-60s / orientation',
  );
  await expect(page.getByTestId('tour-login-account')).toHaveCount(0);
  await page.waitForTimeout(800);
  expect(anonymousRequests).toEqual([]);
});

test('an exited tour leaves no stale login banner', async ({ page }) => {
  await signInTour(page, environment.viewer);
  await page.goto('/demo');
  await page.getByTestId('tour-start-overview-60s').click();
  await expect(page.getByTestId('demo-tour-dock')).toBeVisible();
  await page.getByTestId('tour-exit').click();
  await expect(page.getByTestId('demo-tour-dock')).toHaveCount(0);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(`${TOUR_WEB_ORIGIN}/login`);
  await expect(page.getByTestId('tour-login-banner')).toHaveCount(0);
});

test('a missing record does not offer an account switch', async ({ page }) => {
  const caseId = randomUUID();
  const runId = randomUUID();
  await environment.seedCaseWithRun({
    caseId,
    caseTitle: 'F78 unbound proposal case',
    caseStatus: 'needs_approval',
    runId,
    definitionName: 'supply-v1',
    runStatus: 'waiting_input',
  });
  await signInTour(page, environment.operator);
  await installTourState(page, {
    tourId: 'supply-5m',
    stepId: 'operations-approval',
    bindings: {
      scenarioId: 'a-supplier-delay',
      launchId: randomUUID(),
      caseId,
      documentId: randomUUID(),
      runId,
    },
  });
  await page.reload();
  await expect(page.getByTestId('tour-status')).toContainText(
    'A required record is not bound',
    { timeout: 15000 },
  );
  await expect(page.getByTestId('tour-switch-account')).toHaveCount(0);
});

test('a late old-account read cannot complete the step after a switch', async ({ page }) => {
  const caseId = randomUUID();
  const runId = randomUUID();
  const proposalId = randomUUID();
  const revisionId = randomUUID();
  await environment.seedCaseWithRun({
    caseId,
    caseTitle: 'F78 late read case',
    caseStatus: 'needs_approval',
    runId,
    definitionName: 'supply-v1',
    runStatus: 'running',
  });
  await environment.insertProposal({
    caseId,
    proposalId,
    revisionId,
    requiredRoles: ['approver_ops', 'approver_finance'] as const,
  });
  await signInTour(page, environment.operator);
  await installTourState(page, {
    tourId: 'supply-5m',
    stepId: 'operations-approval',
    bindings: {
      scenarioId: 'a-supplier-delay',
      launchId: randomUUID(),
      caseId,
      documentId: randomUUID(),
      runId,
      proposalId,
      actionRevisionId: revisionId,
    },
  });
  await page.reload();
  await expect(page.getByTestId('tour-status')).toContainText(
    'This step needs the approver_ops role',
    { timeout: 15000 },
  );

  // A schema-valid progress response that would complete the step if the
  // old account's observation were still allowed to apply after the switch.
  const progressUrl = `${TOUR_WEB_ORIGIN}/api/v1/proposals/${proposalId}/progress`;
  const real = await page.request.get(progressUrl);
  expect(real.ok()).toBeTruthy();
  const stalePayload = (await real.json()) as {
    detail: {
      proposal: { status: string };
      revision: { state: string; requiredRoles: string[] };
    };
    filledRoles: string[];
    missingRoles: string[];
  };
  stalePayload.detail.proposal.status = 'approved';
  stalePayload.detail.revision.state = 'approved';
  stalePayload.filledRoles = [...stalePayload.detail.revision.requiredRoles];
  stalePayload.missingRoles = [];

  let releaseHeld!: (route: Route) => void;
  const heldRequest = new Promise<Route>((resolve) => {
    releaseHeld = resolve;
  });
  let heldOnce = false;
  await page.route(`**/api/v1/proposals/${proposalId}/progress`, async (route) => {
    if (!heldOnce) {
      heldOnce = true;
      releaseHeld(route);
      return;
    }
    await route.continue();
  });
  // Wait for the next bounded observation cycle to start under the operator.
  const held = await heldRequest;

  await page.getByTestId('tour-switch-account-button').click();
  await expect(page).toHaveURL(`${TOUR_WEB_ORIGIN}/login`);
  // Sign in as the operations approver in the same tab without a reload.
  await page.getByLabel('Username').fill(environment.ops);
  await page.getByLabel('Password').fill(TOUR_PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(`${TOUR_WEB_ORIGIN}/`);
  await expect(page.getByTestId('tour-post-login')).toBeVisible({ timeout: 15000 });
  await page.getByTestId('tour-post-login-continue').click();
  await expect(page).toHaveURL(
    new RegExp(`/approvals\\?proposal=${proposalId}$`),
  );
  await expect(page.getByTestId('tour-status')).toContainText(
    'The screen is ready for your action',
    { timeout: 20000 },
  );

  try {
    await held.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(stalePayload),
    });
  } catch {
    // The previous epoch already aborted the request; either way the stale
    // response must not update the dock.
  }
  await page.waitForTimeout(2000);
  await expect(page.getByTestId('tour-status')).not.toContainText('Done');
  expect(JSON.stringify(await storedTour(page))).toMatch(
    new RegExp(`"proposalId":"${proposalId}"`),
  );
});
