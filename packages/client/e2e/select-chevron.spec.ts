import { expect, test } from "./_fixtures.js";
import type { Locator } from "@playwright/test";
import { gotoScenario } from "./_ready";

/**
 * **A picker that had to flip turns its chevron over**, measured in a real browser.
 *
 * `ui/select.test.tsx` covers the half that is pure React: `dropUp` on the root declares the
 * direction and the arrow follows it with no layout involved. This file covers the half that only
 * an engine can answer -- Radix's *collision* decision. A control with room below it opens
 * downwards and one without opens upwards, and which of those happens depends on measured boxes;
 * jsdom reports every rect as zero, so there is nothing to observe there.
 *
 * The machine-settings default-model picker is the case because it is genuinely both: it declares
 * nothing, and near the bottom of a scrolled panel Radix puts its menu *above* it. The trigger
 * reads `data-side` back off the menu and re-draws, which is the behaviour under test.
 *
 * Falsifiable in one edit: make `SelectTrigger` render a fixed `ChevronDown` and the `up`
 * assertion fails while everything else in the app still works -- which is exactly how the defect
 * shipped in the first place.
 *
 * Its own file, small on purpose: CI shards `e2e/` by file. Nothing here is stored, so it stays
 * `fullyParallel`.
 */

/**
 * lucide names its glyphs in a class, which is the cheapest honest way to ask which arrow it is.
 *
 * The trigger is addressed by its `aria-label` **attribute** rather than through `getByRole`, and
 * that is not a style choice: an open Radix menu `aria-hidden`s everything outside itself, the
 * trigger included, so a role query finds nothing for the one call that matters -- the one made
 * while the menu is open. It times out rather than failing, which is how this cost ten minutes.
 */
async function chevron(trigger: Locator): Promise<"up" | "down" | "neither"> {
  const classes = (await trigger.locator("svg").last().getAttribute("class")) ?? "";
  if (classes.includes("lucide-chevron-up")) return "up";
  if (classes.includes("lucide-chevron-down")) return "down";
  return "neither";
}

test("a menu that opens upwards leaves the trigger pointing up", async ({ page }) => {
  await gotoScenario(page, "machine-settings-providers-models");

  const picker = page.locator('[aria-label="the model Claude starts with on this machine"]');
  await picker.scrollIntoViewIfNeeded();
  // Nothing declared, nothing observed yet: the resting arrow is the default guess.
  expect(await chevron(picker)).toBe("down");

  await picker.click();
  const menu = page.locator("[data-radix-select-viewport]");
  await expect(menu).toBeVisible();

  // The premise of the case. If Radix ever stops flipping here the assertion below would pass for
  // the wrong reason, so the side is checked rather than assumed.
  const side = await page.locator("[data-radix-popper-content-wrapper] [data-side]").getAttribute("data-side");
  expect(side, "this picker is expected to collide and open upwards").toBe("top");
  expect(await chevron(picker)).toBe("up");

  // And it stays: the arrow now says where the menu will reappear, rather than resetting to a
  // guess the control has already been shown to be wrong about.
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  expect(await chevron(picker)).toBe("up");
});

/**
 * The declared half, in the place it exists for: the composer's toolbar sits on the bottom edge of
 * its card, so all four of the new-chat card's pickers open upwards. Checked in the browser too
 * because `dropUp` is only half a promise -- it also asks Radix for `side="top"`, and this is where
 * that request is either honoured or overruled.
 */
test("the composer's pills point up before anyone opens them, and the menu agrees", async ({ page }) => {
  // `-model-unpicked` rather than `-empty`: on an empty draft no provider is chosen, so the model
  // pill is deliberately dead (`DraftControls` explains why) and there is no menu to open.
  await gotoScenario(page, "spawn-draft-model-unpicked");

  const model = page.locator('[aria-label="model"]');
  expect(await chevron(model)).toBe("up");

  await model.click();
  await expect(page.locator("[data-radix-select-viewport]")).toBeVisible();
  const side = await page.locator("[data-radix-popper-content-wrapper] [data-side]").getAttribute("data-side");
  expect(side, "dropUp asked for side=top and there is room for it here").toBe("top");
  expect(await chevron(model)).toBe("up");
});
