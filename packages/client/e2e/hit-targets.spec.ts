import { expect, test } from "./_fixtures.js";
import type { Locator } from "@playwright/test";
import { gotoScenario } from "./_ready";

/**
 * The chat list's icon controls, measured as **pointer targets** rather than as boxes.
 *
 * `components/ui/hit-target.ts` grows each one to 24x24 with an absolutely positioned `::before`,
 * which is a claim no unit test can check: jsdom has no layout, and a `className` assertion would
 * pass just as happily for a rule Tailwind never emitted - the exact silent failure
 * `src/styles.test.ts` exists because of. So these read `getBoundingClientRect` and, more to the
 * point, ask the browser itself what is under a given point.
 *
 * Three separate claims, because a fix for one can break another:
 *
 * 1. **Each control answers to a 24x24 area.** The reported defect (issue #374).
 * 2. **The areas do not overlap.** The failure mode named in the issue is hitting the *neighbouring*
 *    control, so an expansion that made the squares overlap would trade a miss for a mis-hit.
 * 3. **The header row did not grow.** `ChatList`'s doc calls the one-line row load-bearing for how
 *    many conversations fit without scrolling, so this is the constraint the pseudo-element approach
 *    was chosen to satisfy, asserted as a number instead of trusted.
 */

/** The floor the issue names, and the common guidance behind it. */
const MIN_TARGET = 24;

/**
 * The header's height on `main` before this change: `py-1` around a 20px content box, measured at 28.
 *
 * A ceiling rather than an equality, because the risk this change carries runs in exactly one
 * direction - padding the controls out to 24px would have grown the row, and the `::before` was
 * chosen so it does not. The half pixel tolerates a font metric that rounds.
 */
const MAX_HEADER_HEIGHT = 28.5;

/**
 * The tolerance on every geometric comparison here, and it is a *tolerance* rather than a rounding
 * of exact equality: half a pixel of overlap would satisfy `overlaps` below. That is deliberate -
 * no pointer can land inside half a CSS pixel, and device-pixel rounding on a fractional layout is
 * real - but it is slack, not zero.
 */
const EPSILON = 0.5;

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * The union of a control's own border box and its `::before` square - i.e. everything that answers a
 * click on it.
 *
 * `getComputedStyle(el, "::before")` is the only way to see the pseudo-element at all: it has no
 * node, so no locator can reach it. Its offsets come back as resolved pixels, which is enough to
 * place it - `hit-target.ts` positions it with `left`/`top` percentages plus a fixed margin, and
 * Chromium resolves the percentage against the containing block before reporting it.
 */
async function hitBox(locator: Locator): Promise<Box> {
  return locator.evaluate((element) => {
    const own = element.getBoundingClientRect();
    const before = getComputedStyle(element, "::before");
    if (before.content === "none" || before.position !== "absolute") {
      return { x: own.x, y: own.y, width: own.width, height: own.height };
    }
    const px = (value: string) => Number.parseFloat(value);
    // The containing block is the element's padding box; these controls draw no border, so that is
    // the border box `getBoundingClientRect` reports.
    const left = own.x + px(before.left) + px(before.marginLeft);
    const top = own.y + px(before.top) + px(before.marginTop);
    const x = Math.min(own.x, left);
    const y = Math.min(own.y, top);
    return {
      x,
      y,
      width: Math.max(own.right, left + px(before.width)) - x,
      height: Math.max(own.bottom, top + px(before.height)) - y,
    };
  });
}

/** Whether the browser routes a click at `(x, y)` to `locator` - its pseudo-element included. */
async function hits(locator: Locator, point: { x: number; y: number }): Promise<boolean> {
  return locator.evaluate((element, at) => {
    const found = document.elementFromPoint(at.x, at.y);
    return found !== null && (found === element || element.contains(found));
  }, point);
}

/** The four points just inside a box's corners - where a slip of the pointer actually lands. */
function corners(box: Box): { x: number; y: number }[] {
  const inset = 1;
  return [
    { x: box.x + inset, y: box.y + inset },
    { x: box.x + box.width - inset, y: box.y + inset },
    { x: box.x + inset, y: box.y + box.height - inset },
    { x: box.x + box.width - inset, y: box.y + box.height - inset },
  ];
}

function overlaps(a: Box, b: Box): boolean {
  return (
    a.x + EPSILON < b.x + b.width
    && b.x + EPSILON < a.x + a.width
    && a.y + EPSILON < b.y + b.height
    && b.y + EPSILON < a.y + a.height
  );
}

test("the machine header's three controls are each a 24px target, and they do not overlap", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");

  const header = page.locator("h3:has(button[aria-label^='settings for'])").first();
  await expect(header).toBeVisible();

  const controls: Record<string, Locator> = {
    fold: header.locator("button[aria-label^='collapse '], button[aria-label^='expand ']"),
    settings: header.locator("button[aria-label^='settings for']"),
    // The spawn `+`, or - on the pending row - the enrol button that stands in its place.
    add: header.locator("button[aria-label^='new chat on'], button[aria-label='add this machine to the workspace']"),
  };

  const boxes: Record<string, Box> = {};
  for (const [name, locator] of Object.entries(controls)) {
    await expect(locator, `${name} control`).toHaveCount(1);
    const box = await hitBox(locator);
    boxes[name] = box;
    expect(box.width, `${name} target is ${box.width}x${box.height}`).toBeGreaterThanOrEqual(MIN_TARGET);
    expect(box.height, `${name} target is ${box.width}x${box.height}`).toBeGreaterThanOrEqual(MIN_TARGET);

    // The measurement above is geometry; this is the browser's own hit test, which is what a user
    // experiences. A square that exists but is covered by a sibling would pass the first and fail
    // here, which is the whole reason both are asserted.
    for (const point of corners(box)) {
      expect(
        await hits(locator, point),
        `${name}: a click at (${point.x}, ${point.y}) inside its ${box.width}x${box.height} target`,
      ).toBe(true);
    }
  }

  // Adjacent, so an expansion that overlapped would swap "missed the control" for "hit the wrong
  // control" - the failure the issue actually reports.
  const names = Object.keys(boxes);
  for (let i = 0; i < names.length; i += 1) {
    for (let j = i + 1; j < names.length; j += 1) {
      const [a, b] = [names[i]!, names[j]!];
      expect(
        overlaps(boxes[a]!, boxes[b]!),
        `${a} ${JSON.stringify(boxes[a])} and ${b} ${JSON.stringify(boxes[b])} overlap`,
      ).toBe(false);
    }
  }

  // The density constraint. The targets grew; the row did not.
  const headerBox = (await header.boundingBox())!;
  expect(headerBox.height, `machine header row is ${headerBox.height}px tall`).toBeLessThanOrEqual(
    MAX_HEADER_HEIGHT,
  );

  /**
   * And the targets stayed **inside** it, vertically.
   *
   * The pairwise check above only compares the three controls with each other, so an expansion that
   * spilled over the header's edge would pass it while quietly taking clicks from the session row
   * above or below - the same mis-hit defect, one row over. Nothing else in this file would notice,
   * because the rows the square would reach into are not part of the loop.
   */
  for (const [name, box] of Object.entries(boxes)) {
    expect(box.y, `${name} target starts ${box.y} above the header's ${headerBox.y}`).toBeGreaterThanOrEqual(
      headerBox.y - EPSILON,
    );
    expect(box.y + box.height, `${name} target ends below the header`).toBeLessThanOrEqual(
      headerBox.y + headerBox.height + EPSILON,
    );
  }
});

test("the rename pencil is a 24px target and sits between the row and its timestamp", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");

  const row = page.locator("li:has(button[aria-label^='open session'])").first();
  await expect(row).toBeVisible();
  await row.hover();
  const pencil = row.locator("button[aria-label^='rename session']");
  // **Not `toBeVisible`**, which is a layout question: Playwright ignores `opacity`, so a pencil
  // still at `opacity: 0` satisfies it and the hover above would be proving nothing. `opacity: 0`
  // is also still hit-testable, so this assertion is about *seeing* the control - everything below
  // is about its target, which exists either way.
  await expect
    .poll(async () => pencil.evaluate((element) => getComputedStyle(element).opacity), { timeout: 5_000 })
    .toBe("1");

  const box = await hitBox(pencil);
  expect(box.width, `pencil target is ${box.width}x${box.height}`).toBeGreaterThanOrEqual(MIN_TARGET);
  expect(box.height, `pencil target is ${box.width}x${box.height}`).toBeGreaterThanOrEqual(MIN_TARGET);
  for (const point of corners(box)) {
    expect(await hits(pencil, point), `pencil: click at (${point.x}, ${point.y})`).toBe(true);
  }

  /**
   * `relative` now, and the pairing is the point rather than the value.
   *
   * The pencil used to be `absolute` in the row's right-hand corner, over a `pr-7` gutter the row
   * reserved for it, and took `HIT_TARGET_24_POSITIONED` because `HIT_TARGET_24`'s `relative` would
   * have silently won (Tailwind emits `.relative` after `.absolute`) and dropped it into the flex
   * flow. It is *in* that flow deliberately now - it has to sit left of a timestamp whose width is
   * its own text's - so it needs the variant that brings its containing block with it. Swapping back
   * to the positioned one would leave the square measured against the row rather than against the
   * button, which is what this line notices.
   */
  expect(await pencil.evaluate((element) => getComputedStyle(element).position)).toBe("relative");
  const rowBox = (await row.boundingBox())!;
  const open = row.locator("button[aria-label^='open session']");
  const openBox = (await open.boundingBox())!;
  // The age. Picked by *not* carrying a `title`, which the status dot beside it does, so this cannot
  // silently start measuring the dot; and `span` rules out the row's other two children, since the
  // open target and the pencil are both `button` elements.
  const timeBox = (await row.locator("> span:not([title])").boundingBox())!;

  /**
   * The arrangement, as pixels: the open button, then the pencil, then the age and the status dot.
   *
   * `scenarios.spec.ts` asserts the same left-to-right order from the layout's side. Here it is
   * asserted against the *target* rather than the button's own box, because a 24x24 square around a
   * 20x20 control is the thing that can reach over a neighbour with nothing on screen moving at all.
   */
  expect(box.x + box.width).toBeLessThanOrEqual(timeBox.x + EPSILON);
  expect(timeBox.x + timeBox.width).toBeLessThanOrEqual(rowBox.x + rowBox.width + EPSILON);
  expect(overlaps(box, timeBox), "the pencil's target must not reach over the age").toBe(false);
  // Claim 2 of this file, in the one place it is genuinely tight: the square overhangs the 20px
  // button by 2px on each side, and what is on its left is the 6px `gap-1.5` before the open button.
  // Two pixels of a six-pixel gap is containment; seven would turn a strip of "open" into "rename"
  // with nothing on screen to show it.
  expect(overlaps(box, openBox), "the pencil's target must not reach over the open button").toBe(false);
  // Vertically the pencil is centred on a 32px row, so its 24px square cannot reach the row above or
  // below however the row's own height changes.
  expect(box.y).toBeGreaterThanOrEqual(rowBox.y - EPSILON);
  expect(box.y + box.height).toBeLessThanOrEqual(rowBox.y + rowBox.height + EPSILON);

  /**
   * And opening the session still works across everything the open button covers.
   *
   * The pencil is a sibling of that button now rather than an overlay on it, so the row reserves no
   * gutter and the button simply ends where the pencil's column begins. Sampled at the row's
   * midpoint and at the button's last pixel - the two places where a square that had crept leftwards
   * would show up as a click that renames instead of opening.
   */
  for (const point of [
    { x: rowBox.x + rowBox.width / 2, y: rowBox.y + rowBox.height / 2 },
    { x: openBox.x + openBox.width - 1, y: rowBox.y + rowBox.height / 2 },
  ]) {
    expect(
      await hits(open, point),
      `a click at (${point.x}, ${point.y}) should still open the session`,
    ).toBe(true);
  }
});
