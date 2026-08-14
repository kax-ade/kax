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
    //
    // Compared **separator- and case-insensitively**, because the path in this label is spelled by
    // VS Code's own `ILabelService`, which formats for the OS the *window* is on: `C:\work\...` in
    // a Windows browser, `c:/work/...` in a Linux one, for the same file on the same machine. That
    // is a per-window formatting rule with no per-authority hook (the same limitation `fsProvider`
    // records for the `PathCaseSensitive` capability), so asserting one spelling asserted which
    // runner CI happened to use. What this test is about - which worktree's copy is marked, and
    // that it is marked Modified - is untouched by the comparison.
    const sample = explorerRow(page, "sample.ts");
    await expect
      .poll(async () => (await sample.getAttribute("aria-label"))?.replace(/\\/g, "/").toLowerCase())
      .toBe("c:/work/cadre-sidebar/packages/client/src/sample.ts • modified");
    // A badge of its own, rather than the inherited "contains changes" mark a folder gets.
    await expect(sample).toHaveClass(/monaco-decoration-itemBadge-/);

    // Bubbled: the folders that contain a change say so, which is what makes a change visible
    // without expanding the tree to find it. `packages` under the *primary* checkout contains
    // nothing dirty and must stay unmarked - the bubble is not a "somewhere in this project" mark.
    await expect(explorerRow(page, "cadre (feat/sidebar)")).toHaveClass(/monaco-decoration-bubbleBadge-/);
    await expect(explorerRow(page, "packages")).not.toHaveClass(/monaco-decoration-/);
  });
});

/**
 * The one destructive thing an Explorer right-click can do.
 *
 * "Discard worktree" used to send `worktree.remove` on the click: no dialog, no undo, and one
 * mis-aimed right-click - the rows are 22 px apart - away from removing an agent's checkout. This is
 * the gate that a menu click *asks* and that only an answer dispatches, driven through the real VS
 * Code context menu because the menu is the whole surface being complained about.
 */
test.describe("discarding a worktree from the Explorer", () => {
  const sent = (page: import("@playwright/test").Page) =>
    page.evaluate(() => (window.__cadreScenario?.sent ?? []).map((message: { type?: string }) => message.type ?? ""));

  async function openDiscardPrompt(page: import("@playwright/test").Page) {
    await gotoScenario(page, "workbench-multi-root");
    await page
      .locator(".explorer-folders-view .monaco-list-row")
      .filter({ hasText: "cadre (feat/sidebar)" })
      .first()
      .click({ button: "right" });
    const item = page.getByRole("menuitem", { name: "Discard worktree" });
    await expect(item).toBeVisible();
    // A VS Code menu arms its mouse-up handler on a 100 ms `RunOnceScheduler`, so a click sooner than
    // that is silently ignored - no error, no dispatch, and a green test that proved nothing.
    await page.waitForTimeout(250);
    await item.click();
  }

  test("asks before it removes anything, and sends nothing until it is answered", async ({ page }) => {
    await openDiscardPrompt(page);

    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("feat/sidebar");
    // The mitigating fact, said rather than left to be guessed at: git refuses to remove a dirty
    // worktree, so uncommitted work is not what is at stake.
    await expect(dialog).toContainText(/uncommitted/i);
    expect(await sent(page)).not.toContain("worktree.remove");

    await dialog.getByRole("button", { name: "Discard worktree" }).click();

    await expect.poll(() => sent(page)).toContain("worktree.remove");
  });

  test("removes nothing when the prompt is declined", async ({ page }) => {
    await openDiscardPrompt(page);

    await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();

    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(await sent(page)).not.toContain("worktree.remove");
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
