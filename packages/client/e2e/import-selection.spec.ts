import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

/**
 * The import's ticks belong to the reader: switching **Auto register** on and back off returns the
 * ticks that were there, in the setup's import step and on the Import projects page alike. And the
 * page, where folders are chosen, ticks none to start with and keeps its import button on screen.
 *
 * Serial: the switch is persisted to the origin the scenarios share.
 */
test.describe.serial("import selection", () => {
  async function leaveOneTicked(scope: Locator): Promise<void> {
    const api = scope.getByRole("checkbox", { name: "C:/work/api", exact: true });
    const notes = scope.getByRole("checkbox", { name: "C:/scratch/notes", exact: true });
    if (await api.isChecked()) await api.click();
    if (!(await notes.isChecked())) await notes.click();
  }

  async function toggleTwice(scope: Locator): Promise<void> {
    const toggle = scope.getByRole("switch", { name: "Auto register", exact: true });
    await toggle.click();
    await toggle.click();
  }

  async function expectOneTicked(scope: Locator): Promise<void> {
    await expect(scope.getByRole("checkbox", { name: "C:/work/api", exact: true })).not.toBeChecked();
    await expect(scope.getByRole("checkbox", { name: "C:/scratch/notes", exact: true })).toBeChecked();
  }

  async function openSetupImport(page: Page): Promise<Locator> {
    await gotoScenario(page, "quick-setup-auto-register");
    const shell = page.locator(".quick-setup-shell");
    await page.getByRole("button", { name: "Import sessions", exact: true }).click();
    // Off first, so the checklist is drawn.
    const toggle = shell.getByRole("switch", { name: "Auto register", exact: true });
    if ((await toggle.getAttribute("aria-checked")) === "true") await toggle.click();
    return shell;
  }

  test("the setup keeps the ticks across Auto register on and off", async ({ page }) => {
    const shell = await openSetupImport(page);
    await leaveOneTicked(shell);
    await toggleTwice(shell);
    await expectOneTicked(shell);
  });

  test("the Import projects page ticks nothing, keeps its button on screen, and keeps the ticks", async ({ page }) => {
    await gotoScenario(page, "import-projects-page");
    const importPage = page.locator("[data-cadre-workspace-page='importProjects']");
    await expect(importPage.getByRole("checkbox", { name: "C:/work/api", exact: true })).not.toBeChecked();
    await expect(importPage.getByRole("checkbox", { name: "C:/scratch/notes", exact: true })).not.toBeChecked();
    const button = importPage.getByTestId("import-projects-actions").getByRole("button", { name: "Import selected folders (0)" });
    await expect(button).toBeVisible();
    await expect(button).toBeDisabled();

    // The bar sits on the page's bottom edge, not under the last folder.
    const bar = await importPage.getByTestId("import-projects-actions").boundingBox();
    const pageBox = await importPage.boundingBox();
    expect(bar && pageBox && Math.abs(bar.y + bar.height - (pageBox.y + pageBox.height))).toBeLessThan(4);

    // And it stays there when the list overflows: a short window, scrolled to the top and then down.
    const size = page.viewportSize()!;
    await page.setViewportSize({ width: size.width, height: 280 });
    const scroller = importPage.getByTestId("import-projects-page");
    for (const top of [0, 10_000]) {
      await scroller.evaluate((el, y) => { el.scrollTop = y; }, top);
      await expect(button).toBeInViewport({ ratio: 1 });
    }
    expect(await scroller.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    await page.setViewportSize(size);

    await leaveOneTicked(importPage);
    await toggleTwice(importPage);
    await expectOneTicked(importPage);
    await expect(importPage.getByRole("button", { name: "Import selected folders (1)" })).toBeEnabled();
    // And flipping the switch on the page registered nothing: it waits for the page to close.
    await page.waitForTimeout(300);
    expect(await page.evaluate(() =>
      (window.__cadreScenario?.sent ?? []).filter((command) => command.type === "project.add").length)).toBe(0);
  });
});
