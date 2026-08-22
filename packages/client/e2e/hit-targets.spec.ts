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

/** Sub-pixel slack, so two targets that meet exactly at a boundary are not read as overlapping. */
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
  const rowHeight = (await header.boundingBox())!.height;
  expect(rowHeight, `machine header row is ${rowHeight}px tall`).toBeLessThanOrEqual(MAX_HEADER_HEIGHT);
});

test("the rename pencil is a 24px target and stays in its corner", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");

  const row = page.locator("li:has(button[aria-label^='open session'])").first();
  await expect(row).toBeVisible();
  // Hover-revealed. `opacity: 0` is still hit-testable, so this is about seeing the pencil rather
  // than about whether its target exists.
  await row.hover();
  const pencil = row.locator("button[aria-label^='rename session']");
  await expect(pencil).toBeVisible();

  const box = await hitBox(pencil);
  expect(box.width, `pencil target is ${box.width}x${box.height}`).toBeGreaterThanOrEqual(MIN_TARGET);
  expect(box.height, `pencil target is ${box.width}x${box.height}`).toBeGreaterThanOrEqual(MIN_TARGET);
  for (const point of corners(box)) {
    expect(await hits(pencil, point), `pencil: click at (${point.x}, ${point.y})`).toBe(true);
  }

  /**
   * Still `absolute`, still in the row's right-hand gutter.
   *
   * `HIT_TARGET_24` carries `relative`, and handing it to a control that is already `absolute` is a
   * silent break: Tailwind emits `.relative` after `.absolute`, so the pencil would rejoin the row's
   * flex flow and push the title along. `ChatList` uses the positioned variant for exactly that
   * reason, and this is the assertion that notices if someone swaps it back.
   */
  expect(await pencil.evaluate((element) => getComputedStyle(element).position)).toBe("absolute");
  const rowBox = (await row.boundingBox())!;
  // Inside the `pr-7` (28px) the row reserves, so the expanded target sits over reserved space
  // rather than over the title, whose clicks it would otherwise take.
  expect(box.x).toBeGreaterThanOrEqual(rowBox.x + rowBox.width - 28 - EPSILON);
  expect(box.x + box.width).toBeLessThanOrEqual(rowBox.x + rowBox.width + EPSILON);
});
