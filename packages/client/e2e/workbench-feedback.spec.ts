/**
 * What the workbench *tells* you: which files an agent has touched, and when the editor itself did
 * not come up.
 *
 * Both are assertions about the real workbench rather than about a fixture. The decorations are
 * rendered by VS Code's own tree from a provider registered against the real `IDecorationsService`
 * (the one from `base-service-override`, not the no-op stub in `missing-services.js` - a provider
 * registered against that would be silently inert and this file is what catches it), and the failure
 * card is the app's own surface over two genuinely empty part boxes.
 */
import { expect, test } from "@playwright/test";
import { gotoScenario } from "./_ready";

/**
 * The decoration is read from the row's `aria-label`, not from a CSS class.
 *
 * `IconLabel` puts the decoration's tooltip there (`"<path> • Modified"`), which makes it both the
 * thing a screen reader announces and the only text-shaped evidence in the row: the badge letter
 * itself is `content:` on a generated CSS rule, so it is invisible to the DOM. The
 * `monaco-decoration-*` classes are generated per decoration and carry a hash in their name, so they
 * are asserted by prefix where the *kind* of decoration matters.
 */
function explorerRow(page: import("@playwright/test").Page, name: string) {
  return page.locator(`.explorer-folders-view .monaco-list-row[aria-label="${name}"] .monaco-icon-label`);
}

test.describe("worktree status in the Explorer", () => {
  test("marks a modified file and colours the folders above it", async ({ page }) => {
    await gotoScenario(page, "workbench-dirty-files");

    // The file the daemon reported as modified, in the worktree it belongs to - not in the primary
    // checkout, whose copy of the same relative path is untouched.
    const sample = explorerRow(page, "sample.ts");
    await expect(sample).toHaveAttribute(
      "aria-label",
      "C:\\work\\cadre-sidebar\\packages\\client\\src\\sample.ts • Modified",
    );
    // A badge of its own, rather than the inherited "contains changes" mark a folder gets.
    await expect(sample).toHaveClass(/monaco-decoration-itemBadge-/);

    // Bubbled: the folders that contain a change say so, which is what makes a change visible
    // without expanding the tree to find it. `packages` under the *primary* checkout contains
    // nothing dirty and must stay unmarked - the bubble is not a "somewhere in this project" mark.
    await expect(explorerRow(page, "cadre (feat/sidebar)")).toHaveClass(/monaco-decoration-bubbleBadge-/);
    await expect(explorerRow(page, "packages")).not.toHaveClass(/monaco-decoration-/);
  });
});

test.describe("a workbench that could not start", () => {
  test("says so, with a retry, over the empty parts", async ({ page }) => {
    await gotoScenario(page, "workbench-start-failed");

    // The failure this exists for: both part boxes are on screen and both are empty. That is what a
    // user was left with, plus one console line they could not reach.
    for (const part of ["sidebar", "editor"]) {
      await expect(page.locator(`[data-workbench-part="${part}"] .part`)).toHaveCount(0);
    }

    const alert = page.getByRole("alert");
    await expect(alert).toContainText("The editor could not start");
    // The reason, verbatim - the difference between a bug report with evidence and one without.
    await expect(alert).toContainText("Failed to fetch dynamically imported module");
    await expect(alert.getByRole("button", { name: "Retry" })).toBeVisible();
    // A reload as well, for the failure a retry provably cannot fix: the module map remembers a
    // failed dynamic import, so re-running the same `import()` returns the same rejection.
    await expect(alert.getByRole("button", { name: "Reload" })).toBeVisible();

    await alert.getByRole("button", { name: "Dismiss" }).click();
    await expect(page.getByRole("alert")).toHaveCount(0);
  });
});
