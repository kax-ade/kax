import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const width of [390, 640, 1024]) {
  for (const scenario of [
    "settings-connection-node-runtime",
    "settings-node-bundled",
    "settings-this-machine-providers",
    "settings-connection-machine-name",
    "settings-appearance",
    "settings-keybindings",
    "settings-account-local",
  ]) {
    test(`${scenario} has no horizontal settings scroll at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await gotoScenario(page, scenario);
      // App settings, or -- for the This machine scenarios -- this machine's Machine settings
      // dialog (owner, 2026-10-20). Only one dialog is ever open, so the role alone finds it.
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      if (scenario.includes("node")) await expect(page.getByTestId("node-runtime-status")).toBeVisible();
      const overflow = await dialog.evaluate((root) =>
        [root, ...root.querySelectorAll<HTMLElement>("*")]
          .filter((element) => {
            const style = getComputedStyle(element);
            return ["auto", "scroll"].includes(style.overflowX) && element.scrollWidth > element.clientWidth + 1;
          })
          .map((element) => ({ tag: element.tagName, className: element.className, width: element.clientWidth, scroll: element.scrollWidth })),
      );
      expect(overflow).toEqual([]);
    });
  }
}

test("Node.js shows its path editor only after selecting Path", async ({ page }) => {
  await gotoScenario(page, "settings-connection-node-runtime");
  await expect(page.getByTestId("node-runtime-status")).toBeVisible();
  await expect(page.getByLabel("node path", { exact: true })).toHaveCount(0);
  await page.locator('[data-node-source="custom"]').getByRole("radio").check();
  await expect(page.getByLabel("node path", { exact: true })).toBeVisible();
  await expect(page.getByLabel("save node path", { exact: true })).toHaveCount(0);
});

test("the compact settings menu navigates between App settings pages", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await gotoScenario(page, "settings-appearance");
  const picker = page.getByRole("combobox", { name: "settings sections", exact: true });
  await picker.click();
  await page.getByRole("option", { name: "This machine › Daemon", exact: true }).click();
  await expect(picker).toHaveText("This machine › Daemon");
  await picker.click();
  await page.getByRole("option", { name: "Appearance", exact: true }).click();
  await expect(picker).toHaveText("Appearance");
});

test("a narrow machine settings pane uses the same compact navigation", async ({ page }) => {
  await gotoScenario(page, "machine-settings-providers");
  await page.locator(".settings-frame").evaluate((element) => { element.style.width = "390px"; });
  const picker = page.getByRole("combobox", { name: "machine settings sections", exact: true });
  await expect(picker).toBeVisible();
  await picker.click();
  await page.getByRole("option", { name: "General", exact: true }).click();
  await expect(picker).toHaveText("General");
  const width = await page.locator(".settings-content").evaluate((element) => ({ client: element.clientWidth, scroll: element.scrollWidth }));
  expect(width.scroll).toBeLessThanOrEqual(width.client + 1);
});
