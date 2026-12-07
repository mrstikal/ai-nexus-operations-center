import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import {
  auditPage,
  expectNoHorizontalOverflow,
} from '../helpers/accessibility.js';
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

function anchor(anchorId: string, anchorKey?: string) {
  return anchorKey === undefined
    ? `[data-tour-anchor="${anchorId}"]`
    : `[data-tour-anchor="${anchorId}"][data-tour-anchor-key="${anchorKey}"]`;
}

async function seedSupplyCase(): Promise<{
  caseId: string;
  runId: string;
  proposalId: string;
  revisionId: string;
  itemId: string;
  receiptId: string;
}> {
  const caseId = randomUUID();
  const runId = randomUUID();
  const proposalId = randomUUID();
  const revisionId = randomUUID();
  await environment.seedCaseWithRun({
    caseId,
    caseTitle: 'F79 anchors and receipts case',
    caseStatus: 'needs_approval',
    runId,
    definitionName: 'supply-v1',
    runStatus: 'waiting_input',
  });
  const { itemId } = await environment.insertProposal({
    caseId,
    proposalId,
    revisionId,
    requiredRoles: ['approver_ops'] as const,
  });
  const { receiptId } = await environment.insertExecutionReceipt({
    caseId,
    proposalId,
    revisionId,
    itemId,
  });
  return { caseId, runId, proposalId, revisionId, itemId, receiptId };
}

async function seedDocumentWithExtraction(caseId: string): Promise<string> {
  const { documentId, versionId } = await environment.seedDocument({ caseId });
  const revisionId = randomUUID();
  await environment.superuser.query(
    `INSERT INTO nexus.document_extraction_revisions (
       id, sandbox_id, document_id, document_version_id, revision_number, kind,
       revision_status, authored_by_kind, authored_by_id, supersedes_revision_id,
       review_required, review_reason, request_reason, created_at
     ) VALUES ($1, $2, $3, $4, 1, 'supply_exception', 'extracted', 'model',
               'replay-v1', NULL, false, NULL, NULL, clock_timestamp())`,
    [revisionId, TOUR_SANDBOX_ID, documentId, versionId],
  );
  await environment.superuser.query(
    `INSERT INTO nexus.document_extraction_fields (
       id, sandbox_id, revision_id, field, value, status, source_page,
       source_start, source_end, alternatives, evidence_id, created_at
     ) VALUES ($1, $2, $3, 'invoice_number', 'INV-F79-001', 'extracted', 1,
               0, 12, NULL, NULL, clock_timestamp())`,
    [randomUUID(), TOUR_SANDBOX_ID, revisionId],
  );
  return documentId;
}

test.beforeAll(async () => {
  environment = await prepareTourEnvironment();
  services = await startTourReplayServices();
});

test.afterAll(async () => {
  await services.stop();
  await environment.close();
});

test('closed anchors exist on the real screens and keyed controls', async ({ page }) => {
  const seeded = await seedSupplyCase();
  const documentId = await seedDocumentWithExtraction(seeded.caseId);
  await signInTour(page, environment.operator);

  await page.goto('/');
  await expect(page.locator(anchor('dashboard.attention'))).toBeVisible();
  await expect(page.locator(anchor('dashboard.runtime'))).toBeVisible();
  await auditPage(page, 'F79 dashboard with dock anchors');

  await page.goto('/demo');
  await expect(page.locator(anchor('demo.catalog'))).toBeVisible();
  await expect(page.locator(anchor('demo.scenario.launch', 'a-supplier-delay'))).toBeVisible();

  await page.goto('/demo#customer-launch-panel');
  await expect(page.locator(anchor('demo.customer.template')).first()).toBeVisible();
  await expect(page.locator(anchor('demo.customer.template', 'return'))).toBeVisible();

  await page.goto(`/cases/${seeded.caseId}?tab=history`);
  await expect(page.locator(anchor('case.tab', 'history'))).toBeVisible();
  await expect(page.locator(anchor('case.history.receipt'))).toBeVisible();
  await expect(page.getByTestId('execution-receipt-id')).toHaveText(seeded.receiptId, {
    timeout: 15000,
  });
  await expect(page.getByTestId('receipts-as-of')).toContainText(seeded.revisionId);
  await auditPage(page, 'F79 case history receipts');

  await page.goto(`/cases/${seeded.caseId}?tab=evidence`);
  await expect(page.locator(anchor('case.evidence.locator'))).toBeVisible();

  await page.goto(`/cases/${seeded.caseId}?tab=alternatives`);
  await expect(page.locator(anchor('case.alternatives.table'))).toBeVisible();

  await page.goto(`/cases/${seeded.caseId}?tab=actions`);
  await expect(page.locator(anchor('case.actions.revision'))).toBeVisible();
  await expect(page.locator(anchor('case.input'))).toBeVisible();

  await page.goto(`/documents/${documentId}`);
  await expect(page.locator(anchor('document.correction'))).toBeVisible({ timeout: 15000 });
  await expect(page.locator(anchor('document.resume'))).toBeVisible();
  await auditPage(page, 'F79 document correction anchors');

  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(`${TOUR_WEB_ORIGIN}/login`);
  await signInTour(page, environment.ops);
  await page.goto(`/approvals?proposal=${seeded.proposalId}`);
  await expect(page.getByTestId('approval-center')).toBeVisible();
  await expect(page.locator(anchor('approvals.queue'))).toBeVisible();
  await expect(page.locator(anchor('approvals.decision'))).toBeVisible({ timeout: 15000 });
  await auditPage(page, 'F79 approvals anchors');
});

test('Show me highlights the exact control, follows navigation and cleans up', async ({ page }) => {
  const seeded = await seedSupplyCase();
  await signInTour(page, environment.operator);
  await installTourState(page, {
    tourId: 'supply-5m',
    stepId: 'evidence',
    bindings: {
      scenarioId: 'a-supplier-delay',
      launchId: randomUUID(),
      caseId: seeded.caseId,
      documentId: randomUUID(),
      runId: seeded.runId,
      proposalId: seeded.proposalId,
      actionRevisionId: seeded.revisionId,
    },
  });
  await page.goto(`/cases/${seeded.caseId}?tab=overview`);
  await expect(page.getByTestId('demo-tour-dock')).toBeVisible();
  await expect(page.getByTestId('tour-off-target')).toBeVisible({ timeout: 15000 });

  await page.getByTestId('tour-show-target').click();
  await expect(page).toHaveURL(new RegExp(`/cases/${seeded.caseId}\\?tab=evidence$`));
  const evidenceAnchor = page.locator(anchor('case.evidence.locator'));
  await expect(evidenceAnchor).toHaveClass(/nexus-tour-highlight/, { timeout: 10000 });

  await page.getByTestId('tour-back').click();
  await expect(page.getByTestId('tour-progress-text')).toContainText('Step 2 of 9');
  await expect(page.locator('.nexus-tour-highlight')).toHaveCount(0);

  // Escape collapses only while focus is inside the dock.
  await page.getByRole('tab', { name: 'Overview' }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('tour-collapse')).toBeVisible();
  await page.locator('#demo-tour-dock h2').focus();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('tour-expand')).toBeVisible();
  await page.getByTestId('tour-expand').click();
  await page.getByTestId('tour-next').click();
  await expect(page.getByTestId('tour-progress-text')).toContainText('Step 3 of 9');

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.getByTestId('tour-show-target').click();
  await expect(evidenceAnchor).toHaveClass(/nexus-tour-highlight/, { timeout: 10000 });
  await page.goto(`/cases/${seeded.caseId}?tab=alternatives`);
  await expect(page.locator('.nexus-tour-highlight')).toHaveCount(0);

  await page.getByTestId('tour-show-target').click();
  await expect(page).toHaveURL(new RegExp(`/cases/${seeded.caseId}\\?tab=evidence$`));
  await expect(evidenceAnchor).toHaveClass(/nexus-tour-highlight/, { timeout: 10000 });
  await page.getByTestId('tour-exit').click();
  await expect(page.getByTestId('demo-tour-dock')).toHaveCount(0);
  await expect(page.locator('.nexus-tour-highlight')).toHaveCount(0);
});

test('a delayed anchor recovers and a missing anchor degrades with bounded retry', async ({
  page,
}) => {
  const seeded = await seedSupplyCase();
  await signInTour(page, environment.operator);
  await installTourState(page, {
    tourId: 'supply-5m',
    stepId: 'evidence',
    bindings: {
      scenarioId: 'a-supplier-delay',
      launchId: randomUUID(),
      caseId: seeded.caseId,
      documentId: randomUUID(),
      runId: seeded.runId,
      proposalId: seeded.proposalId,
      actionRevisionId: seeded.revisionId,
    },
  });
  await page.goto(`/cases/${seeded.caseId}?tab=evidence`);
  const evidenceAnchor = page.locator(anchor('case.evidence.locator'));
  await expect(evidenceAnchor).toBeVisible({ timeout: 15000 });

  await page.evaluate(() => {
    const element = document.querySelector('[data-tour-anchor="case.evidence.locator"]');
    element?.setAttribute('data-f79-probe', 'evidence');
    element?.removeAttribute('data-tour-anchor');
  });
  await page.getByTestId('tour-show-target').click();
  await page.waitForTimeout(1200);
  await page.evaluate(() => {
    document
      .querySelector('[data-f79-probe="evidence"]')
      ?.setAttribute('data-tour-anchor', 'case.evidence.locator');
  });
  await expect(evidenceAnchor).toHaveClass(/nexus-tour-highlight/, { timeout: 10000 });

  await page.evaluate(() => {
    document.querySelector('[data-f79-probe="evidence"]')?.removeAttribute('data-tour-anchor');
  });
  await page.getByTestId('tour-show-target').click();
  await expect(page.getByTestId('tour-highlight-missing')).toBeVisible({ timeout: 12000 });
  await expect(page.getByTestId('tour-highlight-retry')).toBeVisible();

  await page.evaluate(() => {
    document
      .querySelector('[data-f79-probe="evidence"]')
      ?.setAttribute('data-tour-anchor', 'case.evidence.locator');
  });
  await page.getByTestId('tour-highlight-retry').click();
  await expect(evidenceAnchor).toHaveClass(/nexus-tour-highlight/, { timeout: 10000 });
  await expect(page.getByTestId('tour-highlight-missing')).toHaveCount(0);
});

test('assistant, mobile sheet, target sizes and axe stay within the acceptance bounds', async ({
  page,
}) => {
  const seeded = await seedSupplyCase();
  await signInTour(page, environment.operator);
  await installTourState(page, {
    tourId: 'supply-5m',
    stepId: 'proposal',
    bindings: {
      scenarioId: 'a-supplier-delay',
      launchId: randomUUID(),
      caseId: seeded.caseId,
      documentId: randomUUID(),
      runId: seeded.runId,
      proposalId: seeded.proposalId,
      actionRevisionId: seeded.revisionId,
    },
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`/cases/${seeded.caseId}?tab=actions`);
  await expect(page.getByTestId('demo-tour-dock')).toBeVisible();
  await expect(page.locator(anchor('case.actions.revision'))).toBeVisible({ timeout: 15000 });

  await page.getByTestId('assistant-toggle').click();
  await expect(page.getByTestId('assistant-panel')).toBeVisible();
  await expect(page.getByTestId('demo-tour-dock')).toHaveClass(/nexus-tour-dock--assistant/);
  const desktopBoxes = await Promise.all([
    page.getByTestId('demo-tour-dock').boundingBox(),
    page.getByTestId('assistant-panel').boundingBox(),
  ]);
  expect(desktopBoxes[0]).not.toBeNull();
  expect(desktopBoxes[1]).not.toBeNull();
  expect(desktopBoxes[0]!.x + desktopBoxes[0]!.width).toBeLessThanOrEqual(
    desktopBoxes[1]!.x + 1,
  );
  await auditPage(page, 'F79 desktop case with assistant and dock');
  await page.getByTestId('assistant-close').click();
  await expect(page.getByTestId('assistant-panel')).toHaveCount(0);

  await page.setViewportSize({ width: 360, height: 800 });
  await page.getByTestId('tour-back').click();
  await expect(page.getByTestId('tour-expand')).toBeVisible({ timeout: 5000 });
  await page.getByTestId('tour-expand').click();
  const dockBox = await page.getByTestId('demo-tour-dock').boundingBox();
  expect(dockBox).not.toBeNull();
  expect(dockBox!.height).toBeLessThanOrEqual(800 * 0.6 + 1);
  const buttons = await page
    .locator('#demo-tour-dock button')
    .evaluateAll((elements) =>
      elements.map((element) => {
        const rect = element.getBoundingClientRect();
        return { width: rect.width, height: rect.height };
      }),
    );
  expect(buttons.length).toBeGreaterThan(0);
  for (const box of buttons) {
    expect(Math.round(box.height)).toBeGreaterThanOrEqual(44);
    expect(Math.round(box.width)).toBeGreaterThanOrEqual(44);
  }
  await expectNoHorizontalOverflow(page, 'F79 mobile case with dock');
  await auditPage(page, 'F79 mobile case with dock');

  await page.getByTestId('assistant-toggle').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('assistant-panel')).toBeVisible();
  await expect(page.getByTestId('tour-expand')).toBeVisible();
  await expect(page.getByTestId('demo-tour-dock')).toHaveClass(/nexus-tour-dock--assistant/);
  const zIndex = await page
    .getByTestId('demo-tour-dock')
    .evaluate((element) => getComputedStyle(element).zIndex);
  expect(zIndex).toBe('70');
  await expectNoHorizontalOverflow(page, 'F79 mobile case with assistant and dock');
});
