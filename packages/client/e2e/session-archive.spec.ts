import { expect, test } from './_fixtures.js';
import { gotoScenario } from './_ready';

/**
 * **Filing a conversation takes it out of the list**, which is the whole of what archiving is for.
 *
 * `done` used to sink the row instead: it stayed where its own recency put it, greyed and struck
 * through, so the list was exactly as long afterwards. What replaces it is the count at the foot --
 * the only thing on screen saying the archive is not empty, and the only way a reader can tell
 * filing from losing.
 */
test('an archived conversation leaves the list, and the foot says where it went', async ({ page }) => {
  await gotoScenario(page, 'sidebar-archived');
  const chats = page.getByRole('region', { name: 'chats' });

  /*
    Asserted on the **title text**, not on the row's `aria-label`.

    An archived row is labelled `open done session ...` rather than `open session ...`, so a locator
    anchored on the latter cannot match one whether or not it is drawn -- which made the first
    version of this test pass with the filter removed. The title is on screen in both forms, so it
    is the thing that actually distinguishes present from absent.
  */
  await expect(chats.getByText('Why does the relay drop frames after a reconnect?')).toHaveCount(0);
  await expect(chats.getByText('Fix the transport race')).toBeVisible();
  const count = chats.getByRole('button', { name: '2 archived' });
  await count.click();
  const archive = page.locator('[data-cadre-workspace-page="archived"]');
  await expect(archive.getByRole('list', { name: 'archived conversations' })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByTestId('workspace-page-close').click();
  await expect(archive).toHaveCount(0);
  await expect(count).toBeFocused();
});

/** Nothing filed, nothing said: the count is a destination, not a permanent row of chrome. */
test('no archive count is drawn when nothing has been filed', async ({ page }) => {
  await gotoScenario(page, 'sidebar-default');

  await expect(page.getByRole('region', { name: 'chats' }).getByRole('button', { name: /archived$/ })).toHaveCount(0);
});

/**
 * Pin and Archive are on the row itself, one click each.
 *
 * They are hover-revealed, so the assertion is that they exist and are reachable rather than that
 * they are painted -- `hit-targets.spec.ts` is where the 24px squares are measured.
 */
test('every row carries its own pin and archive', async ({ page }) => {
  await gotoScenario(page, 'sidebar-default');
  const title = 'Fix the transport race';

  await expect(page.getByRole('button', { name: `pin session ${title}`, exact: true })).toHaveCount(1);
  await expect(page.getByRole('button', { name: `archive session ${title}`, exact: true })).toHaveCount(1);
  // The menu keeps its copies: that is where a keyboard reader finds every verb in one place, and
  // where the words are -- a glyph alone does not say "archive" to somebody who has not met it.
  await page.getByLabel(`more actions for ${title}`, { exact: true }).click();
  await expect(page.getByRole('menuitem', { name: `pin session ${title}` })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: `archive session ${title}` })).toBeVisible();
});

/**
 * The card on a session row, which is where the row's folder is said.
 *
 * The row is one line and carries no path, because within a group every row shares a checkout and a
 * path per row is a column of identical text. The machine is here for the case the group heading
 * cannot cover: a reader who has switched machines and is looking at a title they remember from the
 * other one.
 */
test('the session card names the machine and the folder', async ({ page }) => {
  await gotoScenario(page, 'sidebar-session-card');

  const card = page.getByRole('dialog');
  await expect(card).toContainText('Fix the transport race');
  await expect(card).toContainText('Studio Workstation');
  await expect(card).toContainText('cadre');
  await expect(card).toContainText('Claude');
});

/**
 * The archive page draws the chat list's own one-line rows: the click opens the conversation, and
 * Unarchive is the row's hover action and its menu item -- no bordered cards, no second layout.
 */
test('the archive page lists what was filed as one-line rows', async ({ page }) => {
  await gotoScenario(page, 'workspace-archived-page');
  const list = page.getByRole('list', { name: 'archived conversations' });

  await expect(list.getByText('Why does the relay drop frames after a reconnect?')).toBeVisible();
  await expect(list.getByRole('button', { name: /^open done session / })).toHaveCount(2);
  await expect(list.getByRole('button', { name: /^unarchive session / })).toHaveCount(2);
  // One line: the row is no taller than a chat-list row (28px), where the old card was two lines
  // inside a border.
  const box = await list.getByRole('button', { name: /^open done session Why does the relay/ }).boundingBox();
  expect(box?.height ?? 0).toBeLessThanOrEqual(32);
});

test('an archived conversation opens from its row, and stays archived until somebody writes in it', async ({ page }) => {
  await gotoScenario(page, 'workspace-archived-page');
  const row = page.getByRole('button', { name: /^open done session Why does the relay/ });

  await row.click();

  await expect(row).toHaveAttribute('aria-current', 'page');
  const sent = await page.evaluate(() => (window.__cadreScenario?.sent ?? []).map((command) => command.type));
  // Opening it is reading it: no `setDone` is sent. Sending a message is what brings it back, and
  // that is the daemon's rule -- `src/archive.e2e.test.ts` drives it against the real binary.
  expect(sent).not.toContain('session.setDone');
});

test('an archived conversation is unarchived from its row', async ({ page }) => {
  await gotoScenario(page, 'workspace-archived-page');
  const title = 'Why does the relay drop frames after a reconnect?';

  await page.getByRole('button', { name: /^open done session Why does the relay/ }).hover();
  await page.getByRole('button', { name: `unarchive session ${title}`, exact: true }).click();

  const setDone = await page.evaluate(() =>
    (window.__cadreScenario?.sent ?? []).filter((command) => command.type === 'session.setDone'));
  expect(setDone).toEqual([expect.objectContaining({ done: false })]);
});

test('the archived row menu offers Unarchive too', async ({ page }) => {
  await gotoScenario(page, 'workspace-archived-page');
  const title = 'Why does the relay drop frames after a reconnect?';

  await page.getByLabel(`more actions for ${title}`, { exact: true }).click();
  await page.getByRole('menuitem', { name: `unarchive session ${title}` }).click();

  const setDone = await page.evaluate(() =>
    (window.__cadreScenario?.sent ?? []).filter((command) => command.type === 'session.setDone'));
  expect(setDone).toEqual([expect.objectContaining({ done: false })]);
});
