/**
 * **A git diff in the Review tab, in a real browser** - a commit's, and one file's uncommitted
 * changes.
 *
 * These used to be reached from rows of the Summary card's built-in git sections
 * (`summary-git.spec.ts`). Those sections are gone - git in the card is the `cadre.git-panel`
 * plugin's (#1103) - but the Review tab drawing a git diff is still shipped: the plugin bridge's
 * `openReviewDiff` lands here. The scenarios open it the same way the bridge does
 * (`openGitDiff` in `scenarios/registry.tsx`), so what is asserted is the pane, not a door.
 *
 * `serial`: both cases open an editor into the one persisted workbench layout.
 */
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test.describe.serial("a git diff in the Review tab", () => {
  test("a commit opens showing its own diff", async ({ page }) => {
    await page.setViewportSize({ width: 1500, height: 900 });
    await gotoScenario(page, "buddy-git-commit-review");
    const pane = page.locator("[data-cadre-review-pane][data-session-id='session-editor']");
    await expect(pane).toHaveCount(1);
    // Scoped to the commit, not to the session's edits, and drawn by the git reader.
    await expect(pane.locator("[data-review-source='git']")).toHaveCount(1);
    await expect(pane.locator("[data-review-git-scope]")).toHaveText(/Commit/);
    await expect(pane.locator("[data-review-file]").first()).toBeVisible();
    // The commit asked for, named in the patch the fixture built for that sha.
    await expect(pane).toContainText("4f2a1c9");
  });

  test("one file's uncommitted changes open showing that file's diff", async ({ page }) => {
    await page.setViewportSize({ width: 1500, height: 900 });
    await gotoScenario(page, "buddy-git-change-review");
    const pane = page.locator("[data-cadre-review-pane][data-session-id='session-editor']");
    await expect(pane).toHaveCount(1);
    await expect(pane.locator("[data-review-source='git']")).toHaveCount(1);
    await expect(pane.locator("[data-review-git-scope]")).toHaveText(/Uncommitted changes/);
    // The fixture names the file in the patch, so this fails if the wrong path was asked for.
    await expect(pane).toContainText("GitSections.tsx");
  });
});
