/**
 * What the workbench *tells* you: which files an agent has touched, and when the editor itself did
 * not come up.
 *
 * Both are assertions about the real workbench rather than about a fixture. The decorations are
 * rendered by VS Code's own label widget from a provider registered against the real
 * `IDecorationsService` (the one from `base-service-override`, not the no-op stub in
 * `missing-services.js` - a provider registered against that would be silently inert and this file
 * is what catches it), and the failure card is the app's own surface over two genuinely empty part
 * boxes.
 */
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * The decoration is read as **classes on the active tab's label**, and read there for two reasons.
 *
 * The tab is the surface. The sidebar's file tree is deleted (`workbench/views.tsx`), so of the
 * places VS Code names a file, the editor tab is the one on screen; `MultiEditorTabsControl` asks
 * for `fileDecorations: { colors, badges }` and both settings default to `true`, which is what
 * makes a tab draw one at all.
 *
 * And a class is the only stable evidence there. `DecorationRule` generates
 * `monaco-decoration-itemColor-<hash>` for the colour and `monaco-decoration-itemBadge-<hash>` for
 * the badge and `ResourceLabel` pushes both into the label's classes, but the badge *letter* is
 * `content:` on the generated rule, so it is invisible to the DOM. The tooltip is no better: it is
 * appended to the label's title, which only becomes an `aria-label` when that title is a plain
 * string - and a preview tab's is a markdown object. So: prefixes, matched on the class list.
 *
 * The **active** tab rather than a named one, scoped to the active group: both files here are
 * called `sample.ts`, which is the entire point of the pair, so nothing in a tab's name tells them
 * apart.
 */
function activeTabLabel(page: import("@playwright/test").Page) {
  return page.locator(".editor-group-container.active .tab.active .monaco-icon-label");
}

const activeResource = async (page: import("@playwright/test").Page) =>
  (await page.evaluate(() => window.__cadreWorkbench!.activeEditor()))?.resource;

test.describe("worktree status on the editor tab", () => {
  test("badges the modified file, and leaves the clean copy of the same path alone", async ({ page }) => {
    // The scenario opens `C:/work/cadre-sidebar/packages/client/src/sample.ts` - the file the
    // daemon reported as modified, in the worktree it belongs to.
    await gotoScenario(page, "workbench-dirty-files");
    await expect.poll(() => activeResource(page)).toContain("cadre-sidebar");

    await expect(activeTabLabel(page)).toHaveClass(/monaco-decoration-itemBadge-/);
    // The colour half comes from a separate setting and a separate class, so it is worth its own
    // assertion: badges on and colours off is a real configuration.
    await expect(activeTabLabel(page)).toHaveClass(/monaco-decoration-itemColor-/);

    // The primary checkout's copy of the same relative path is untouched. This is the assertion
    // that the status was resolved against its own worktree root rather than against the project -
    // the failure `worktreeFileDecorations` exists to prevent decorates this one too.
    await page.evaluate(() => window.__cadreWorkbench!.openFile("C:/work/cadre/packages/client/src/sample.ts"));
    await expect.poll(() => activeResource(page)).toContain("c%3A/work/cadre/packages/client/src/sample.ts");
    await expect(activeTabLabel(page)).not.toHaveClass(/monaco-decoration-/);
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
