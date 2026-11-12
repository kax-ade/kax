import { mkdirSync } from "node:fs";
import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test.use({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/192.0.2.130 Safari/537.36" });

for (const width of [390, 1280]) {
  test(`sandbox uninstall confirms, cancels and enables setup again at ${width}px`, async ({ page }) => {
    mkdirSync("screenshots", { recursive: true });
    await page.setViewportSize({ width, height: 800 });
    await gotoScenario(page, "quick-setup-sandbox");
    const uninstall = page.getByRole("button", { name: "Uninstall sandbox", exact: true });
    await uninstall.click();
    const warning = page.getByText(/This also affects Gear Zero/);
    await expect(warning).toBeVisible();
    await page.screenshot({ path: `screenshots/sandbox-uninstall-confirm-${width}.png`, animations: "disabled" });
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(warning).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Enable sandbox", exact: true })).toHaveCount(0);
    await uninstall.click();
    await uninstall.click();
    const enable = page.getByRole("button", { name: "Enable sandbox", exact: true });
    await expect(enable).toBeVisible();
    await enable.click();
    await expect(enable).toHaveCount(0);
    await expect(uninstall).toBeVisible();
    await page.screenshot({ path: `screenshots/sandbox-management-${width}.png`, animations: "disabled" });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}
