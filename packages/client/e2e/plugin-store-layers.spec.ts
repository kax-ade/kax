import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";
function card(page: Page, name: string): Locator {
  return page.getByRole("list", { name: "Plugin Store", exact: true }).getByRole("listitem").filter({ has: page.getByText(name, { exact: true }) });
}
test("editor installation keeps the app layer while hiding the Disable action", async ({ page }) => {
  await gotoScenario(page, "plugin-store-disabled");
  const studio = card(page, "2D Asset Studio");
  await studio.getByRole("button", { name: "Install 2D Asset Studio" }).click();
  await expect(studio.getByRole("button", { name: "Uninstall 2D Asset Studio" })).toBeVisible();
  await expect(studio.getByRole("button", { name: "Disable 2D Asset Studio" })).toHaveCount(0);
  await studio.getByRole("button", { name: "Uninstall 2D Asset Studio" }).click();
  await expect(studio.getByRole("button", { name: "Install 2D Asset Studio" })).toBeVisible();
});
test("app-level plugins can be disabled without uninstalling", async ({ page }) => {
  await gotoScenario(page, "plugin-store-disabled");
  const pet = card(page, "Desktop Pet");
  await pet.getByRole("button", { name: "Install Desktop Pet" }).click();
  await pet.getByRole("button", { name: "Disable Desktop Pet" }).click();
  await expect(pet.getByRole("button", { name: "Enable Desktop Pet" })).toBeVisible();
  await expect(pet.getByRole("button", { name: "Uninstall Desktop Pet" })).toBeVisible();
  await pet.getByRole("button", { name: "Enable Desktop Pet" }).click();
  await expect(pet.getByRole("button", { name: "Disable Desktop Pet" })).toBeVisible();
  await pet.getByRole("button", { name: "Uninstall Desktop Pet" }).click();
  await expect(pet.getByRole("button", { name: "Install Desktop Pet" })).toBeVisible();
});
