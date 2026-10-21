/**
 * Consecutive images in one answer sit side by side and open into one lightbox (#1381).
 *
 * In a real browser because the claim is about layout - three tiles on one line, not three lines -
 * and about keyboard focus in the lightbox, neither of which jsdom can measure.
 */

import { expect, test } from "@playwright/test";

import { gotoScenario } from "./_ready";

test("three images in an answer share one row and one keyboard-driven lightbox", async ({ page }) => {
  await gotoScenario(page, "chat-image-row");
  const row = page.getByRole("group", { name: "Images in this answer" });
  const tiles = row.locator("[data-chat-image=ready]");
  await expect(tiles).toHaveCount(3);

  // Side by side: every tile's top edge on the first tile's line.
  const boxes = await tiles.evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().top));
  expect(new Set(boxes.map(Math.round)).size).toBe(1);

  await row.getByRole("button", { name: "Open Side larger" }).click();
  const dialog = page.getByRole("dialog", { name: "Side" });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator("[data-lightbox-position]")).toHaveText("2 of 3");
  await expect(dialog.getByRole("button", { name: "Close" })).toBeFocused();

  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("dialog", { name: "Back" })).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("dialog", { name: "Front" })).toBeVisible();
  await page.keyboard.press("ArrowLeft");
  await expect(page.locator("[data-lightbox-position]")).toHaveText("3 of 3");

  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // Focus goes back to the tile that opened it.
  await expect(row.getByRole("button", { name: "Open Side larger" })).toBeFocused();
});
