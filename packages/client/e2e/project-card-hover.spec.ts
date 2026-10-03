import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * The project card opens on hover like the session card, to the right of the heading, and stays
 * open while the pointer travels into it -- it has buttons, so a card that vanished on the way would
 * be a card nobody could use. Measured in a real browser because the gap the pointer crosses and
 * the side the card lands on are geometry, which jsdom does not have.
 *
 * Its own small file because CI shards `e2e/` by file. Nothing is stored, so it stays parallel.
 */

test("hovering a project heading opens its card to the right, and the card stays usable", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");
  const heading = page.getByRole("button", { name: "details for cadre" });
  const card = page.getByRole("dialog", { name: "cadre project details" });

  await heading.hover();
  await expect(card).toBeVisible();

  // Beside the whole heading row, like the session card beside its row -- not beside the name,
  // where it would sit over the rows below.
  const rowBox = (await heading.locator("xpath=ancestor::h3").boundingBox())!;
  const cardBox = (await card.boundingBox())!;
  expect(cardBox.x, "the card opens to the right of the heading row").toBeGreaterThanOrEqual(rowBox.x + rowBox.width);

  // Travel into the card through the gap, in steps, the way a hand does.
  const edit = card.getByRole("button", { name: "Edit project" });
  const target = (await edit.boundingBox())!;
  await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 12 });
  await page.waitForTimeout(400);
  await expect(card).toBeVisible();

  // And the action works from there.
  await edit.click();
  await expect(card).toHaveCount(0);
  // The edit-project panel, in the editor area beside the list.
  await expect(page.getByRole("region", { name: "Edit cadre" })).toBeVisible();
});

test("moving off the heading to somewhere else closes the card", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");
  const heading = page.getByRole("button", { name: "details for cadre" });
  const card = page.getByRole("dialog", { name: "cadre project details" });

  await heading.hover();
  await expect(card).toBeVisible();
  await page.mouse.move(5, 700);
  await expect(card).toHaveCount(0);
  // A hover close takes the keyboard nowhere: nothing was focused, and nothing is now. Focusing the
  // heading would also start its focus timer and bring the card straight back.
  await page.waitForTimeout(100);
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
  await page.waitForTimeout(900);
  await expect(card).toHaveCount(0);
});

test("a click still opens the card at once with focus inside, and Escape returns to the heading", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");
  const heading = page.getByRole("button", { name: "details for cadre" });
  const card = page.getByRole("dialog", { name: "cadre project details" });

  await heading.focus();
  await page.keyboard.press("Enter");
  await expect(card).toBeVisible();
  await expect(card.getByRole("button", { name: /pin project/i })).toBeFocused();

  await page.keyboard.press("Escape");
  await expect(card).toHaveCount(0);
  await expect(heading).toBeFocused();
  // Focus coming back to the heading is not a new visit: the card stays shut.
  await page.waitForTimeout(1000);
  await expect(card).toHaveCount(0);
});
