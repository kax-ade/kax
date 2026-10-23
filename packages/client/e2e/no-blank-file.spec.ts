/**
 * Double-clicking editor chrome must not conjure a file.
 *
 * Stock VS Code answers a double-click on the empty part of a tab bar by opening an untitled
 * buffer (`MultiEditorTabsControl.registerTabsContainerListeners`), and answers one anywhere in an
 * *empty* editor group the same way (`EditorGroupView.registerContainerListeners`). Neither is
 * behind a setting. In an IDE with a file tree that affordance has a story; here the right column
 * is a previewer whose contents all arrive from somewhere else, so what a mis-aimed double-click
 * produced was an `Untitled-1` tab the user did not ask for, which buddy mode then files as a
 * reference editor and the layout brings back after a restart.
 *
 * `newFileGuard.ts` stops the gesture in the capture phase, and this is the only place that can say
 * it worked: the listeners being suppressed belong to vendored controls that have to be real. The
 * aiming - which gestures survive - is covered by `src/workbench/newFileGuard.test.ts`.
 *
 * **Both vendored routes are driven, not just the reachable-looking one.** The guard's two
 * conditions rest on two vendored class names, and if either moved the feature would come back with
 * nothing raising a word. A suite that only pressed tab bars would keep passing while
 * `.editor-group-container.empty` rotted.
 */
import { test, expect } from "./_fixtures.js";
import { expect as playwrightExpect, type Locator, type Page } from "@playwright/test";
import { gotoScenario } from "./_ready";

// Wide enough that buddy mode splits the two groups side by side, which is what these cases assert:
// below a 1448px editor area the right group stacks above the chat (`BUDDY_STACK_BELOW_PX`).
test.use({ viewport: { width: 1920, height: 800 } });

/** The previewer's tab bar - the second group's, the first being the chat's hidden one. */
function previewTabBar(page: Page): Locator {
  return page.locator(".editor-group-container").nth(1).locator(".tabs-container");
}

/**
 * Double-click past the last tab, twice over, having first checked what is under the cursor.
 *
 * The hit test is not ceremony. The vendored handler declines unless `e.target` is the container
 * itself, so a press that lands on a wide last tab - or on the add-tab dropdown, or a scrollbar -
 * is a *different gesture*, one stock VS Code ignores without help from anybody. A test that
 * drifted onto one would go on passing with the guard deleted, which is the failure this whole
 * file exists to rule out. `elementFromPoint` is the same hit test the browser will do when the
 * click is dispatched, so it answers the question rather than approximating it.
 *
 * Twice because one press that silently did nothing is also what a guard aimed at the wrong
 * element looks like.
 */
async function doubleClickTheEmptyEnd(page: Page, bar: Locator): Promise<void> {
  const box = await bar.boundingBox();
  playwrightExpect(box, "the previewer's tab bar has no box").not.toBeNull();
  const point = { x: box!.width - 6, y: box!.height / 2 };
  const hit = await page.evaluate(
    ({ x, y }) => {
      const element = document.elementFromPoint(x, y);
      return element ? [...element.classList] : null;
    },
    { x: box!.x + point.x, y: box!.y + point.y },
  );
  playwrightExpect(hit, "nothing is under the press point").not.toBeNull();
  playwrightExpect(
    hit,
    "the press has to land on the tab bar's own background, or the vendored handler declines it "
      + "and this test proves nothing",
  ).toContain("tabs-container");

  for (let press = 0; press < 2; press++) await bar.dblclick({ position: point });
}

/** Long enough for an open to have appeared; there is no event to wait for when nothing happens. */
async function settle(page: Page): Promise<void> {
  await page.waitForTimeout(500);
}

test.describe("no blank file from a double-click", () => {
  test("double-clicking beside the previewer's tab opens nothing", async ({ page }) => {
    await gotoScenario(page, "buddy-split");
    const tabs = page.locator(".tabs-container .tab");
    const before = await tabs.count();
    expect(before).toBeGreaterThan(0);

    await doubleClickTheEmptyEnd(page, previewTabBar(page));

    await settle(page);
    // The count as well as the name, so a differently-named blank buffer cannot slip through.
    await expect(page.locator(".tabs-container .tab", { hasText: /^Untitled/ })).toHaveCount(0);
    await expect(tabs).toHaveCount(before);
    // The file that *was* open still is: a guard that closed something would fail here.
    await expect(page.locator(".tabs-container .tab", { hasText: "sample.ts" })).toHaveCount(1);
  });

  test("double-clicking the empty previewer's header opens nothing", async ({ page }) => {
    await gotoScenario(page, "buddy-preview-empty");
    // The empty state is an editor input rather than an empty group (`previewColumn.ts`), so this
    // is the tab-bar route again - reached from the screen a user is most likely to double-click,
    // because it is the one with nothing on it.
    const tabs = page.locator(".tabs-container .tab");
    const before = await tabs.count();

    await doubleClickTheEmptyEnd(page, previewTabBar(page));

    await settle(page);
    await expect(page.locator(".tabs-container .tab", { hasText: /^Untitled/ })).toHaveCount(0);
    await expect(tabs).toHaveCount(before);
    await expect(page.locator("[data-cadre-preview-pane]")).toHaveCount(1);
  });

  /**
   * The other vendored route: a group with **no editors at all**, where the whole body answers a
   * double-click rather than only the tab bar.
   *
   * Reached by closing everything, which is a state the app really has - `workbench.spec.ts`
   * already asserts a zero-tab layout twice. Buddy mode is not involved: it is the group *count*
   * that its rules govern, and with nothing open there is one group and nothing to enforce.
   */
  test("double-clicking an editor group with nothing in it opens nothing", async ({ page }) => {
    await gotoScenario(page, "editor-file");
    await page.evaluate(() => window.__cadreWorkbench!.runCommand("workbench.action.closeAllEditors"));
    await expect(page.locator(".tabs-container .tab")).toHaveCount(0);

    // The class the guard reads, asserted before it is relied on: this is the vendored name that
    // would take the guard with it if it moved.
    const group = page.locator(`.${"editor-group-container"}.empty`);
    await expect(group).toHaveCount(1);
    /*
      Closing every tab now deselects the chat too (#975), so the workspace's start page comes up
      over the empty group, as #944 means it to. The group's own double-click handler is still what
      this guards - it is live under the page, and reachable the moment the page is not there - so
      the page is taken out of the way here rather than the case being dropped.
    */
    const home = page.locator("[data-cadre-workspace-page='home']");
    await expect(home).toBeVisible();
    await home.evaluate((el) => { (el as HTMLElement).style.display = "none"; });

    const box = await group.boundingBox();
    playwrightExpect(box, "the empty group has no box").not.toBeNull();
    await group.dblclick({ position: { x: box!.width / 2, y: box!.height / 2 } });

    await settle(page);
    await expect(page.locator(".tabs-container .tab")).toHaveCount(0);
    await expect(page.locator(".monaco-editor")).toHaveCount(0);
  });
});
