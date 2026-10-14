import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

/**
 * The reasoning-effort pill, immediately right of the model in a chat's composer: it offers the
 * vendor's levels, a pick shows on the pill, and the level is saved as what that vendor's next new
 * chat starts at.
 */
test("picking a reasoning effort shows on the pill and is saved for the vendor", async ({ page }) => {
  await gotoScenario(page, "session-model-picker-endpoint");
  await page.keyboard.press("Escape");

  const pill = page.getByTestId("composer-effort");
  // Nothing picked yet: the pill says Default, as the menu's first row does.
  await expect(pill).toHaveText("Default");
  // Immediately right of the model picker: the next control after it, on screen and from the keyboard.
  const model = page.getByTestId("composer-model");
  const [modelBox, pillBox] = [await model.boundingBox(), await pill.boundingBox()];
  expect(pillBox!.x).toBeGreaterThan(modelBox!.x + modelBox!.width - 1);
  expect(pillBox!.x - (modelBox!.x + modelBox!.width)).toBeLessThan(24);
  // On the same line, not wrapped below it.
  expect(Math.abs(pillBox!.y + pillBox!.height / 2 - (modelBox!.y + modelBox!.height / 2))).toBeLessThan(4);
  await model.focus();
  await page.keyboard.press("Tab");
  await expect(pill).toBeFocused();
  await pill.click();
  await expect(page.getByRole("option", { name: /^Default/ })).toBeVisible();
  await expect(page.getByRole("option", { name: "Extra high" })).toBeVisible();
  // Every level says what it does, not only how much — and says it to a screen reader too.
  for (const option of await page.getByRole("option").all()) {
    await expect(option).toHaveAccessibleDescription(/\S{3,}/);
  }
  await expect(page.getByRole("option", { name: "Extra high" })).toHaveAccessibleDescription(/Thinks longer still/);
  await page.screenshot({ path: test.info().outputPath("effort-menu.png") });

  await page.getByRole("option", { name: "Max" }).click();
  await expect(pill).toHaveText("Max");
  const saved = await page.evaluate(() => localStorage.getItem("cadre.settings"));
  expect(JSON.parse(saved ?? "{}").effortByVendor).toEqual({ claude: "max" });
});

/** The pill lives in a chat's composer only; the new-chat card has none. */
test("the new-chat card has no reasoning-effort pill", async ({ page }) => {
  await gotoScenario(page, "spawn-draft-1m-on");
  await expect(page.getByRole("combobox", { name: "model", exact: true })).toBeVisible();
  await expect(page.getByTestId("draft-effort")).toHaveCount(0);
  await expect(page.getByTestId("composer-effort")).toHaveCount(0);
});
