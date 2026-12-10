import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

/**
 * Model menu rows communicate pointer hover and keyboard focus through surface highlight fill,
 * never an interactive outline.
 */
test("hovered and keyboard-highlighted model rows stay outline-free", async ({ page }) => {
  await gotoScenario(page, "session-model-picker-endpoint");
  await page.keyboard.press("Escape");
  await page.getByTestId("composer-model").click();
  if (await page.locator(".effort-panel").count()) await page.locator(".effort-panel").getByRole("button").last().click();

  const hovered = page.getByRole("option", { name: /^Haiku/ });
  await hovered.hover();
  await expect(hovered).toHaveAttribute("data-highlighted", "");
  expect(await hovered.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe("none");
  await expect.poll(() => hovered.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe("rgba(0, 0, 0, 0)");

  await page.keyboard.press("ArrowUp");
  const keyed = page.getByRole("option", { name: /^Sonnet/ });
  await expect(keyed).toHaveAttribute("data-highlighted", "");
  await expect(keyed).toBeFocused();
  expect(await keyed.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe("none");
  await expect.poll(() => keyed.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe("rgba(0, 0, 0, 0)");

  await page.keyboard.press("ArrowDown");
  await expect(hovered).toBeFocused();
  expect(await hovered.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe("none");
  await expect.poll(() => hovered.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe("rgba(0, 0, 0, 0)");
});
