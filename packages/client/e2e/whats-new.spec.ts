import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * The bundled CHANGELOG.md in a real browser: the `?raw` chunk sits outside this package, so only a
 * real bundle shows the page can fetch it. Stateless; nothing is stored.
 */
test("after an update the dialog shows the newest notes and opens the full history", async ({ page }) => {
  await gotoScenario(page, "whats-new-since");
  await expect(page.getByRole("heading", { name: /^What's new in \d+\.\d+\.\d+$/ })).toBeVisible();
  await page.getByRole("button", { name: "View full changelog" }).click();
  await expect(page.getByRole("heading", { name: "Changelog" })).toBeVisible();
  await expect(page.getByRole("region", { name: "0.1.14" })).toBeVisible();
});

test("Settings > About opens the changelog", async ({ page }) => {
  await gotoScenario(page, "whats-new-full");
  await expect(page.getByRole("heading", { name: "Changelog"})).toBeVisible();
  await expect(page.getByRole("region", { name: "0.2.22" })).toBeVisible();
});
