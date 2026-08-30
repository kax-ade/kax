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
 * **The right-hand cluster is `permission | +` again.** #525 took the `...` off the row, #529 put it
 * back, and design 2026-08-30 removed it for good -- the machine's *name* is the button that opens
 * its settings now, so the row needs no trailing escape hatch. Locating the `+` is what keeps this
 * honest: if it ever went back up to the CHATS heading, this file would fail rather than quietly
 * measure something else.
 *
 * The name being a control is itself worth pinning here, because it is a **layout** claim as much as
 * a semantic one: a `<button>` brings its own box, and the row's whole geometry depends on the name
 * still being the only elastic thing on it. A `min-w-0 truncate` that got lost in the conversion
 * would push the cluster off the right edge, which no unit test can see.
 *
 * Its own file, small on purpose: CI shards `e2e/` by file. Nothing here is stored, so it stays
 * `fullyParallel`.
 */
test("the machine header's blank falls between the fold and the right-hand cluster", async ({ page }) => {
  await gotoScenario(page, "machine-access-icons");

  const header = page.getByRole("heading", { level: 3, name: /STUDIO WORKSTATION/i });
  const name = header.getByRole("button", { name: /^settings for / });
  // By label, not by `[aria-expanded]`: the context menu's hidden anchor carries that attribute too.
  // Either sentence, because which one is a fact about the stored fold state rather than the layout.
  const fold = header.getByLabel(/^(collapse|expand) /);
  const permission = header.getByRole("img", { name: "You can run and type here" });
  const plus = header.getByLabel(/^new chat on/);

  const headerBox = await header.boundingBox();
  const nameBox = await name.boundingBox();
  const foldBox = await fold.boundingBox();
  const permissionBox = await permission.boundingBox();
  const plusBox = await plus.boundingBox();
  expect(headerBox).not.toBeNull();
  expect(nameBox).not.toBeNull();
  expect(foldBox).not.toBeNull();
  expect(permissionBox).not.toBeNull();
  expect(plusBox).not.toBeNull();
  if (headerBox === null || nameBox === null || foldBox === null) return;
  if (permissionBox === null || plusBox === null) return;

  // Left to right: name, fold, permission glyph, `+`. Geometry rather than DOM order, because
  // `order`/`ml-auto` can put those two into disagreement and it is the pixels a reader sees.
  expect(nameBox.x).toBeLessThan(foldBox.x);
  expect(foldBox.x).toBeLessThan(permissionBox.x);
  // The `+` stays outermost: it is the action, and the edge is where the pointer arrives.
  expect(permissionBox.x).toBeLessThan(plusBox.x);

  /*
    The name is a button, and it did not grow into one. `hover:underline` and a focus ring are the
    whole of its decoration precisely so that the row keeps its rhythm; a control that arrived with
    padding or a minimum width would push the cluster around and read as a second `+`.
  */
  expect(nameBox.height).toBeLessThanOrEqual(headerBox.height);
  expect(foldBox.x - (nameBox.x + nameBox.width)).toBeLessThan(16);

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
  // Between *adjacent* members. The cluster is two wide again (permission, `+`), so measuring end to
  // end would fold a control's width into what is supposed to be a gap.
  const clusterGap = plusBox.x - (permissionBox.x + permissionBox.width);
  expect(blank).toBeGreaterThan(24);
  expect(blank).toBeGreaterThan(clusterGap * 4);
  // ...and the right-hand cluster stays a cluster: each member sits against the last, not separated
  // from it by slack of its own.
  expect(clusterGap).toBeLessThan(16);
});
