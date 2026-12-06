import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import {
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
const commandRequests: string[] = [];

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

function recordCommands(page: Page): void {
  commandRequests.length = 0;
  page.on('request', (request) => {
    if (request.method() !== 'GET') {
      const url = new URL(request.url());
      commandRequests.push(`${request.method()} ${url.pathname}`);
    }
  });
}

async function startTour(page: Page, tourId: string): Promise<void> {
  await page.goto('/demo');
  await expect(page.getByTestId('demo-tour-library')).toBeVisible();
  await page.getByTestId(`tour-start-${tourId}`).click();
  await expect(page.getByTestId('demo-tour-dock')).toBeVisible();
}

test.beforeAll(async () => {
  environment = await prepareTourEnvironment();
  services = await startTourReplayServices();
});

test.afterAll(async () => {
  await services.stop();
  await environment.close();
});

test('library starts the overview tour and the dock survives navigation and reload', async ({
  page,
}) => {
  await signInTour(page, environment.operator);
  recordCommands(page);
  await page.goto('/demo');
  for (const tourId of ['overview-60s', 'supply-5m', 'reconciliation-5m', 'customer-5m']) {
    await expect(page.getByTestId(`tour-card-${tourId}`)).toBeVisible();
  }
  await expect(page.getByTestId('tour-steps-supply-5m')).toHaveText('9');

  await page.getByTestId('tour-start-overview-60s').click();
  await expect(page).toHaveURL(`${TOUR_WEB_ORIGIN}/`);
  await expect(page.getByTestId('tour-title')).toContainText('Where you are');
  await expect(page.getByTestId('tour-progress-text')).toContainText('Step 1 of 3');

  await page.getByTestId('tour-next').click();
  await expect(page.getByTestId('tour-progress-text')).toContainText('Step 2 of 3');
  await expect(page.getByTestId('tour-title')).toContainText('What can be demonstrated');

  await page.reload();
  await expect(page.getByTestId('demo-tour-dock')).toBeVisible();
  await expect(page.getByTestId('tour-progress-text')).toContainText('Step 2 of 3');

  await page.setViewportSize({ width: 360, height: 800 });
  await expect(page.getByTestId('demo-tour-dock')).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await expect(page.getByTestId('demo-tour-dock')).toBeVisible();

  await page.getByTestId('tour-back').click();
  await expect(page.getByTestId('tour-progress-text')).toContainText('Step 1 of 3');
  await page.getByTestId('tour-next').click();
  await page.getByTestId('tour-finish').click();
  await expect(page.getByTestId('tour-end-card')).toBeVisible();
  await page.getByTestId('tour-restart').click();
  await expect(page.getByTestId('tour-progress-text')).toContainText('Step 1 of 3');

  await page.getByTestId('tour-exit').click();
  await expect(page.getByTestId('demo-tour-dock')).toHaveCount(0);
  const stored = await page.evaluate(() => window.sessionStorage.getItem('nexus.demoTour.v1'));
  expect(stored).toBeNull();
  expect(commandRequests).toEqual([]);
});

test('a launched supply scenario binds its record and leaves prerequisite guidance', async ({
  page,
}) => {
  await signInTour(page, environment.operator);
  await page.goto('/demo');
  await page.getByTestId('demo-launch-a-supplier-delay').click();
  await expect(page.getByTestId('demo-notice')).toBeVisible();
  recordCommands(page);
  await page.getByTestId('tour-start-supply-5m').click();
  await expect(page.getByTestId('demo-tour-dock')).toBeVisible();
  await page.waitForFunction(() => {
    const raw = window.sessionStorage.getItem('nexus.demoTour.v1');
    if (raw === null) {
      return false;
    }
    const state = JSON.parse(raw) as { bindings?: { caseId?: string | null } };
    return typeof state.bindings?.caseId === 'string';
  });
  await page.getByTestId('tour-jump').selectOption('investigate');
  await expect(page.getByTestId('tour-progress-text')).toContainText('Step 2 of 9');
  await expect(page.getByTestId('tour-status')).not.toContainText('required record');
  expect(commandRequests).toEqual([]);
});

test('the customer tour captures a launcher navigation and keeps the explicit fallback', async ({
  page,
}) => {
  const caseId = await environment.seedCustomerCase();
  await signInTour(page, environment.operator);
  await startTour(page, 'customer-5m');
  await page.goto(`/cases/${caseId}?customerTemplate=return`);
  await expect(page.getByTestId('tour-bind-customer')).toHaveCount(0, {
    timeout: 10000,
  });
  await page.waitForFunction((expectedCaseId) => {
    const raw = window.sessionStorage.getItem('nexus.demoTour.v1');
    if (raw === null) {
      return false;
    }
    const state = JSON.parse(raw) as { bindings?: { caseId?: string | null } };
    return state.bindings?.caseId === expectedCaseId;
  }, caseId);
  await page.getByTestId('tour-jump').selectOption('intake');
  await expect(page.getByTestId('customer-intake')).toBeVisible();
  await expect(page.getByTestId('customer-intent')).toHaveValue('return');
  await expect(page.getByTestId('customer-template-note')).toContainText('Return authorization');

  await page.getByTestId('tour-exit').click();
  await expect(page.getByTestId('demo-tour-dock')).toHaveCount(0);
  await startTour(page, 'customer-5m');
  await page.goto(`/cases/${caseId}`);
  await expect(page.getByTestId('tour-bind-customer')).toBeVisible();
  await page.getByTestId('tour-use-case').click();
  await expect(page.getByTestId('tour-bind-customer')).toHaveCount(0);
});

test('supply navigation restores the exact screen without a business command', async ({
  page,
}) => {
  await signInTour(page, environment.operator);
  recordCommands(page);
  await startTour(page, 'supply-5m');
  await expect(page).toHaveURL(/\/demo#demo-scenario-a-supplier-delay$/);
  await expect(page.getByTestId('tour-progress-text')).toContainText('Step 1 of 9');

  await page.getByRole('link', { name: 'Cases' }).click();
  await expect(page).toHaveURL(`${TOUR_WEB_ORIGIN}/cases`);
  await expect(page.getByTestId('tour-off-target')).toBeVisible();
  await page.getByTestId('tour-off-target-open').click();
  await expect(page).toHaveURL(/\/demo#demo-scenario-a-supplier-delay$/);

  await page.getByTestId('tour-next').click();
  await expect(page.getByTestId('tour-progress-text')).toContainText('Step 2 of 9');
  await expect(page.getByTestId('tour-next')).toBeEnabled();

  await page.getByTestId('tour-jump').selectOption('operations-approval');
  await expect(page.getByTestId('tour-progress-text')).toContainText('Step 7 of 9');
  await expect(page.getByTestId('tour-next')).toBeEnabled();
  expect(commandRequests).toEqual([]);
});

test('an inactive player performs no observation reads', async ({ page }) => {
  await signInTour(page, environment.viewer);
  const observationRequests: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (/^\/api\/v1\/(cases|proposals|sandbox|demo)/.test(url.pathname)) {
      observationRequests.push(`${request.method()} ${url.pathname}`);
    }
  });
  await page.goto('/');
  await expect(page.getByTestId('shell-main')).toBeVisible();
  await page.waitForTimeout(1200);
  expect(observationRequests).toEqual([]);
  await expect(page.getByTestId('demo-tour-dock')).toHaveCount(0);
});

test('starts the reconciliation tour at its launch screen', async ({ page }) => {
  await signInTour(page, environment.operator);
  await page.goto('/demo');
  await expect(page.getByTestId('demo-tour-library')).toBeVisible();
  await page.getByTestId('tour-start-reconciliation-5m').click();
  await expect(page).toHaveURL(/\/demo#demo-scenario-b-invoice-reconciliation$/);
  await expect(page.getByTestId('demo-tour-dock')).toBeVisible();
  await expect(page.getByTestId('tour-progress-text')).toContainText('Step 1 of 7');
  await expect(page.getByTestId('tour-title')).toBeVisible();
  await expect(page.getByTestId('tour-status')).toBeVisible();
});

test('the dock explains unavailable session storage instead of failing silently', async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      get() {
        throw new Error('session storage blocked for the test');
      },
    });
  });
  await signInTour(page, environment.viewer);
  await page.goto('/demo');
  await page.getByTestId('tour-start-overview-60s').click();
  await expect(page.getByTestId('demo-tour-dock')).toBeVisible();
  await expect(page.getByTestId('tour-storage-unavailable')).toBeVisible();
  await page.getByTestId('tour-next').click();
  await expect(page.getByTestId('tour-progress-text')).toContainText('Step 2 of 3');
});

test('a role mismatch names the required account without hiding the step', async ({ page }) => {
  const caseId = randomUUID();
  const runId = randomUUID();
  const proposalId = randomUUID();
  const revisionId = randomUUID();
  await environment.seedCaseWithRun({
    caseId,
    caseTitle: 'F77 role mismatch case',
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
  await expect(page.getByTestId('demo-tour-dock')).toBeVisible();
  await expect(page.getByTestId('tour-status')).toContainText(
    'This step needs the approver_ops role',
    { timeout: 15000 },
  );
  await expect(page.getByTestId('tour-action')).toContainText(
    'Switch to an account holding approver_ops',
  );
});

test('a whole-plan step asks for the next missing role after operations is filled', async ({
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
  await signInTour(page, environment.finance);
  await page.route('**/api/v1/proposals/*/progress', async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      filledRoles: string[];
      missingRoles: string[];
    };
    body.filledRoles = ['approver_ops'];
    body.missingRoles = ['approver_finance'];
    await route.fulfill({ response, json: body });
  });
  await installTourState(page, {
    tourId: 'customer-5m',
    stepId: 'operations-approval',
    bindings: { caseId, runId: null, proposalId, actionRevisionId: revisionId },
  });
  await page.reload();
  await expect(page.getByTestId('demo-tour-dock')).toBeVisible();
  await expect(page.getByTestId('tour-status')).toContainText(
    'Still missing: approver_finance',
    { timeout: 15000 },
  );
  await expect(page.getByTestId('tour-action')).toContainText('needs approver_finance');
  await expect(page.getByTestId('tour-live-region')).toContainText(
    'Required role approver_finance',
  );
});

test('Next skips a step that does not apply to the current revision', async ({ page }) => {
  const caseId = randomUUID();
  const runId = randomUUID();
  const proposalId = randomUUID();
  const revisionId = randomUUID();
  await environment.seedCaseWithRun({
    caseId,
    caseTitle: 'F77 false skip case',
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
    'The screen is ready for your action.',
    { timeout: 15000 },
  );
  await page.getByTestId('tour-next').click();
  await expect(page.getByTestId('tour-progress-text')).toContainText('Step 9 of 9');
  await expect(page.getByTestId('tour-progress-text')).toContainText('1 skipped');
});

test('discovers a pending proposal after an early Jump without a new click or navigation', async ({
  page,
}) => {
  const caseId = randomUUID();
  const runId = randomUUID();
  await environment.seedCaseWithRun({
    caseId,
    caseTitle: 'F77 pending proposal case',
    caseStatus: 'investigating',
    runId,
    definitionName: 'supply-v1',
    runStatus: 'running',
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
    'preparing the next resource',
    { timeout: 15000 },
  );
  const urlBeforeDiscovery = page.url();
  const proposalId = randomUUID();
  const revisionId = randomUUID();
  await environment.insertProposal({
    caseId,
    proposalId,
    revisionId,
    requiredRoles: ['approver_ops'] as const,
  });
  await expect(page.getByTestId('tour-status')).toContainText(
    'This step needs the approver_ops role',
    { timeout: 15000 },
  );
  expect(page.url()).toBe(urlBeforeDiscovery);
});

test('C Next, Back and reload keep the Actions tab and template prefill', async ({ page }) => {
  const caseId = await environment.seedCustomerCase();
  await signInTour(page, environment.operator);
  recordCommands(page);
  await installTourState(page, {
    tourId: 'customer-5m',
    stepId: 'create',
    bindings: { caseId, customerTemplateId: 'return' },
  });
  await page.reload();
  await expect(page.getByTestId('tour-progress-text')).toContainText('Step 1 of 8');
  await page.getByTestId('tour-next').click();
  await expect(page.getByTestId('tour-progress-text')).toContainText('Step 2 of 8');
  await expect(page).toHaveURL(
    new RegExp(`/cases/${caseId}\\?(tab=actions&customerTemplate=return|customerTemplate=return&tab=actions)$`),
  );
  await expect(page.getByTestId('customer-intake')).toBeVisible();
  await expect(page.getByTestId('customer-intent')).toHaveValue('return');
  await expect(page.getByTestId('customer-template-note')).toContainText('Return authorization');

  await page.reload();
  await expect(page.getByTestId('tour-progress-text')).toContainText('Step 2 of 8');
  await expect(page.getByTestId('customer-intent')).toHaveValue('return');

  await page.getByTestId('tour-back').click();
  await expect(page.getByTestId('tour-progress-text')).toContainText('Step 1 of 8');
  await expect(page).toHaveURL(/\/demo/);
  await page.getByTestId('tour-next').click();
  await expect(page.getByTestId('tour-progress-text')).toContainText('Step 2 of 8');
  await expect(page.getByTestId('customer-intent')).toHaveValue('return');
  expect(commandRequests).toEqual([]);
});

test('restart keeps an existing launch binding for the same record', async ({ page }) => {
  await signInTour(page, environment.operator);
  await page.goto('/demo');
  const launchButton = page.getByTestId('demo-launch-a-supplier-delay');
  if (await launchButton.isEnabled()) {
    await launchButton.click();
    await expect(page.getByTestId('demo-notice')).toBeVisible();
  }
  await page.getByTestId('tour-start-supply-5m').click();
  await expect(page.getByTestId('demo-tour-dock')).toBeVisible();
  await page.waitForFunction(() => {
    const raw = window.sessionStorage.getItem('nexus.demoTour.v1');
    if (raw === null) {
      return false;
    }
    const state = JSON.parse(raw) as { bindings?: { caseId?: string | null } };
    return typeof state.bindings?.caseId === 'string';
  });
  const launchedCase = await environment.latestDemoCase('a-supplier-delay');
  expect(typeof launchedCase).toBe('string');
  const storedBefore = await page.evaluate(() => {
    const raw = window.sessionStorage.getItem('nexus.demoTour.v1');
    return raw === null ? null : (JSON.parse(raw) as { bindings: { caseId: string } }).bindings;
  });
  expect(storedBefore?.caseId).toBe(launchedCase);

  await page.getByTestId('tour-finish').click();
  await expect(page.getByTestId('tour-end-card')).toBeVisible();
  await page.getByTestId('tour-restart').click();
  await expect(page.getByTestId('tour-progress-text')).toContainText('Step 1 of 9');
  await expect(page).toHaveURL(/\/demo#demo-scenario-a-supplier-delay$/);
  const storedAfter = await page.evaluate(() => {
    const raw = window.sessionStorage.getItem('nexus.demoTour.v1');
    return raw === null ? null : (JSON.parse(raw) as { bindings: { caseId: string } }).bindings;
  });
  expect(storedAfter?.caseId).toBe(launchedCase);
});
