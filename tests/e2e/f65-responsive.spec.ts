import { expect, test } from '@playwright/test';
import {
  expectFullyInViewport,
  expectNoHorizontalOverflow,
} from '../helpers/accessibility.js';
import {
  F65_WEB_ORIGIN,
  prepareF65Environment,
  signInF65,
  type F65Environment,
} from '../helpers/f65.js';

let environment: F65Environment;

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  environment = await prepareF65Environment({ enterprise: false });
});

test.afterAll(async () => {
  await environment.close();
});

test('reflows dashboard, cases, demo and approvals at 360, 768 and 1440 without horizontal scroll', async ({
  page,
}) => {
  await signInF65(page, 'f65.viewer');
  for (const width of [360, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    for (const route of ['/', '/cases', '/demo', '/approvals']) {
      await page.goto(route);
      await expectNoHorizontalOverflow(page, `${route} at ${width}px`);
    }
    await expectFullyInViewport(
      page,
      page.getByTestId('account-name'),
      `account name at ${width}px`,
    );
    await expectFullyInViewport(
      page,
      page.getByRole('navigation', { name: 'Primary' }),
      `primary navigation at ${width}px`,
    );
  }
});

test('keeps 200% text zoom usable on the dashboard and case list', async ({ page }) => {
  await signInF65(page, 'f65.viewer');
  await page.setViewportSize({ width: 768, height: 1000 });
  await page.goto('/');
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '200%';
  });
  await expectNoHorizontalOverflow(page, 'dashboard at 200% text zoom');
  await expectFullyInViewport(
    page,
    page.getByRole('navigation', { name: 'Primary' }),
    'primary navigation at 200% text zoom',
  );
  await page.goto('/cases');
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '200%';
  });
  await expectNoHorizontalOverflow(page, 'case list at 200% text zoom');
  await expectFullyInViewport(page, page.getByTestId('shell-main').last(), 'case main at 200% text zoom');
});

test('keeps consequential launch and account controls inside a 360px viewport', async ({ page }) => {
  await signInF65(page, 'f65.operator');
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto('/demo');
  await expectFullyInViewport(page, page.getByTestId('demo-launcher'), 'demo launcher at 360px');
  await expectFullyInViewport(
    page,
    page.getByTestId('demo-launch-a-supplier-delay'),
    'supply launch button at 360px',
  );
  await expectFullyInViewport(
    page,
    page.getByRole('button', { name: 'Sign out' }),
    'sign out at 360px',
  );
  await page.goto('/approvals');
  await expectNoHorizontalOverflow(page, 'approval center at 360px');
});

test('honours reduced motion while keeping the shell usable', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await signInF65(page, 'f65.viewer');
  await page.goto('/');
  await expectNoHorizontalOverflow(page, 'dashboard with reduced motion');
  const durations = await page.evaluate(() => {
    const samples = [document.body, ...Array.from(document.querySelectorAll('a, button')).slice(0, 5)];
    return samples.map((element) => {
      const style = getComputedStyle(element);
      return style.transitionDuration;
    });
  });
  for (const duration of durations) {
    expect(duration === '0s' || duration === '0s, 0s').toBe(true);
  }
  expect(page.url()).toBe(`${F65_WEB_ORIGIN}/`);
});
