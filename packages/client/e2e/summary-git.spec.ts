/**
 * The Summary card's git sections (#1063), in a real browser.
 *
 * What jsdom cannot say: that a commit or a changed file opens the right panel at the right diff,
 * and that the sections a session with a repository draws are the ones the daemon sent, on screen,
 * in the card's own column. The data itself is the scenario's fake daemon (`answerVcs` in
 * `scenarios/registry.tsx`); the *correctness* of what git reports is proved daemon-side, over a
 * real temporary repository (`crates/cadred/src/git_view.rs`).
 */

import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";
import { openSummaryCard } from "./_summary.js";

const card = "[data-testid='summary-card']";
const branchSection = "[data-testid='summary-git-branch']";

/*
  `serial`, because two of the cases below open the Review tab in the real workbench, and the
  workbench layout is persisted for the whole origin - `turn-diffs.spec.ts` and `subagents.spec.ts`
  declare it for the same reason. The failure mode this avoids is a case that passes alone and is
  red beside its neighbours.
*/
test.describe.serial("the Summary card's git sections", () => {
  test("shows the branch, the worktree, the commits and the uncommitted files", async ({ page }) => {
    await page.setViewportSize({ width: 1500, height: 900 });
    await gotoScenario(page, "session-summary-card-wide");
    await openSummaryCard(page);

    // Branch, and the checkout it is a worktree of.
    const branch = page.locator(branchSection).first();
    await expect(branch).toBeVisible();
    await expect(branch).toContainText("summary-git-width");
    await expect(page.locator("[data-testid='summary-git-worktree']")).toContainText("gear-cadre");
    await expect(page.locator("[data-testid='summary-git-repo']")).toContainText("gear-cadre");

    // The commits this chat made (#1134), newest first, with their short sha. The branch's own
    // history is behind a disclosure now, so the first row is the chat's, not the branch's.
    const commits = page.locator("[data-testid='summary-git-session-commit']");
    await expect(commits.first()).toContainText("keep the session name draft");
    await expect(commits.first()).toContainText("4f2a1c9");

    // The uncommitted files, with their counts; a binary one says so instead of counting.
    const changes = page.locator("[data-testid='summary-git-change']");
    expect(await changes.count()).toBeGreaterThan(4);
    await expect(changes.first()).toContainText("GitSections.tsx");
    await expect(changes.first()).toContainText("+42");

    // The pull requests the fake `gh` answered with.
    await expect(page.locator("[data-testid='summary-git-pr']")).toContainText("#1061");
  });

  /**
   * The click opens the Review tab **beside the chat**, in the real workbench (`buddy-git-summary`
   * is a workbench scenario). `serial`: every case opens an editor into one persisted layout.
   */
  test("opens a commit in the right panel, showing its own diff", async ({ page }) => {
    await page.setViewportSize({ width: 1500, height: 900 });
    await gotoScenario(page, "buddy-git-summary");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    // Buddy mode puts more than one panel on screen, so the card starts behind the toggle.
    await openSummaryCard(page);

    // The row's own sha, so the assertions below are about *that* commit rather than any commit.
    const sha = (await page.locator("[data-testid='summary-git-session-commit']").first().getAttribute("data-sha"))!;
    await page.locator("[data-testid='summary-git-session-commit']").first().click();
    const pane = page.locator("[data-cadre-review-pane][data-session-id='session-editor']");
    await expect(pane).toHaveCount(1);
    // Scoped to the commit, not to the session's edits, and drawn by the git reader.
    await expect(pane.locator("[data-review-source='git']")).toHaveCount(1);
    // A git scope has no scopes to choose between, so the label replaces the scope menu.
    await expect(pane.locator("[data-review-git-scope]")).toHaveText(/Commit/);
    // **The commit that was clicked**, named in the patch the fixture built for that sha: a wrong
    // sha would carry the wrong one's name here.
    await expect(pane.locator("[data-review-file]").first()).toBeVisible();
    await expect(pane).toContainText(sha.slice(0, 7));
    await expect(pane).toContainText("This file is the plugin boundary");
  });

  test("opens an uncommitted file in the right panel, showing its uncommitted diff", async ({ page }) => {
    await page.setViewportSize({ width: 1500, height: 900 });
    await gotoScenario(page, "buddy-git-summary");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await openSummaryCard(page);

    // The same, on the worktree side: the file named by the row is the file whose diff opens.
    const path = (await page.locator("[data-testid='summary-git-change']").first().getAttribute("data-path"))!;
    await page.locator("[data-testid='summary-git-change']").first().click();
    const pane = page.locator("[data-cadre-review-pane][data-session-id='session-editor']");
    await expect(pane).toHaveCount(1);
    await expect(pane.locator("[data-review-source='git']")).toHaveCount(1);
    await expect(pane.locator("[data-review-git-scope]")).toHaveText(/Uncommitted changes/);
    // The fixture names the file in the patch, so this fails if the wrong path was asked for.
    await expect(pane).toContainText(path.split("/").at(-1)!);
  });

  /**
   * **A folder that is not a repository draws no git sections at all.**
   *
   * On the scenario that *answers* `notRepo: true` - an earlier cut of this spec loaded a scenario
   * with a repository and asserted only the card's width, which would have passed with every git
   * section drawn wrongly. (Raised by an independent review.)
   */
  test("draws no git sections when the session's folder is not a repository", async ({ page }) => {
    await page.setViewportSize({ width: 1500, height: 900 });
    await gotoScenario(page, "session-summary-card-empty");
    /*
      The card is pinned, so the section it *does* draw is on screen: the claim is a comparison, not
      an absence that a blank card would also satisfy.

      That section is Outputs, not Goals. This asserted `plan` while #1063's always-present sections
      meant an empty chat still drew one; Goals is hidden when the session has no plan now (owner,
      2026-10-01: "if goal / loop / subagent are empty, hide this section in the panel"), and Outputs
      is the one section that keeps its empty state. Asserting on a section that is correctly absent
      would have made this case fail for a reason that has nothing to do with git.
    */
    await expect(page.locator(card)).toHaveAttribute("data-mode", "wide");
    await expect(page.locator(`${card} [data-summary-section='outputs']`)).toBeVisible();
    await expect(page.locator(`${card} [data-summary-section^='git']`)).toHaveCount(0);
    await expect(page.locator("[data-testid='summary-git-loading']")).toHaveCount(0);
    await expect(page.locator("[data-testid='summary-git-error']")).toHaveCount(0);
  });
});
