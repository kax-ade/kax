import { expect, test } from './_fixtures.js';
import { gotoScenario } from './_ready';

/**
 * **A session named with a whole pasted prompt must not grow its hover card past the window** (#976).
 *
 * jsdom has no layout, so the unit test can only see the `line-clamp-3` class; this is where the
 * clamp is measured. Three lines of the card's 14px/20px title is 60px; 64 leaves sub-pixel rounding
 * and nothing else, so a fourth line fails it.
 */
test('the session card clamps a 2,000-character title to three lines', async ({ page }) => {
  await gotoScenario(page, 'sidebar-session-card-long-title');

  const title = page.getByRole('dialog').locator('[data-session-card-title]');
  await expect(title).toContainText('Fix the transport race');
  const box = await title.boundingBox();
  expect(box!.height).toBeLessThanOrEqual(64);
  // The card, too: the machine and folder lines below the title are still on screen.
  await expect(page.getByRole('dialog').getByText('Studio Workstation')).toBeInViewport();
  await expect(page.getByRole('dialog').getByText('C:/work/cadre')).toBeInViewport();
});

test('a short title on the session card is not clamped away', async ({ page }) => {
  await gotoScenario(page, 'sidebar-session-card');

  await expect(page.getByRole('dialog').locator('[data-session-card-title]')).toHaveText('Fix the transport race');
});
