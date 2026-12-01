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
  const heading = page.locator("div[role='group'][aria-label='cadre'] [data-project-fold]");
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
  await expect(page.getByRole("dialog", { name: "Edit cadre" })).toBeVisible();
});

test("moving off the heading to somewhere else closes the card", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");
  const heading = page.locator("div[role='group'][aria-label='cadre'] [data-project-fold]");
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

test("project actions and New chat show the project card without a tooltip", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");
  const project = page.getByRole("group", { name: "cadre", exact: true });
  const actions = project.getByRole("button", { name: "actions for cadre" });
  const chat = project.getByRole("button", { name: "New chat in cadre" });
  const card = page.getByRole("dialog", { name: "cadre project details" });
  await actions.hover();
  await expect(card).toBeVisible();
  await chat.hover();
  await expect(card).toBeVisible();
  await expect(chat.locator("svg.lucide-square-pen")).toHaveCount(1);
  await expect(project.locator('[data-tooltip-label="New chat in cadre"]')).toHaveCount(0);
  await actions.click();
  await expect(page.getByRole("menu")).toBeVisible();
  await expect(card).toHaveCount(0);
});

/*
  The heading's click folds the project rather than opening the card. In a real browser, because the
  keyboard half is the one jsdom cannot vouch for: Enter on a focused `<button>` is a click only
  because the browser says so.
*/
test("a click or Enter on the name folds the project and opens no card", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");
  const heading = page.locator("div[role='group'][aria-label='cadre'] [data-project-fold]");
  const card = page.getByRole("dialog", { name: "cadre project details" });
  const rows = page.getByRole("group", { name: "cadre", exact: true }).getByRole("listitem");
  const before = await rows.count();
  expect(before, "the scenario has chats under cadre to fold").toBeGreaterThan(0);

  await heading.click();
  await expect(heading).toHaveAttribute("aria-expanded", "false");
  await expect(rows).toHaveCount(0);
  await expect(card).toHaveCount(0);

  // Back open from the keyboard: the same control, the same toggle.
  await heading.focus();
  await page.keyboard.press("Enter");
  await expect(rows).toHaveCount(before);
  await expect(heading).toHaveAttribute("aria-expanded", "true");
});
