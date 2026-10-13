import { expect, test } from './_fixtures.js';
import { gotoScenario } from './_ready';

/**
 * Pinning, and the thing that changed about it: a pinned session is **hoisted into a band of its
 * own** rather than merely sorted to the top of its group.
 *
 * That is why every locator below is scoped. A pin does not *move* the row -- it is a shortcut, not
 * a relocation, so the session is drawn twice on purpose: once in the band and once where it has
 * always been. An unscoped `more actions for <title>` therefore matches two triggers the moment the
 * pin lands, and the strict-mode violation that produces reads exactly like the duplication this
 * test exists to assert.
 */
test('pins a session into a band of its own, and puts it back when unpinned', async ({ page }) => {
  await gotoScenario(page, 'sidebar-session-horizon');
  const title = 'Bump the bundle budget';
  const chats = page.getByRole('region', { name: 'chats' });
  const band = page.getByRole('region', { name: 'pinned sessions' });
  const rows = chats.getByRole('button', { name: /^open session / });

  // Nothing is pinned yet, so there is no band at all: it is curated, not a permanent shelf.
  await expect(band).toHaveCount(0);
  await expect(rows.first()).not.toHaveAccessibleName(new RegExp(title));

  await chats.getByLabel(`more actions for ${title}`, { exact: true }).click();
  await expect(page.getByRole('menuitem').nth(1)).toHaveText('Pin');
  // `menuitem`, because Pin is now *also* a button on the row -- one click, no menu -- and both
  // carry the same name by design: the glyph needs the words a screen reader would not get from it.
  await page.getByRole('menuitem', { name: `pin session ${title}` }).click();

  // The band appears, holds it, and is above everything -- so it is also the first row in the list.
  await expect(band).toBeVisible();
  await expect(band.getByRole('button', { name: /^open session / })).toHaveCount(1);
  await expect(rows.first()).toHaveAccessibleName(new RegExp(title));
  await expect(rows.first()).toHaveAccessibleDescription('Claude Pinned');
  // And it is still under its project, which is the half that makes this a shortcut rather than a
  // move: taking it out of the group would leave that group's own count disagreeing with its rows.
  await expect(chats.getByRole('button', { name: new RegExp(`^open session .*${title}`) })).toHaveCount(2);

  // Unpin from the band's copy, which is the one a reader has in front of them.
  await band.getByLabel(`more actions for ${title}`, { exact: true }).click();
  await expect(page.getByRole('menuitem').nth(1)).toHaveText('Unpin');
  await page.getByRole('menuitem', { name: `unpin session ${title}` }).click();

  await expect(band).toHaveCount(0);
  await expect(rows.first()).toHaveAccessibleName(/Fix the transport race/);
});
