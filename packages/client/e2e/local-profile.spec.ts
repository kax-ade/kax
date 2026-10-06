import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const width of [390, 1024]) test(`local display name is editable without a server at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 800 });
  await gotoScenario(page, "settings-account-local");
  const name = page.getByRole("textbox", { name: "Display name" });
  const save = page.getByRole("button", { name: "Save name" });
  await expect(name).toHaveValue("Ada Lovelace");
  await name.fill("   ");
  await expect(save).toBeDisabled();
  await name.fill("  Grace Hopper  ");
  await save.click();
  await expect(name).toHaveValue("Grace Hopper");
  await expect(save).toBeDisabled();
  await expect(page.getByText("GH", { exact: true })).toBeVisible();
});
