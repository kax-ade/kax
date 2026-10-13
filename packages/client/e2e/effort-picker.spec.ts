import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

/**
 * The reasoning-effort pill: it offers the vendor's levels, a pick shows on the pill, and the level
 * is saved as what that vendor's next new chat starts at.
 */
test("picking a reasoning effort shows on the pill and is saved for the vendor", async ({ page }) => {
  await gotoScenario(page, "session-model-picker-endpoint");
  await page.keyboard.press("Escape");

  const pill = page.getByTestId("composer-effort");
  await expect(pill).toHaveText("Effort");
  await pill.click();
  await expect(page.getByRole("option", { name: /^Default/ })).toBeVisible();
  await expect(page.getByRole("option", { name: "Extra high" })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("effort-menu.png") });

  await page.getByRole("option", { name: "Max" }).click();
  await expect(pill).toHaveText("Max");
  const saved = await page.evaluate(() => localStorage.getItem("cadre.settings"));
  expect(JSON.parse(saved ?? "{}").effortByVendor).toEqual({ claude: "max" });
});
