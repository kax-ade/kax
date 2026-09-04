/**
 * The `/` menu in a real browser.
 *
 * Two claims live here rather than in the unit suite, because neither is honestly reachable in
 * jsdom through `@testing-library/user-event`:
 *
 * - **Enter chooses instead of sending.** The composer is `submitMode="enter"`, so this depends on
 *   a capture-phase listener beating assistant-ui's own — a real browser's event ordering is the
 *   thing under test, and the unit suite can only assert it against a stand-in listener.
 * - **You can keep typing afterwards.** The menu writes through `HTMLTextAreaElement`'s prototype
 *   value setter, precisely to bypass interception. `user-event` caches its own idea of the
 *   element's value and so edits the pre-completion string, which is a fact about the library; a
 *   browser has no such cache, and this is where the claim can be made at all.
 */

import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/** The composer, by the attribute the menu itself finds it by. */
const FIELD = "textarea[data-cadre-composer]";

test.describe("the / menu", () => {
  test("completes a command, and Enter never sends the message", async ({ page }) => {
    await gotoScenario(page, "composer-slash-menu");
    const field = page.locator(FIELD);

    // The scenario opens with `/re` already typed, so the menu is up and filtered.
    await expect(page.getByRole("listbox")).toBeVisible();
    const rows = page.getByRole("option");
    await expect(rows.first()).toHaveText(/\/review/);

    /*
      The turn count before and after, which is what "did not send" has to be measured against.
      Asserting only that the field still holds text would pass for a message that was sent *and*
      left the draft behind.
    */
    const turnsBefore = await page.locator("[data-turn]").count();

    await field.press("Enter");
    await expect(page.getByRole("listbox")).toBeHidden();
    await expect(field).toHaveValue("/review ");
    expect(await page.locator("[data-turn]").count()).toBe(turnsBefore);

    // And the caret is past the space, so what follows is an argument rather than a longer name.
    await field.pressSequentially("now");
    await expect(field).toHaveValue("/review now");
  });

  test("does not open inside a path", async ({ page }) => {
    await gotoScenario(page, "composer-slash-menu");
    const field = page.locator(FIELD);
    await field.fill("");
    await expect(page.getByRole("listbox")).toBeHidden();

    await field.pressSequentially("look at src/foo");
    await expect(page.getByRole("listbox")).toBeHidden();
  });

  test("arrows move the highlight, and Escape leaves the text alone", async ({ page }) => {
    await gotoScenario(page, "composer-slash-menu");
    const field = page.locator(FIELD);
    const rows = page.getByRole("option");
    await expect(rows.first()).toHaveAttribute("aria-selected", "true");

    await field.press("ArrowDown");
    await expect(rows.nth(1)).toHaveAttribute("aria-selected", "true");

    await field.press("Escape");
    await expect(page.getByRole("listbox")).toBeHidden();
    await expect(field).toHaveValue("/re");
  });
});
