import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

/**
 * #1382: the import lists what it would take, and the machine's verdicts decide what is offered and
 * what starts ticked. The home directory is not a tick that can only fail; it is listed under Not
 * offered with the reason.
 *
 * Serial: the Auto register switch is persisted to the origin the scenarios share.
 */
test.describe.serial("import, vetted by the machine", () => {
  test("the Import projects page leaves the home directory out and labels the rest", async ({ page }) => {
    await gotoScenario(page, "import-projects-vetted");
    const importPage = page.locator("[data-cadre-workspace-page='importProjects']");
    await expect(importPage.getByTestId("setup-import-refused")).toContainText("C:/Users/me");
    await expect(importPage.getByTestId("setup-import-refused")).toContainText("Your home directory can't be a project");
    await expect(importPage.getByRole("checkbox", { name: "C:/Users/me", exact: true })).toHaveCount(0);
    for (const label of ["System folder", "CADRE's install folder", "Temporary folder", "Scratch folder from a chat with no project", "No longer exists"]) {
      await expect(importPage.getByText(label, { exact: true })).toBeVisible();
    }
    await page.screenshot({ path: "screenshots/import-projects-vetted.png", animations: "disabled" });
    await importPage.getByTestId("import-projects-page").evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await page.screenshot({ path: "screenshots/import-projects-vetted-refused.png", animations: "disabled" });
  });

  test("the setup's import step ticks only the ordinary folder", async ({ page }) => {
    await gotoScenario(page, "quick-setup-import-vetted");
    const shell = page.locator(".quick-setup-shell");
    await page.getByRole("button", { name: "Import sessions", exact: true }).click();
    const toggle = shell.getByRole("switch", { name: "Auto register", exact: true });
    if ((await toggle.getAttribute("aria-checked")) === "true") await toggle.click();
    await expect(shell.getByRole("checkbox", { name: "C:/work/rust-town", exact: true })).toBeChecked();
    for (const path of ["C:/Windows/System32", "C:/Program Files/Gear Cadre", "C:/old/prototype"]) {
      await expect(shell.getByRole("checkbox", { name: path, exact: true })).not.toBeChecked();
    }
    await expect(shell.getByRole("checkbox", { name: "C:/Users/me", exact: true })).toHaveCount(0);
    await expect(shell.getByRole("button", { name: "Import selected folders (1)" })).toBeEnabled();
    await page.screenshot({ path: "screenshots/quick-setup-import-vetted.png", animations: "disabled" });

    // And with Auto register on, the list says which folders it will skip.
    await toggle.click();
    await expect(shell.getByTestId("setup-auto-register-list")).toContainText("Temporary folder · not registered automatically");
    await page.screenshot({ path: "screenshots/quick-setup-import-vetted-auto.png", animations: "disabled" });
  });
});
