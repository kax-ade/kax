import type { Page } from "@playwright/test";
import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

/**
 * **Auto register** on the quick setup's import step: on as it ships, every detected folder becomes a
 * project when the setup closes; off, the local workspace stays empty until something is imported.
 *
 * Serial: both cases persist the switch to the origin the scenarios share.
 */
test.describe.serial("auto register", () => {
  async function openImportStep(page: Page) {
    await gotoScenario(page, "quick-setup-auto-register");
    const shell = page.locator(".quick-setup-shell");
    await expect(shell).toBeVisible();
    await page.getByRole("button", { name: "Import sessions", exact: true }).click();
    await expect(shell.getByRole("heading", { name: "Import sessions", exact: true })).toBeVisible();
    return shell;
  }

  test("turned off, finishing setup leaves the local workspace empty", async ({ page }) => {
    const shell = await openImportStep(page);
    const toggle = shell.getByRole("switch", { name: "Auto register", exact: true });
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await page.screenshot({ path: "screenshots/setup-auto-register-on.png", animations: "disabled" });

    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await expect(shell.getByText(/Detected folders stay out of the workspace/)).toBeVisible();
    await page.screenshot({ path: "screenshots/setup-auto-register-off.png", animations: "disabled" });

    await shell.getByRole("button", { name: "Open workspace", exact: true }).click();
    await expect(shell).toHaveCount(0);
    // Long enough for a pass to have run if the switch were ignored.
    await page.waitForTimeout(500);
    await expect(page.getByText("No projects yet. Press + beside Projects above to add one.", { exact: true })).toBeVisible();
    // Nothing was registered, and the folders are still one page away: Import projects.
    await expect(page.getByTestId("home-import-projects")).toBeVisible();
    await page.screenshot({ path: "screenshots/setup-auto-register-off-workspace.png", animations: "disabled" });
  });

  test("left on, finishing setup registers every detected folder", async ({ page }) => {
    const shell = await openImportStep(page);
    await expect(shell.getByTestId("setup-auto-register-list")).toBeVisible();
    await shell.getByRole("button", { name: "Open workspace", exact: true }).click();
    await expect(shell).toHaveCount(0);
    await expect(page.getByText("Tidy the router", { exact: true })).toBeVisible();
    await expect(page.getByText("Outline the talk", { exact: true })).toBeVisible();
    await expect(page.getByText(/No projects yet/)).toHaveCount(0);
    await page.screenshot({ path: "screenshots/setup-auto-register-on-workspace.png", animations: "disabled" });
  });
});
