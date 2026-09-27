import { expect, test } from './_fixtures.js';
import { gotoScenario } from './_ready';

/**
 * A project draws one batch of chats and offers the rest.
 *
 * Deliberately not a page *number*: there is no going back, nothing is hidden that a click does not
 * reveal, and the count on the button says how much is left -- so the reader is choosing how much to
 * look at rather than navigating. The horizon in the machine menu answers a different question
 * ("how far back does this reach"), and the two compose: widening it makes the remainder bigger.
 */
test('a project shows one batch and offers the rest, by count', async ({ page }) => {
  await gotoScenario(page, 'sidebar-load-more');
  const chats = page.getByRole('region', { name: 'chats' });
  // Scoped to one heading: batching is per project, and this fixture's other projects have rows of
  // their own that a list-wide count would fold in and make the assertion say nothing.
  const cadre = chats.getByRole('group', { name: 'cadre', exact: true });
  const rows = cadre.getByRole('button', { name: /^open session / });

  await expect(rows).toHaveCount(10);
  const more = cadre.getByRole('button', { name: /more chats in cadre$/ });
  await expect(more).toBeVisible();

  await more.click();
  await expect(rows).toHaveCount(20);

  // Each press is one more batch, and the offer goes when there is nothing left behind it.
  await cadre.getByRole('button', { name: /more chats in cadre$/ }).click();
  await expect(cadre.getByRole('button', { name: /more chats in/ })).toHaveCount(0);
});

/** A project that fits in one batch is not given a control that would do nothing. */
test('no offer is drawn when everything already fits', async ({ page }) => {
  await gotoScenario(page, 'sidebar-default');

  await expect(page.getByRole('button', { name: /more chats in/ })).toHaveCount(0);
});

/**
 * The batch size is per machine and lives beside the sort and the horizon, which is where every
 * other list preference for that machine already is.
 */
test('the batch size is a control in the machine switcher', async ({ page }) => {
  await gotoScenario(page, 'sidebar-load-more');

  await page.getByLabel('Switch machine').click();
  const group = page.getByRole('group').filter({ has: page.getByRole('menuitemradio', { name: '25' }) });
  await expect(group.getByRole('menuitemradio', { name: '10' })).toHaveAttribute('aria-checked', 'true');

  await group.getByRole('menuitemradio', { name: '25' }).click();
  // The menu stays open -- these are the current value of a setting, not commands -- so the list
  // behind it has already re-scaled by the time the reader looks back at it.
  await page.keyboard.press('Escape');
  const cadre = page.getByRole('group', { name: 'cadre', exact: true });
  await expect(cadre.getByRole('button', { name: /^open session / })).toHaveCount(24);
});
