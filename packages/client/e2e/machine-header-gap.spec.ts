import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * **The machine header's slack sits between the fold and the right-hand cluster**, not before the
 * name.
 *
 * The fold chevron sits to the right of the machine name, and the requirement is not only that it
 * *follows* the name -- it is that the row's free width collects after it, so the two ends land at
 * opposite sides with the count held together against the row's one action. `MachineSection`
 * spends a `flex-1` spacer on that, and a component test cannot see it: jsdom has no layout, so DOM
 * order is the most it can assert, and DOM order is exactly what stays green if the spacer is
 * deleted or a `flex-1` wanders back onto the name. This is the measurement, so it takes a browser.
 *
 * **Access leads the row and the right-hand cluster is `count | +`** (design 2026-09-02). The
 * permission glyph used to sit in that cluster, between the slack and the `+`; it moved to the
 * front, into the column the liveness dot vacated when reachability became the ONLINE/OFFLINE
 * heading a row is drawn under. So the row is `permission | name | fold | ...slack... | count | +`,
 * and this file is the only check that the *pixels* agree with that.
 *
 * The glyph's box is measured even though the glyph is often absent -- `MachineAccessMark` draws
 * nothing until `GET /machines/access` lands -- because the scenario answers it. What the *empty*
 * case owes is the reserved 12px box, and that is `MachineSection.test.tsx`'s "reserves the access
 * column" case, which can assert it without layout.
 *
 * Locating the `+` is what keeps the right half honest: if it ever went back up to the CHATS
 * heading, this file would fail rather than quietly measure something else. #525 took the `...` off
 * the row, #529 put it back, and design 2026-08-30 removed it for good -- the machine's *name* is
 * the button that opens its settings now, so the row needs no trailing escape hatch.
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
  const permission = header.getByRole("img", { name: "You can run and type here" });
  const name = header.getByRole("button", { name: /^settings for / });
  // By label, not by `[aria-expanded]`: the context menu's hidden anchor carries that attribute too.
  // Either sentence, because which one is a fact about the stored fold state rather than the layout.
  const fold = header.getByLabel(/^(collapse|expand) /);
  // The count is the innermost member of the right-hand cluster. By `title`, which is the only thing
  // on it that does not change with the number.
  const count = header.getByTitle(/ sessions$/);
  const plus = header.getByLabel(/^new chat on/);

  const headerBox = await header.boundingBox();
  const permissionBox = await permission.boundingBox();
  const nameBox = await name.boundingBox();
  const foldBox = await fold.boundingBox();
  const countBox = await count.boundingBox();
  const plusBox = await plus.boundingBox();
  expect(headerBox).not.toBeNull();
  expect(permissionBox).not.toBeNull();
  expect(nameBox).not.toBeNull();
  expect(foldBox).not.toBeNull();
  expect(countBox).not.toBeNull();
  expect(plusBox).not.toBeNull();
  if (headerBox === null || nameBox === null || foldBox === null) return;
  if (permissionBox === null || countBox === null || plusBox === null) return;

  // Left to right: permission glyph, name, fold, count, `+`. Geometry rather than DOM order, because
  // `order`/`ml-auto` can put those two into disagreement and it is the pixels a reader sees.
  expect(permissionBox.x).toBeLessThan(nameBox.x);
  expect(nameBox.x).toBeLessThan(foldBox.x);
  expect(foldBox.x).toBeLessThan(countBox.x);
  // The `+` stays outermost: it is the action, and the edge is where the pointer arrives.
  expect(countBox.x).toBeLessThan(plusBox.x);

  /*
    The glyph sits *against* the name rather than in a column of its own with slack behind it. Same
    reason the cluster on the right has to stay a cluster: a mark that qualifies the name has to read
    as belonging to it, and 16px is well inside the row's `gap-1.5` plus the 12px reserved box.
  */
  expect(nameBox.x - (permissionBox.x + permissionBox.width)).toBeLessThan(16);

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
  const blank = countBox.x - (foldBox.x + foldBox.width);
  // Between *adjacent* members. The cluster is two wide (count, `+`), so measuring end to end would
  // fold a control's width into what is supposed to be a gap.
  const clusterGap = plusBox.x - (countBox.x + countBox.width);
  expect(blank).toBeGreaterThan(24);
  expect(blank).toBeGreaterThan(clusterGap * 4);
  // ...and the right-hand cluster stays a cluster: each member sits against the last, not separated
  // from it by slack of its own.
  expect(clusterGap).toBeLessThan(16);
});
