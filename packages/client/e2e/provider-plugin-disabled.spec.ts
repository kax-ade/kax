import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const width of [390, 1280]) {
  test(`disabled provider settings fit at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await gotoScenario(page, "machine-settings-providers-plugin-disabled");
    await expect(page.getByText("Claude plugin is turned off.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Enable", exact: true })).toBeVisible();
    await expect(page.getByTestId("provider-settings")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: `screenshots/provider-plugin-disabled-settings-${width}.png` });
  });

  test(`disabled provider history stays readable at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await gotoScenario(page, "session-provider-plugin-disabled");
    await expect(page.getByText("Claude plugin is turned off.")).toBeVisible();
    await expect(page.getByLabel("Message", { exact: true })).toBeDisabled();
    await expect(page.getByTestId("composer-model")).toBeDisabled();
    await expect(page.locator("[data-round]")).not.toHaveCount(0);
    await page.screenshot({ path: `screenshots/provider-plugin-disabled-session-${width}.png` });
  });
}
