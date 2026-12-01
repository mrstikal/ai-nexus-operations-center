import AxeBuilder from '@axe-core/playwright';
import { expect, type Locator, type Page } from '@playwright/test';

/**
 * F65 accessibility helpers.
 *
 * Axe is a rule engine, not a WCAG certification. The helper blocks serious/critical automated
 * violations only; manual keyboard and screen-reader observations are recorded separately in the
 * F65 checkpoint.
 */

export const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

export interface A11yViolationSummary {
  readonly id: string;
  readonly impact: string | null;
  readonly help: string;
  readonly nodes: number;
}

export async function auditPage(page: Page, label: string): Promise<A11yViolationSummary[]> {
  const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  const blocking = results.violations.filter(
    (violation) => violation.impact === 'serious' || violation.impact === 'critical',
  );
  const summary = results.violations.map((violation) => ({
    id: violation.id,
    impact: violation.impact ?? null,
    help: violation.help,
    nodes: violation.nodes.length,
  }));
  expect(
    blocking.map((violation) => ({
      id: violation.id,
      help: violation.help,
      nodes: violation.nodes.map((node) => node.target.join(' ')),
    })),
    `${label}: serious/critical axe violations`,
  ).toEqual([]);
  return summary;
}

export async function expectNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const report = await page.evaluate(() => {
    const documentElement = document.documentElement;
    const body = document.body;
    const overflow = Math.max(
      documentElement.scrollWidth - documentElement.clientWidth,
      body.scrollWidth - body.clientWidth,
      0,
    );
    const viewportWidth = documentElement.clientWidth;
    const offenders: Array<{ selector: string; right: number; width: number }> = [];
    for (const element of Array.from(document.querySelectorAll<HTMLElement>('body *'))) {
      const rect = element.getBoundingClientRect();
      if (rect.width > 0 && rect.right > viewportWidth + 1) {
        const className = typeof element.className === 'string' ? element.className.trim() : '';
        offenders.push({
          selector: `${element.tagName.toLowerCase()}${className ? `.${className.split(/\s+/).join('.')}` : ''}`,
          right: Math.round(rect.right),
          width: Math.round(rect.width),
        });
      }
    }
    offenders.sort((a, b) => b.right - a.right);
    return { overflow, viewportWidth, offenders: offenders.slice(0, 8) };
  });
  expect(
    report.overflow,
    `${label}: horizontal overflow (${report.overflow}px); offenders: ${JSON.stringify(report.offenders)}`,
  ).toBeLessThanOrEqual(1);
}

export async function expectFullyInViewport(
  page: Page,
  locator: Locator,
  label: string,
): Promise<void> {
  await expect(locator).toBeVisible();
  const box = await locator.boundingBox();
  const viewport = page.viewportSize();
  expect(box, `${label}: no bounding box`).not.toBeNull();
  expect(viewport, `${label}: no viewport`).not.toBeNull();
  const tolerance = 1;
  expect(box!.x, `${label}: clipped left`).toBeGreaterThanOrEqual(-tolerance);
  expect(box!.y, `${label}: clipped top`).toBeGreaterThanOrEqual(-tolerance);
  expect(box!.x + box!.width, `${label}: clipped right`).toBeLessThanOrEqual(
    viewport!.width + tolerance,
  );
}

export async function focusedElement(page: Page): Promise<{
  tag: string;
  text: string;
  outlineStyle: string;
  outlineWidth: string;
}> {
  return page.evaluate(() => {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement)) {
      return { tag: '', text: '', outlineStyle: '', outlineWidth: '' };
    }
    const style = getComputedStyle(active);
    return {
      tag: active.tagName.toLowerCase(),
      text: (active.textContent ?? '').trim().slice(0, 80),
      outlineStyle: style.outlineStyle,
      outlineWidth: style.outlineWidth,
    };
  });
}

/**
 * Tabs from the document body until `predicate` matches the focused element or the tab budget is
 * exhausted. Returns the focus observations along the way; never asserts a specific tab count.
 */
export async function tabUntil(
  page: Page,
  predicate: (focus: { tag: string; text: string }) => boolean,
  budget = 80,
): Promise<Array<{ tag: string; text: string; outlineStyle: string; outlineWidth: string }>> {
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  });
  const seen: Array<{ tag: string; text: string; outlineStyle: string; outlineWidth: string }> = [];
  for (let index = 0; index < budget; index += 1) {
    await page.keyboard.press('Tab');
    const focus = await focusedElement(page);
    seen.push(focus);
    if (predicate(focus)) {
      return seen;
    }
  }
  return seen;
}
