import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { expectNoHorizontalOverflow } from '../helpers/accessibility.js';
import {
  TOUR_PASSWORD,
  TOUR_WEB_ORIGIN,
  prepareTourEnvironment,
  signInTour,
  startTourReplayServices,
  type TourEnvironment,
  type TourReplayServices,
} from '../helpers/tour.js';

let environment: TourEnvironment;
let services: TourReplayServices;

test.describe.configure({ mode: 'serial', timeout: 300_000 });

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
      sandboxId: '00000000-0000-4000-8000-000000000001',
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

async function waitFor<T>(
  read: () => Promise<T | null>,
  message: string,
  timeoutMs = 120_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | null = null;
  while (Date.now() < deadline) {
    last = await read();
    if (last !== null) {
      return last;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${message} (last: ${JSON.stringify(last)})`);
}

async function runStatus(caseId: string): Promise<string | null> {
  return environment.runStatusForCase(caseId);
}

async function waitForRun(caseId: string, allowed: readonly string[]): Promise<void> {
  await waitFor(
    async () => {
      const status = await runStatus(caseId);
      if (status === null) {
        return null;
      }
      if (allowed.includes(status)) {
        return status;
      }
      if (['failed', 'blocked', 'cancelled'].includes(status)) {
        throw new Error(`Run ${caseId} ended in ${status}`);
      }
      return null;
    },
    `run ${caseId} did not reach ${allowed.join('/')}`,
  );
}

async function requiredRoles(revisionId: string): Promise<string[]> {
  const result = await environment.superuser.query<{ required_roles: unknown }>(
    `SELECT required_roles FROM nexus.action_revisions WHERE id = $1`,
    [revisionId],
  );
  const value = result.rows[0]?.required_roles;
  return Array.isArray(value) ? value.map((role) => String(role)) : [];
}

async function activateWithKeyboard(page: Page, testId: string): Promise<void> {
  const control = page.getByTestId(testId);
  await control.focus();
  await page.keyboard.press('Enter');
}

async function signOutAndIn(page: Page, username: string): Promise<void> {
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(`${TOUR_WEB_ORIGIN}/login`);
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(TOUR_PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(`${TOUR_WEB_ORIGIN}/`);
}

async function approveVisibleProposal(page: Page): Promise<void> {
  await expect(page.getByTestId('proposal-review')).toBeVisible({ timeout: 30_000 });
  await page.getByTestId('decision-reason').fill('F80 final real replay walkthrough approval.');
  await page.getByTestId('decision-confirm').check();
  // The fixed dock overlaps the page; activate the real decision control with
  // the keyboard so the pointer conflict does not mask the business action.
  await page.getByTestId('decision-submit').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('approval-notice')).toBeVisible({ timeout: 30_000 });
}

function accountForRole(role: string): string {
  return role === 'approver_finance' ? environment.finance : environment.ops;
}

async function approveEveryRequiredRole(
  page: Page,
  proposalId: string,
  revisionId: string,
  startUsername: string,
): Promise<void> {
  const roles = await requiredRoles(revisionId);
  expect(roles.length).toBeGreaterThan(0);
  let current = startUsername;
  for (const role of roles) {
    const account = accountForRole(role);
    if (current !== account) {
      await signOutAndIn(page, account);
      current = account;
    }
    await page.goto(`/approvals?proposal=${proposalId}`);
    await approveVisibleProposal(page);
  }
}

async function exitTour(page: Page): Promise<void> {
  if (await page.getByTestId('tour-exit').isVisible()) {
    await page.getByTestId('tour-exit').click();
  }
  await expect(page.getByTestId('demo-tour-dock')).toHaveCount(0);
}

function recordMethods(page: Page): string[] {
  const methods: string[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'GET') {
      methods.push(`${request.method()} ${new URL(request.url()).pathname}`);
    }
  });
  return methods;
}

function assertOnlyRealControlMutations(methods: readonly string[]): void {
  const allowed = new Set([
    'POST /api/v1/demo/scenarios/a-supplier-delay/launch',
    'POST /api/v1/demo/scenarios/b-invoice-reconciliation/launch',
    'POST /api/v1/demo/scenarios/a-supplier-delay/launch',
    'POST /api/v1/proposals',
    'POST /api/v1/auth/login',
    'POST /api/v1/auth/logout',
    'POST /api/v1/auth/csrf',
  ]);
  for (const entry of methods) {
    const path = entry.split(' ')[1] ?? '';
    const isApproval =
      /^\/api\/v1\/proposals\/[0-9a-f-]+\/(decisions|approve|reject|clarify|reanalyze|no-action)$/.test(
        path,
      );
    const isInput = /^\/api\/v1\/cases\/[0-9a-f-]+\/input$/.test(path);
    const isCorrection =
      /^\/api\/v1\/documents\/[0-9a-f-]+\/(corrections|extraction)$/.test(path);
    const isResume = /^\/api\/v1\/runs\/[0-9a-f-]+\/resume$/.test(path);
    const isLaunch = /^\/api\/v1\/demo\/scenarios\/[^/]+\/launch$/.test(path);
    const isCaseCreate = path === '/api/v1/cases';
    if (
      !allowed.has(entry) &&
      !isApproval &&
      !isInput &&
      !isCorrection &&
      !isResume &&
      !isLaunch &&
      !isCaseCreate
    ) {
      throw new Error(`Unexpected tour-originated mutation: ${entry}`);
    }
  }
}

test.beforeAll(async () => {
  environment = await prepareTourEnvironment();
  services = await startTourReplayServices();
  await services.stopWorker();
});

test.afterAll(async () => {
  await services?.stop();
  await environment?.close();
});

test('A walk launches once with the worker stopped and completes real receipts', async ({
  page,
}) => {
  const methods = recordMethods(page);
  await signInTour(page, environment.operator);
  await page.goto('/demo');
  await expect(page.getByTestId('demo-tour-library')).toBeVisible();
  await page.getByTestId('tour-start-supply-5m').click();
  await expect(page.getByTestId('demo-tour-dock')).toBeVisible();
  await expect(page.getByTestId('tour-title')).toContainText('Launch the supplier delay');

  await page.getByTestId('demo-launch-a-supplier-delay').click();
  await expect(page.getByTestId('demo-notice')).toContainText('Launch recorded');
  await expect(page.getByTestId('tour-status')).toContainText('Done', { timeout: 30_000 });

  const launch = await waitFor(
    async () => {
      const result = await environment.superuser.query<{
        case_id: string;
        document_id: string;
      }>(
        `SELECT case_id, document_id FROM nexus.demo_launches
         WHERE sandbox_id = '00000000-0000-4000-8000-000000000001'
           AND scenario_id = 'a-supplier-delay'
         ORDER BY created_at DESC LIMIT 1`,
      );
      return result.rows[0] ?? null;
    },
    'the A launch was not recorded',
    30_000,
  );

  await page.getByTestId('tour-next').click();
  await expect(page.getByTestId('tour-title')).toContainText('The worker investigates');
  await expect(page.getByTestId('tour-status')).not.toContainText('Done');
  await expect(page.getByTestId('tour-status')).toContainText('worker is extracting', {
    timeout: 30_000,
  });
  await page.getByText('If this step stays here').click();
  await expect(page.getByText('Check that the worker process is running.')).toBeVisible();
  await expect(page.getByTestId('tour-action')).toContainText('No action is required');

  await services.startWorker();
  await waitForRun(launch.case_id, ['waiting_approval']);
  await expect(page.getByTestId('tour-status')).toContainText('Done', { timeout: 60_000 });

  await page.getByTestId('tour-next').click();
  await expect(page.getByTestId('tour-title')).toContainText('Evidence and extraction');
  await expect(page.locator('[data-tour-anchor="case.evidence.locator"]')).toBeVisible({
    timeout: 30_000,
  });
  await page.getByTestId('tour-next').click();
  await expect(page.getByTestId('tour-title')).toContainText('Shortage and options');
  await expect(page.locator('[data-tour-anchor="case.alternatives.table"]')).toBeVisible({
    timeout: 30_000,
  });
  await page.getByTestId('tour-next').click();
  await expect(page.getByTestId('tour-title')).toContainText('Independent verification');
  await page.getByTestId('tour-next').click();
  await expect(page.getByTestId('tour-title')).toContainText('The whole-plan proposal');
  await expect(page.getByTestId('tour-status')).toContainText('Done', { timeout: 30_000 });

  const proposal = await waitFor(
    async () => {
      const result = await environment.superuser.query<{
        id: string;
        current_revision_id: string;
      }>(
        `SELECT id, current_revision_id FROM nexus.action_proposals
         WHERE sandbox_id = '00000000-0000-4000-8000-000000000001' AND case_id = $1
         ORDER BY created_at DESC LIMIT 1`,
        [launch.case_id],
      );
      return result.rows[0] ?? null;
    },
    'the A proposal was not created',
    30_000,
  );

  const inventoryBefore = await environment.superuser.query<{ total: string }>(
    `SELECT coalesce(sum(on_hand_quantity), 0)::text AS total
     FROM enterprise.inventory WHERE sandbox_id = '00000000-0000-4000-8000-000000000001'`,
  );

  await page.getByTestId('tour-next').click();
  await approveEveryRequiredRole(
    page,
    proposal.id,
    proposal.current_revision_id,
    environment.operator,
  );

  await waitForRun(launch.case_id, ['completed']);
  const receipts = await waitFor(
    async () => {
      const result = await environment.superuser.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM nexus.action_execution_receipts
         WHERE sandbox_id = '00000000-0000-4000-8000-000000000001'
           AND action_revision_id = $1`,
        [proposal.current_revision_id],
      );
      const count = Number(result.rows[0]?.count ?? '0');
      return count > 0 ? count : null;
    },
    'the A execution receipts were not recorded',
    90_000,
  );
  expect(receipts).toBeGreaterThan(0);

  const inventoryAfter = await environment.superuser.query<{ total: string }>(
    `SELECT coalesce(sum(on_hand_quantity), 0)::text AS total
     FROM enterprise.inventory WHERE sandbox_id = '00000000-0000-4000-8000-000000000001'`,
  );
  expect(inventoryAfter.rows[0]?.total).toBe(inventoryBefore.rows[0]?.total);

  await page.goto(`/cases/${launch.case_id}?tab=history`);
  await expect(page.getByTestId('execution-receipts')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('execution-receipt').first()).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByTestId('execution-receipt-id').first()).toContainText(
    /[0-9a-f]{8}-/,
  );

  await page.getByTestId('tour-next').click();
  await exitTour(page);
  assertOnlyRealControlMutations(methods);
});

test('B walk corrects the invoice and uses the real Resume workflow', async ({ page }) => {
  const methods = recordMethods(page);
  await signInTour(page, environment.operator);
  await page.goto('/demo');
  await page.getByTestId('tour-start-reconciliation-5m').click();
  await expect(page.getByTestId('demo-tour-dock')).toBeVisible();

  await page.getByTestId('demo-launch-b-invoice-reconciliation').click();
  await expect(page.getByTestId('demo-notice')).toContainText('Launch recorded');
  const launch = await waitFor(
    async () => {
      const result = await environment.superuser.query<{
        case_id: string;
        document_id: string;
      }>(
        `SELECT case_id, document_id FROM nexus.demo_launches
         WHERE sandbox_id = '00000000-0000-4000-8000-000000000001'
           AND scenario_id = 'b-invoice-reconciliation'
         ORDER BY created_at DESC LIMIT 1`,
      );
      return result.rows[0] ?? null;
    },
    'the B launch was not recorded',
    30_000,
  );
  await waitForRun(launch.case_id, ['waiting_input']);
  await expect(page.getByTestId('tour-status')).toContainText('Done', { timeout: 30_000 });
  await page.getByTestId('tour-next').click();
  await page.getByTestId('tour-next').click();
  await expect(page.getByTestId('tour-title')).toContainText('Correct the extracted field');
  await expect(page).toHaveURL(new RegExp(`/documents/${launch.document_id}`), {
    timeout: 30_000,
  });

  await page.getByTestId('correction-invoice_number').fill('INV-2026-3002');
  await page.getByTestId('correction-reason').fill(
    'Verified the invoice number from the supplier remittance note before reconciliation.',
  );
  await activateWithKeyboard(page, 'correction-submit');
  await expect(page.getByTestId('correction-notice')).toBeVisible({ timeout: 30_000 });
  await activateWithKeyboard(page, 'resume-submit');
  await waitForRun(launch.case_id, ['waiting_approval', 'completed']);

  const proposal = await waitFor(
    async () => {
      const result = await environment.superuser.query<{
        id: string;
        current_revision_id: string;
      }>(
        `SELECT id, current_revision_id FROM nexus.action_proposals
         WHERE sandbox_id = '00000000-0000-4000-8000-000000000001' AND case_id = $1
         ORDER BY created_at DESC LIMIT 1`,
        [launch.case_id],
      );
      return result.rows[0] ?? null;
    },
    'the B proposal was not created',
    60_000,
  );
  await page.goto(`/approvals?proposal=${proposal.id}`);
  await page.waitForTimeout(6_000);
  await approveEveryRequiredRole(
    page,
    proposal.id,
    proposal.current_revision_id,
    environment.operator,
  );
  await waitForRun(launch.case_id, ['completed']);

  await page.goto(`/cases/${launch.case_id}?tab=history`);
  await expect(page.getByTestId('execution-receipt').first()).toBeVisible({
    timeout: 60_000,
  });
  await page.getByTestId('tour-exit').click({ timeout: 5_000 }).catch(() => undefined);
  assertOnlyRealControlMutations(methods);
});

test('C return walk, billing wait and damaged escalation stay honest', async ({ page }) => {
  const methods = recordMethods(page);
  await signInTour(page, environment.operator);
  await page.goto('/demo');
  await page.getByTestId('tour-start-customer-5m').click();
  await expect(page.getByTestId('demo-tour-dock')).toBeVisible();
  await activateWithKeyboard(page, 'customer-launch-return');
  await page.waitForURL(/\/cases\/[0-9a-f-]{36}\?customerTemplate=return$/, {
    timeout: 30_000,
  });
  const returnCaseId = new URL(page.url()).pathname.split('/').at(-1) as string;
  await expect(page.getByTestId('tour-status')).toContainText('Done', { timeout: 30_000 });
  await waitForRun(returnCaseId, ['waiting_input']);
  await page.reload();
  await expect(page.getByTestId('demo-tour-dock')).toBeVisible();

  await page.getByTestId('tour-next').click();
  await expect(page.getByTestId('tour-title')).toContainText('Record the exact request');
  await expect(page.getByTestId('customer-intake')).toBeVisible({ timeout: 30_000 });
  await activateWithKeyboard(page, 'customer-intake-submit');
  await expect(page.getByTestId('action-notice')).toBeVisible({ timeout: 30_000 });
  await waitForRun(returnCaseId, ['waiting_approval']);

  const proposal = await waitFor(
    async () => {
      const result = await environment.superuser.query<{
        id: string;
        current_revision_id: string;
      }>(
        `SELECT id, current_revision_id FROM nexus.action_proposals
         WHERE sandbox_id = '00000000-0000-4000-8000-000000000001' AND case_id = $1
         ORDER BY created_at DESC LIMIT 1`,
        [returnCaseId],
      );
      return result.rows[0] ?? null;
    },
    'the C proposal was not created',
    60_000,
  );
  await page.goto(`/approvals?proposal=${proposal.id}`);
  await page.waitForTimeout(6_000);
  await approveEveryRequiredRole(
    page,
    proposal.id,
    proposal.current_revision_id,
    environment.operator,
  );
  await waitForRun(returnCaseId, ['completed']);

  await page.goto(`/cases/${returnCaseId}?tab=history`);
  await expect(page.getByTestId('execution-receipt').first()).toBeVisible({
    timeout: 60_000,
  });

  // Billing request waits for its exact B child; damaged item escalates without effects.
  await signOutAndIn(page, environment.operator);
  await page.goto('/demo');
  await activateWithKeyboard(page, 'customer-launch-billing-discrepancy');
  await page.waitForURL(/\/cases\/[0-9a-f-]{36}\?customerTemplate=billing-discrepancy$/);
  const billingCaseId = new URL(page.url()).pathname.split('/').at(-1) as string;
  await waitForRun(billingCaseId, ['waiting_input']);
  await page.reload();
  await page.getByRole('tab', { name: 'Actions' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('customer-intake')).toBeVisible({ timeout: 30_000 });
  await activateWithKeyboard(page, 'customer-intake-submit');
  await expect(page.getByTestId('action-notice')).toBeVisible({ timeout: 30_000 });
  await waitForRun(billingCaseId, ['waiting_dependency']);

  await page.goto('/demo');
  await activateWithKeyboard(page, 'customer-launch-damaged-item');
  await page.waitForURL(/\/cases\/[0-9a-f-]{36}\?customerTemplate=damaged-item$/);
  const damagedCaseId = new URL(page.url()).pathname.split('/').at(-1) as string;
  await waitForRun(damagedCaseId, ['waiting_input']);
  await page.reload();
  await page.getByRole('tab', { name: 'Actions' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('customer-intake')).toBeVisible({ timeout: 30_000 });
  await activateWithKeyboard(page, 'customer-intake-submit');
  await expect(page.getByTestId('action-notice')).toBeVisible({ timeout: 30_000 });
  await waitForRun(damagedCaseId, ['waiting_input', 'completed']);
  expect(
    await environment.superuser.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM nexus.action_executions
       WHERE sandbox_id = '00000000-0000-4000-8000-000000000001' AND case_id = $1`,
      [damagedCaseId],
    ),
  ).toMatchObject({ rows: [{ count: '0' }] });

  await exitTour(page);
  assertOnlyRealControlMutations(methods);
});

test('terminal proposals keep Start/Resume honest without approval guidance', async ({
  page,
}) => {
  const caseId = randomUUID();
  const runId = randomUUID();
  const proposalId = randomUUID();
  const revisionId = randomUUID();
  await environment.seedCaseWithRun({
    caseId,
    caseTitle: 'F80 rejected customer proposal',
    caseStatus: 'needs_input',
    runId,
    definitionName: 'customer-v1',
    runStatus: 'waiting_input',
  });
  await environment.insertProposal({
    caseId,
    proposalId,
    revisionId,
    requiredRoles: ['approver_ops'],
    status: 'rejected',
    revisionState: 'rejected',
  });
  await signInTour(page, environment.operator);

  const expiredCaseId = randomUUID();
  const expiredRunId = randomUUID();
  const expiredProposalId = randomUUID();
  const expiredRevisionId = randomUUID();
  await environment.seedCaseWithRun({
    caseId: expiredCaseId,
    caseTitle: 'F80 expired customer proposal',
    caseStatus: 'needs_input',
    runId: expiredRunId,
    definitionName: 'customer-v1',
    runStatus: 'waiting_input',
  });
  await environment.insertProposal({
    caseId: expiredCaseId,
    proposalId: expiredProposalId,
    revisionId: expiredRevisionId,
    requiredRoles: ['approver_ops'],
    status: 'expired',
    revisionState: 'expired',
    expiresAt: new Date(Date.now() - 60_000).toISOString(),
  });

  await installTourState(page, {
    tourId: 'customer-5m',
    stepId: 'operations-approval',
    bindings: {
      caseId,
      runId,
      proposalId,
      actionRevisionId: revisionId,
      customerTemplateId: 'return',
    },
  });
  await page.goto(`/cases/${caseId}`);
  await expect(page.getByTestId('demo-tour-dock')).toBeVisible();
  await expect(page.getByTestId('tour-status')).toContainText('rejected', {
    timeout: 30_000,
  });
  await expect(page.getByTestId('tour-switch-account')).toHaveCount(0);
  await expect(page.getByTestId('tour-action')).toContainText('Inspect');

  await installTourState(page, {
    tourId: 'customer-5m',
    stepId: 'operations-approval',
    bindings: {
      caseId: expiredCaseId,
      runId: expiredRunId,
      proposalId: expiredProposalId,
      actionRevisionId: expiredRevisionId,
      customerTemplateId: 'return',
    },
  });
  await page.reload();
  await expect(page.getByTestId('tour-status')).toContainText(/expired/, {
    timeout: 30_000,
  });
  await expect(page.getByTestId('tour-switch-account')).toHaveCount(0);

  await page.setViewportSize({ width: 360, height: 800 });
  await expectNoHorizontalOverflow(page, 'F80 terminal proposal at 360px');
});
