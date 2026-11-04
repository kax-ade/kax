import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";
function card(page: Page, name: string): Locator {
  return page.getByRole("list", { name: "Plugin Store", exact: true }).getByRole("listitem").filter({ has: page.getByText(name, { exact: true }) });
}
test("a bundled editor can be enabled and disabled without an Uninstall action", async ({ page }) => {
  await gotoScenario(page, "plugin-store-disabled");
  const studio = card(page, "2D Asset Studio");
  await studio.getByRole("button", { name: "Enable 2D Asset Studio" }).click();
  await expect(studio.getByRole("button", { name: "Uninstall 2D Asset Studio" })).toHaveCount(0);
  await studio.getByRole("button", { name: "Disable 2D Asset Studio" }).click();
  await expect(studio.getByRole("button", { name: "Enable 2D Asset Studio" })).toBeVisible();
  await page.getByRole("button", { name: /Installed.*1/ }).click();
  await expect(studio).toBeVisible();
});
test("app-level plugins can be disabled without uninstalling", async ({ page }) => {
  await gotoScenario(page, "plugin-store-disabled");
  const pet = card(page, "Desktop Pet");
  await pet.getByRole("button", { name: "Enable Desktop Pet" }).click();
  await pet.getByRole("button", { name: "Disable Desktop Pet" }).click();
  await expect(pet.getByRole("button", { name: "Enable Desktop Pet" })).toBeVisible();
  await expect(pet.getByRole("button", { name: "Uninstall Desktop Pet" })).toHaveCount(0);
  await pet.getByRole("button", { name: "Enable Desktop Pet" }).click();
  await expect(pet.getByRole("button", { name: "Disable Desktop Pet" })).toBeVisible();
  await pet.getByRole("button", { name: "Disable Desktop Pet" }).click();
  await expect(pet.getByRole("button", { name: "Enable Desktop Pet" })).toBeVisible();
});

test("an unbundled editor keeps Uninstall alongside Disable and Enable", async ({ page }) => {
  await gotoScenario(page, "plugin-store-update");
  const sprite = card(page, "Sprite Tools");
  await expect(sprite.getByRole("button", { name: "Uninstall Sprite Tools" })).toBeVisible();
  await sprite.getByRole("button", { name: "Disable Sprite Tools" }).click();
  await expect(sprite.getByRole("button", { name: "Enable Sprite Tools" })).toBeVisible();
  await expect(sprite.getByRole("button", { name: "Uninstall Sprite Tools" })).toBeVisible();
  await page.screenshot({ path: "screenshots/plugin-store-unbundled-actions.png" });
  await sprite.getByRole("button", { name: "Uninstall Sprite Tools" }).click();
  await expect(sprite.getByRole("button", { name: "Install Sprite Tools" })).toBeVisible();
});
