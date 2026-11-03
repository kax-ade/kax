import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

/**
 * A menu row under the pointer is highlighted by its fill alone; the focus ring is for the keyboard.
 *
 * Base UI focuses whichever row the pointer is over, and Chromium counts that programmatic focus as
 * `:focus-visible` even after a mouse click — so without the hover rule every hovered row wore the
 * keyboard's ring on top of the highlight.
 */
test("a hovered model row has no focus ring, and a keyboard-highlighted one does", async ({ page }) => {
  await gotoScenario(page, "session-model-picker-endpoint");
  await page.keyboard.press("Escape");
  await page.getByTestId("composer-model").click();
  if (await page.locator(".effort-panel").count()) await page.locator(".effort-panel").getByRole("button").last().click();

  const hovered = page.getByRole("option", { name: /^Haiku/ });
  await hovered.hover();
  await expect(hovered).toHaveAttribute("data-highlighted", "");
  expect(await hovered.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe("none");

  await page.keyboard.press("ArrowUp");
  const keyed = page.getByRole("option", { name: /^Sonnet/ });
  await expect(keyed).toHaveAttribute("data-highlighted", "");
  await expect(keyed).toBeFocused();
  expect(await keyed.evaluate((el) => getComputedStyle(el).outlineStyle)).not.toBe("none");
  expect(await keyed.evaluate((el) => parseFloat(getComputedStyle(el).outlineWidth))).toBeGreaterThan(0);

  // Back onto the row the pointer still rests on: the keyboard put it there, so it wears the ring.
  await page.keyboard.press("ArrowDown");
  await expect(hovered).toBeFocused();
  expect(await hovered.evaluate((el) => getComputedStyle(el).outlineStyle)).not.toBe("none");
});
