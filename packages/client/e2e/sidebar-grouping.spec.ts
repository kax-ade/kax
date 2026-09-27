import { expect, test } from './_fixtures.js';
import { gotoScenario } from './_ready';

/**
 * **The sibling-worktree fold, end to end.**
 *
 * This is the one test that holds the *wiring* down rather than the rule. `projectIdForCwd` folds a
 * worktree into its project only when it is handed the daemon's worktree listing, and every unit
 * test of that rule calls `buildChatListModel` directly and supplies the listing itself -- so the
 * hook forgetting to pass it (which it did) is green in every one of them and inert in the app.
 *
 * `C:/work/cadre-sidebar` is a worktree of `C:/work/cadre`. It is *not* a path-prefix match: the
 * prefix test requires a boundary, deliberately, so that `cadre-fix` belonging to somebody else is
 * not swallowed. Only `WorktreeInfo.projectId` says these two are one project.
 */
test('folds a worktree session under its project, and under its checkout when grouping by folder', async ({ page }) => {
  await gotoScenario(page, 'sidebar-project-card');

  const chats = page.getByRole('region', { name: 'chats' });
  const headings = chats.getByRole('heading', { level: 3 });
  // One heading for the repo, and none for the worktree beside it.
  await expect(headings.filter({ hasText: /^cadre$/ })).toHaveCount(1);
  await expect(headings.filter({ hasText: 'cadre-sidebar' })).toHaveCount(0);
  // The worktree's own session is listed, under that one heading.
  await expect(chats.getByRole('button', { name: /^open session .*Rework the pane splitter/ })).toBeVisible();

  // The other reading of the same machine: a heading per *folder*, and a worktree is not one (#914)
  // -- its sessions are filed under the checkout it was cut from.
  await gotoScenario(page, 'sidebar-group-by-folder');
  const folders = page.getByRole('region', { name: 'chats' }).getByRole('heading', { level: 3 });
  await expect(folders.filter({ hasText: 'cadre-sidebar' })).toHaveCount(0);
  await expect(folders.filter({ hasText: /^cadre$/ })).toHaveCount(1);
});

/**
 * The card is the only surface that can name *every* folder a project owns, which is why the path
 * moved here rather than onto the rows. A project with one checkout could have been served by the
 * old single `path` field; a local project with several folders filed under it (#914) could not.
 */
test('the project card names every folder the project owns', async ({ page }) => {
  await gotoScenario(page, 'sidebar-project-card');

  const card = page.getByRole('dialog');
  await expect(card).toContainText('C:/work/cadre');
  // A worktree is part of its checkout, not a folder the project owns (#914).
  await expect(card).not.toContainText('C:/work/cadre-sidebar');
  // The count is what the project *holds*, not the number of rows the horizon let through.
  await expect(card).toContainText(/\d+ sessions/);
  await expect(card.getByText('Edit project')).toBeVisible();
});

/**
 * A pin is a shortcut, not a move. The session appears twice on purpose: once in the band, once
 * where it has always been -- taking it out of its group would also make the group's count disagree
 * with its own rows.
 */
test('a pinned session is hoisted into its own band and still listed under its project', async ({ page }) => {
  await gotoScenario(page, 'sidebar-pinned-bands');

  const band = page.getByRole('region', { name: 'pinned sessions' });
  await expect(band).toBeVisible();
  // `^open session ` anchors on the row itself: every row also carries a "more actions for ..."
  // menu trigger whose name contains the same title, so a bare title regex matches twice per row
  // and would have read as the duplication this test is about.
  const row = /^open session .*Why does the relay drop frames/;
  await expect(band.getByRole('button', { name: row })).toHaveCount(1);
  // Twice in the list as a whole: the band's copy and the project group's.
  await expect(page.getByRole('region', { name: 'chats' }).getByRole('button', { name: row })).toHaveCount(2);
});

/** The bands are curated, so a machine with nothing pinned draws neither of them. */
test('neither band is drawn when nothing is pinned', async ({ page }) => {
  await gotoScenario(page, 'sidebar-default');

  await expect(page.getByRole('region', { name: 'pinned sessions' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'pinned plugins' })).toHaveCount(0);
});
