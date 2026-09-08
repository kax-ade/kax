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
    await page.getByRole("region", { name: "Plugins", exact: true }).getByRole("button", { name: "Open 2D Asset Studio", exact: true }).click();
    const frame = page.locator('[data-cadre-plugin-pane] iframe[title="2D Asset Studio"]');
    await expect(frame).toBeVisible();

    // The machine goes away: the frame's authority goes with it, the tab stays and explains.
    await page.evaluate(() => window.__cadreWorkbench!.setMachineOnline(false));
    await expect(frame).toHaveCount(0);
    const waiting = page.locator('[data-cadre-plugin-placeholder="waiting"][data-cadre-plugin-reason="machine-offline"]');
    await expect(waiting).toBeVisible();
    await expect(waiting).toContainText("Studio Workstation");
    expect((await page.evaluate(() => window.__cadreWorkbench!.editorLayout())).some((g) => g.typeIds.includes("cadre.pluginEditor"))).toBe(true);

    // Back online: the frame returns without a click.
    await page.evaluate(() => window.__cadreWorkbench!.setMachineOnline(true));
    await expect(frame).toBeVisible();
    await expect(page.locator("[data-cadre-plugin-placeholder]")).toHaveCount(0);
  });

  test("a project tab comes back from a reload with its checkout label and its frame", async ({ page }) => {
    await gotoScenario(page, "plugin-sidebar-standalone");
    await page.getByRole("region", { name: "Plugins", exact: true }).getByRole("button", { name: "Open 2D Asset Studio", exact: true }).click();
    await expect(page.locator('[data-cadre-plugin-pane] iframe[title="2D Asset Studio"]')).toBeVisible();

    await reloadWorkbenchForRestore(page);
    await expect(page.locator('[data-cadre-plugin-pane] iframe[title="2D Asset Studio"]')).toBeVisible();
    await expect(page.locator("[data-cadre-plugin-context]:visible")).toHaveText("Studio Workstation · C:/work/cadre");
    expect((await page.evaluate(() => window.__cadreWorkbench!.editorLayout())).filter((g) => g.typeIds.includes("cadre.pluginEditor"))).toHaveLength(1);
  });

  test("a chat's tab says the chat ended and reopens for the directory instead", async ({ page }) => {
    await gotoScenario(page, "buddy-plugin-pane");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await openAssetStudio(page);
    const frame = page.locator('[data-cadre-plugin-pane] iframe[title="2D Asset Studio"]');
    await expect(frame).toBeVisible();

    await page.evaluate(() => window.__cadreWorkbench!.endSession("session-editor"));
    await expect(frame).toHaveCount(0);
    const gone = page.locator('[data-cadre-plugin-placeholder="gone"][data-cadre-plugin-reason="session-ended"]');
    await expect(gone).toBeVisible();
    await gone.getByRole("button", { name: /^Reopen for / }).click();

    // A project-level tab took its place: one plugin tab, live, labelled with its checkout.
    await expect(frame).toBeVisible();
    await expect(page.locator("[data-cadre-plugin-placeholder]")).toHaveCount(0);
    await expect(page.locator("[data-cadre-plugin-context]:visible")).toContainText("C:/work/cadre");
    expect((await page.evaluate(() => window.__cadreWorkbench!.editorLayout())).flatMap((g) => g.typeIds).filter((id) => id === "cadre.pluginEditor")).toHaveLength(1);
  });
});
