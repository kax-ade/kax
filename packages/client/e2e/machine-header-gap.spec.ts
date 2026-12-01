import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * **The group heading's slack sits between the name and the right-hand cluster**, not before the
 * name.
 *
 * # Why this file still exists after the machine row was deleted
 *
 * It was written for `MachineSection`'s header, which is gone: the machine is the top switcher now
 * (design 2026-09-12) and a `<h3>` in the chat list is a **project**. The file name is the one the
 * claim was born under and is kept so the history stays followable; the subject moved one heading
 * down.
 *
 * The claim transferred because the mechanism did, literally. `SessionGroup` spends a `flex-1`
 * spacer on exactly the job `MachineSection` spent one on -- collecting the row's free width *after*
 * the name so the two ends land at opposite sides and the trailing controls stay a cluster -- and a
 * component test cannot see it: jsdom has no layout, so DOM order is the most it can assert, and DOM
 * order is exactly what stays green if the spacer is deleted or a `flex-1` wanders onto the name.
 * This is the measurement, so it takes a browser.
 *
 * What did **not** transfer, and is deliberately not re-asserted here:
 *
 * - the **fold** and the **session count**. Neither exists on a project heading: a project group does
 *   not collapse, and the count moved into the hover card where it can be a sentence.
 * - the **permission glyph** leading the row. It went to the switcher's trigger with the machine it
 *   describes; `e2e/machine-access-icons.spec.ts` measures that it still leads the name there.
 *
 * So the row is `name  ...slack...  ⋯  +`, and this file is the only check that the *pixels* agree
 * with that.
 *
 * The name being a control is itself worth pinning here, because it is a **layout** claim as much as
 * a semantic one: a `<button>` brings its own box, and the row's whole geometry depends on the name
 * still being the only elastic thing on it. A `min-w-0 truncate` that got lost in the conversion
 * would push the cluster off the right edge, which no unit test can see.
 *
 * Its own file, small on purpose: CI shards `e2e/` by file. Nothing here is stored, so it stays
 * `fullyParallel`.
 */
test("the project heading's blank falls between the name and the right-hand cluster", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");

  // Located through the group's own name rather than the heading's computed one: the name is the
  // elastic thing being measured, and a locator keyed on it would move with the layout under test.
  const header = page.locator("div[role='group'][aria-label='cadre'] h3").first();
  await expect(header).toBeVisible();
  // Both trailing controls are revealed on hover -- a heading carrying two permanent glyphs per group
  // is a column of chrome down a sidebar whose whole job is to be scanned. They are laid out either
  // way, but hovering measures what a reader is actually looking at.
  await header.hover();

  const name = header.locator("button[data-project-fold]");
  const plus = header.getByRole("button", { name: "New chat in cadre" });
  const menu = header.getByRole("button", { name: "actions for cadre" });
  await expect(header.locator("[data-tooltip-label='Project actions']")).toHaveCount(0);

  const headerBox = await header.boundingBox();
  const nameBox = await name.boundingBox();
  const plusBox = await plus.boundingBox();
  const menuBox = await menu.boundingBox();
  expect(headerBox).not.toBeNull();
  expect(nameBox).not.toBeNull();
  expect(plusBox).not.toBeNull();
  expect(menuBox).not.toBeNull();
  if (headerBox === null || nameBox === null || plusBox === null || menuBox === null) return;

  // Left to right: name, `⋯`, `+`. Geometry rather than DOM order, because `order`/`ml-auto` can put
  // those two into disagreement and it is the pixels a reader sees.
  expect(nameBox.x).toBeLessThan(menuBox.x);
  expect(menuBox.x).toBeLessThan(plusBox.x);

  /*
    The name is a button, and it did not grow into one. A rounded focus ring and a hover colour are
    the whole of its decoration precisely so that the row keeps its rhythm; a control that arrived
    with padding or a minimum width would push the cluster around and read as a third glyph.
  */
  expect(nameBox.height).toBeLessThanOrEqual(headerBox.height);

  /*
    The blank itself, stated as a **ratio against the cluster's own gap** rather than as a pixel
    count. Without the spacer the whole strip bunches against the name and *every* gap on the row
    becomes the flex `gap-1`, so the two states differ by which gaps are equal -- which is the thing
    to assert, and it does not move when the fixture's project name gets longer or the font metrics
    shift.

    The absolute floor is kept beside it so that a row with no slack at all -- a name long enough to
    eat the width -- cannot satisfy the ratio by making both gaps tiny.
  */
  const blank = menuBox.x - (nameBox.x + nameBox.width);
  // Between *adjacent* members. The cluster is two wide (`⋯`, `+`), so measuring end to end would
  // fold a control's width into what is supposed to be a gap.
  const clusterGap = plusBox.x - (menuBox.x + menuBox.width);
  expect(blank).toBeGreaterThan(24);
  expect(blank).toBeGreaterThan(clusterGap * 4);
  // ...and the right-hand cluster stays a cluster: its second member sits against the first, not
  // separated from it by slack of its own.
  expect(clusterGap).toBeLessThan(16);

  /*
    And the cluster is at the *edge*, which the ratio alone does not say: a spacer that collected its
    slack in the middle of the row would satisfy every comparison above while leaving a second blank
    behind the `+`. The heading's `px-2` is the only thing that should be out there.
  */
  const trailing = headerBox.x + headerBox.width - (plusBox.x + plusBox.width);
  expect(trailing).toBeLessThan(16);
  expect(trailing).toBeLessThan(blank);
});

test("clicking a project title does not draw the keyboard focus outline", async ({ page }) => {
  await gotoScenario(page, "start-page-local-upgraded");
  const title = page.locator(".part.sidebar [data-project-fold]").first();
  await title.click();
  await expect(title).toBeFocused();
  await expect(title).toHaveCSS("outline-style", "none");
  await expect(title).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(title).toBeFocused();
  await expect(title).not.toHaveCSS("outline-style", "none");
});
