import { expect, test } from './_fixtures.js';
import { gotoScenario } from './_ready';

test('pins a session above newer chats and restores its order when unpinned', async ({ page }) => {
  await gotoScenario(page, 'sidebar-session-horizon');
  const title = 'Bump the bundle budget';
  await page.getByLabel(`more actions for ${title}`, { exact: true }).click();
  await expect(page.getByRole('menuitem').nth(1)).toHaveText('Pin');
  await page.getByLabel(`pin session ${title}`, { exact: true }).click();
  const rows = page.getByRole('button', { name: /^open session / });
  await expect(rows.first()).toHaveAccessibleName(new RegExp(title));
  await expect(rows.first()).toHaveAccessibleDescription('Pinned');
  await page.getByLabel(`more actions for ${title}`, { exact: true }).click();
  await expect(page.getByRole('menuitem').nth(1)).toHaveText('Unpin');
  await page.screenshot({ path: '/tmp/session-pin-menu.png' });
  await page.getByLabel(`unpin session ${title}`, { exact: true }).click();
  await expect(rows.first()).toHaveAccessibleName(/Fix the transport race/);
});
