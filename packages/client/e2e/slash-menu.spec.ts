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

  /**
   * The argument stage, in a browser for the same reason the name stage is: Enter has to complete
   * the word and *not* send, which is the capture-phase ordering only a real event loop proves.
   */
  test("completes an argument, and Enter never sends", async ({ page }) => {
    await gotoScenario(page, "composer-slash-menu-argument");
    const field = page.locator(FIELD);
    await expect(page.getByRole("listbox")).toBeVisible();
    await expect(page.getByRole("option").first()).toHaveText(/pause/);
    const turnsBefore = await page.locator("[data-turn]").count();

    await field.press("Enter");
    await expect(page.getByRole("listbox")).toBeHidden();
    await expect(field).toHaveValue("/goal pause ");
    expect(await page.locator("[data-turn]").count()).toBe(turnsBefore);
  });

  // A model id is the machine's word, and can be longer than the menu is wide. It has to break
  // inside the menu rather than run past its edge.
  test("a long argument wraps inside the menu", async ({ page }) => {
    await gotoScenario(page, "composer-slash-menu-argument");
    const menu = page.getByRole("listbox");
    await expect(menu).toBeVisible();
    const value = page.getByRole("option").first().locator("span.font-mono");
    await value.evaluate((el) => { el.textContent = "vendormodelwithanextremelylongidentifier20260926previewbuildnohyphens"; });
    const menuBox = (await menu.boundingBox())!;
    const valueBox = (await value.boundingBox())!;
    expect(valueBox.x + valueBox.width).toBeLessThanOrEqual(menuBox.x + menuBox.width + 1);
    expect(await menu.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  });

  /**
   * The draft composer is a controlled React textarea rather than assistant-ui's, so the menu's
   * write-back has to reach React's `onChange` through the prototype setter — a claim about the
   * browser and the library together, which jsdom cannot make.
   */
  test("opens in a new-chat draft with the machine's commands, and completes into the draft", async ({ page }) => {
    await gotoScenario(page, "draft-slash-menu");
    const field = page.locator(FIELD);
    await expect(page.getByRole("listbox")).toBeVisible();
    const rows = page.getByRole("option");
    await expect(rows.first()).toHaveText(/\/goal/);
    // The daemon's vendor rows follow CADRE's, exactly as in a session.
    await expect(rows.filter({ hasText: "/compact" })).toHaveCount(1);
    // The surfaces are greyed: nothing exists to open yet.
    await expect(rows.filter({ hasText: "/diff" })).toHaveAttribute("aria-disabled", "true");

    await field.press("Enter");
    await expect(field).toHaveValue("/goal ");
    // And the argument stage follows, so the draft's menu is the session's menu end to end.
    await expect(page.getByRole("option").first()).toHaveText(/pause/);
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
