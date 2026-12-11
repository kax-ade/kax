import { test, expect } from "./_fixtures.js";
import { gotoScenario, reloadWorkbenchForRestore } from "./_ready.js";
import { openAssetStudio } from "./_plugin-menu.js";

/**
 * A restored plugin tab whose anchor is not here yet says what it waits for, and goes live the
 * moment it can; one whose chat ended says so and offers the directory instead. Spec §6, D3:
 * nothing is dropped silently. Serial: every case reloads the workbench and the layout memento is
 * one shared piece of state.
 */
test.describe.serial("plugin tab restore", () => {
  test("a project tab waits for its machine, naming it, and loads when the machine is back", async ({ page }) => {
    await gotoScenario(page, "plugin-sidebar-standalone");
    await openAssetStudio(page);
    const frame = page.locator('[data-kax-plugin-pane] iframe[title="2D Asset Studio"]');
    await expect(frame).toBeVisible();

    // The machine goes away: the frame's authority goes with it, the tab stays and explains.
    await page.evaluate(() => window.__kaxWorkbench!.setMachineOnline(false));
    await expect(frame).toHaveCount(0);
    const waiting = page.locator('[data-kax-plugin-placeholder="waiting"][data-kax-plugin-reason="machine-offline"]');
    await expect(waiting).toBeVisible();
    await expect(waiting).toContainText("Studio Workstation");
    expect((await page.evaluate(() => window.__kaxWorkbench!.editorLayout())).some((g) => g.typeIds.includes("kax.pluginEditor"))).toBe(true);

    // Back online: the frame returns without a click.
    await page.evaluate(() => window.__kaxWorkbench!.setMachineOnline(true));
    await expect(frame).toBeVisible();
    await expect(page.locator("[data-kax-plugin-placeholder]")).toHaveCount(0);
  });

  test("a project tab comes back from a reload with its checkout label and its frame", async ({ page }) => {
    await gotoScenario(page, "plugin-sidebar-standalone");
    await openAssetStudio(page);
    await expect(page.locator('[data-kax-plugin-pane] iframe[title="2D Asset Studio"]')).toBeVisible();

    await reloadWorkbenchForRestore(page);
    await expect(page.locator('[data-kax-plugin-pane] iframe[title="2D Asset Studio"]')).toBeVisible();
    await expect(page.locator("[data-kax-plugin-context]:visible")).toHaveText("Studio Workstation · C:/work/kax");
    expect((await page.evaluate(() => window.__kaxWorkbench!.editorLayout())).filter((g) => g.typeIds.includes("kax.pluginEditor"))).toHaveLength(1);
  });

  /**
   * `buddy-plugin-pane-chat-anchored`, not `buddy-plugin-pane`: with an eligible project checkout
   * on the machine the Store deliberately prefers the **project** anchor, so a project-capable tool
   * survives a chat switch (`PluginStorePage`'s `openEditor`). A tab anchored that way is not the
   * chat's and correctly outlives it, so this case was asserting the opposite of the product's
   * decision. An empty project list is what leaves this plugin a chat anchor to open.
   *
   * The directory remains known through the ended chat, so the explicit Reopen action must work
   * even when nobody registered it as a project. The daemon still authorizes access to the folder.
   */
  test("a chat's tab says the chat ended rather than vanishing with it", async ({ page }) => {
    await gotoScenario(page, "buddy-plugin-pane-chat-anchored");
    await page.evaluate(() => window.__kaxWorkbench!.buddySettled());
    // Restore a legacy session-bound tab. The Store now opens project-capable
    // editors for the checkout, so using it here would never exercise session expiry.
    await page.evaluate(async () => {
      const modulePath = "/src/workbench/pluginPane.tsx";
      const api = await (await import(modulePath)).registerPluginEditor();
      await api.open({ pluginId: "kax.asset-studio", contributionId: "kax.asset-studio.editor",
        machineId: "machine-studio", workspacePath: "C:/work/kax",
        sessionId: "session-editor", contextId: "local" }, "machine-studio", "2D Asset Studio");
    });
    const frame = page.locator('[data-kax-plugin-pane] iframe[title="2D Asset Studio"]');
    await expect(frame).toBeVisible();
    const before = await page.evaluate(() => window.__kaxWorkbench!.editorLayout());
    const groupOf = (layout: { typeIds: string[] }[]) => layout.findIndex((group) => group.typeIds.includes("kax.pluginEditor"));
    expect(groupOf(before)).toBeGreaterThanOrEqual(0);

    await page.evaluate(() => window.__kaxWorkbench!.endSession("session-editor"));
    await expect(frame).toHaveCount(0);
    const gone = page.locator('[data-kax-plugin-placeholder="gone"][data-kax-plugin-reason="session-ended"]');
    await expect(gone).toBeVisible();
    await expect(gone).toContainText("C:/work/kax");

    // **The same tab, where it already was** -- not an equivalent one somewhere else. Asserting
    // only that a placeholder exists and that some group holds one plugin editor would also pass if
    // the pane were closed and a replacement inserted elsewhere, which is the silent drop this case
    // exists to catch (found by an outside review).
    const after = await page.evaluate(() => window.__kaxWorkbench!.editorLayout());
    expect(after.flatMap((group) => group.typeIds).filter((id) => id === "kax.pluginEditor")).toHaveLength(1);
    expect(groupOf(after)).toBe(groupOf(before));
    expect(after[groupOf(after)]!.typeIds).toEqual(before[groupOf(before)]!.typeIds);

    await gone.getByRole("button", { name: "Reopen for C:/work/kax", exact: true }).click();
    await expect(frame).toBeVisible();
    await expect(page.locator("[data-kax-plugin-placeholder]")).toHaveCount(0);
    await expect(page.locator("[data-kax-plugin-context]:visible")).toHaveText("Studio Workstation · C:/work/kax");
    await expect(frame.contentFrame().locator(".studio2d-footer")).toContainText(/Workspace ready|Source loaded/);
    await page.screenshot({ path: "screenshots/plugin-ended-chat-reopened.png" });
  });

  test("the store opens a project-capable plugin after the active chat has ended", async ({ page }) => {
    await gotoScenario(page, "buddy-plugin-pane-chat-anchored");
    await page.evaluate(() => window.__kaxWorkbench!.buddySettled());
    await page.evaluate(() => window.__kaxWorkbench!.endSession("session-editor"));
    await openAssetStudio(page);
    await expect(page.locator('[data-kax-plugin-pane] iframe[title="2D Asset Studio"]')).toBeVisible();
    await expect(page.locator("[data-kax-plugin-placeholder]")).toHaveCount(0);
    await expect(page.locator("[data-kax-plugin-context]:visible")).toHaveText("Studio Workstation · C:/work/kax");
    await expect(page.locator('[data-kax-plugin-pane] iframe').contentFrame().locator(".studio2d-footer")).toContainText(/Workspace ready|Source loaded/);
    await page.screenshot({ path: "screenshots/plugin-store-ended-chat.png" });
  });
});
