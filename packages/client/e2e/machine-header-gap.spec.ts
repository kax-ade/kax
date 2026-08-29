import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * **The machine header's slack sits between the fold and the right-hand cluster**, not before the
 * name.
 *
 * The fold chevron sits to the right of the machine name, and the requirement is not only that it
 * *follows* the name -- it is that the row's free width collects after it, so the two ends land at
 * opposite sides with the state glyphs held together against the row's one action. `MachineSection`
 * spends a `flex-1` spacer on that, and a component test cannot see it: jsdom has no layout, so DOM
 * order is the most it can assert, and DOM order is exactly what stays green if the spacer is
 * deleted or a `flex-1` wanders back onto the name. This is the measurement, so it takes a browser.
 *
 * **The outermost control is the `+`, not a menu button.** #525 gave the `...` its slot back --
 * ordering, horizon and settings became the row's *context* menu, whose trigger is a 0x0
 * `aria-hidden` anchor with no box to measure. So the cluster this pins is
 * `permission | +`, and locating the `+` is also what keeps this honest: if the `+` ever went back
 * up to the CHATS heading, this file would fail rather than quietly measure something else.
 *
 * Its own file, small on purpose: CI shards `e2e/` by file. Nothing here is stored, so it stays
 * `fullyParallel`.
 */
test("the machine header's blank falls between the fold and the right-hand cluster", async ({ page }) => {
  await gotoScenario(page, "machine-access-icons");

  const header = page.getByRole("heading", { level: 3, name: /STUDIO WORKSTATION/i });
  // By label, not by `[aria-expanded]`: the context menu's hidden anchor carries that attribute too.
  // Either sentence, because which one is a fact about the stored fold state rather than the layout.
  const fold = header.getByLabel(/^(collapse|expand) /);
  const permission = header.getByRole("img", { name: "You can run and type here" });
  /*
    The `⋯` is `opacity-0` until the row is hovered, which does **not** remove its box -- that is the
    point of using opacity rather than conditional rendering, and measuring it unhovered is what pins
    it. If it were ever switched to `hidden` or to a `&&`, the slot would collapse and this locator
    would return null rather than quietly measuring a row that reflows on hover.
  */
  const menuButton = header.getByRole("button", { name: /^more actions for/ });
  const plus = header.getByLabel(/^new chat on/);

  const headerBox = await header.boundingBox();
  const foldBox = await fold.boundingBox();
  const permissionBox = await permission.boundingBox();
  const menuBox = await menuButton.boundingBox();
  const plusBox = await plus.boundingBox();
  expect(headerBox).not.toBeNull();
  expect(foldBox).not.toBeNull();
  expect(permissionBox).not.toBeNull();
  expect(menuBox).not.toBeNull();
  expect(plusBox).not.toBeNull();
  if (headerBox === null || foldBox === null || permissionBox === null) return;
  if (menuBox === null || plusBox === null) return;

  // Left to right: fold, permission glyph, `⋯`, `+`. Geometry rather than DOM order, because
  // `order`/`ml-auto` can put those two into disagreement and it is the pixels a reader sees.
  expect(foldBox.x).toBeLessThan(permissionBox.x);
  expect(permissionBox.x).toBeLessThan(menuBox.x);
  // The `+` stays outermost: it is the action, and the edge is where the pointer arrives.
  expect(menuBox.x).toBeLessThan(plusBox.x);

  /*
    The blank itself, stated as a **ratio against the cluster's own gap** rather than as a pixel
    count. Without the spacer the whole strip bunches against the name and *every* gap on the row
    becomes the flex `gap-1.5`, so the two states differ by which gaps are equal -- which is the
    thing to assert, and it does not move when the fixture's machine name gets longer or the font
    metrics shift.

    The absolute floor is kept beside it so that a row with no slack at all -- a name long enough to
    eat the width -- cannot satisfy the ratio by making both gaps tiny.
  */
  const blank = permissionBox.x - (foldBox.x + foldBox.width);
  // Between *adjacent* members. The cluster is three wide now (permission, `⋯`, `+`), so measuring
  // end to end would fold two controls' widths into what is supposed to be a gap.
  const clusterGap = menuBox.x - (permissionBox.x + permissionBox.width);
  expect(blank).toBeGreaterThan(24);
  expect(blank).toBeGreaterThan(clusterGap * 4);
  // ...and the right-hand cluster stays a cluster: each member sits against the last, not separated
  // from it by slack of its own.
  expect(clusterGap).toBeLessThan(16);
  expect(plusBox.x - (menuBox.x + menuBox.width)).toBeLessThan(16);
});
