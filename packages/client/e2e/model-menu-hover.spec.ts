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

  const hovered = page.getByRole("option", { name: /Haiku 4.5/ });
  await hovered.hover();
  await expect(hovered).toHaveAttribute("data-highlighted", "");
  expect(await hovered.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe("none");

  await page.keyboard.press("ArrowUp");
  const keyed = page.getByRole("option", { name: /Fable 5/ });
  await expect(keyed).toHaveAttribute("data-highlighted", "");
  expect(await keyed.evaluate((el) => getComputedStyle(el).outlineStyle)).not.toBe("none");
});
