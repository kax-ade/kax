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
 *
 * The first case's heading is a **project** now rather than a machine (design 2026-09-12). Nothing
 * about the three claims changed with it -- `SessionGroup` reuses `HIT_TARGET_24` at the same size
 * inside the same `py-1` -- so the case moved rather than being rewritten.
 */

/** The floor the issue names, and the common guidance behind it. */
const MIN_TARGET = 24;

/**
 * The header's height on `main` before this change: `py-1` around a 20px content box, measured at 28.
 *
 * A ceiling rather than an equality, because the risk this change carries runs in exactly one
 * direction - padding the controls out to 24px would have grown the row, and the `::before` was
 * chosen so it does not. The half pixel tolerates a font metric that rounds.
 *
 * The number survived the heading becoming a **project** rather than a machine (design 2026-09-12),
 * which is not a coincidence: `SessionGroup` inherited `py-1` around a 20px cluster from the row it
 * replaced, and the density argument is a fact about the list rather than about what the heading
 * names.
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

test("the group heading's two controls are each a 24px target, and they do not overlap", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");

  /*
    Two controls at the edge: the `+` that starts a chat in this group and the `⋯` that acts on it.

    The heading they sit on is a **project** now rather than a machine (design 2026-09-12), and the
    claim moved with the controls rather than being re-invented for them: `SessionGroup` composes its
    trailing pair out of the same `HIT_TARGET_24` the machine row used, at the same `h-5 w-5`, inside
    the same `py-1`. What changed is the pairing -- it was a fold and a `+` at opposite ends of the
    row, and is two adjacent glyphs in one corner -- which makes the *non-overlap* half of this file
    more load-bearing than it was, not less: the two squares now meet at the midpoint of a 4px gap
    instead of sitting a whole row apart.

    The density constraint carried over unchanged: the row must still fit in 28.5px.
  */
  // The heading inside the `cadre` group: its name button carries no `aria-label` since it folds the
  // project, so the group's own name is what finds it.
  const header = page.locator("div[role='group'][aria-label='cadre'] h3").first();
  await expect(header).toBeVisible();
  // Both are revealed on hover. Their boxes exist either way -- `opacity: 0` is laid out and is still
  // hit-testable - but measuring them while they are on screen is measuring what a reader aims at.
  await header.hover();

  const controls: Record<string, Locator> = {
    plus: header.locator("button[aria-label^='New chat in ']"),
    menu: header.locator("button[aria-label^='actions for ']"),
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
  expect(headerBox.height, `group heading row is ${headerBox.height}px tall`).toBeLessThanOrEqual(
    MAX_HEADER_HEIGHT,
  );

  /**
   * And the targets stayed **inside** it, vertically.
   *
   * The pairwise check above only compares the two controls with each other, so an expansion that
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

  /*
    The project's **name** is a control too -- it opens the card carrying the group's folders -- and is
    deliberately **not** in the loop above, because `MIN_TARGET` is a floor on both dimensions and the
    name has no business having a minimum *width*: it is as wide as the project is called, and padding
    it to 24px would push a short name into the spacer that holds the row's two ends apart.

    Its height is another matter, and is the half that decides whether a finger lands on it. So the
    claim here is the one that applies: tall enough to hit, actually hit-testable at its centre rather
    than covered by the heading around it, and not overlapping the `+`.
  */
  const nameControl = header.locator("button[data-project-fold]");
  await expect(nameControl, "the project name is a button").toHaveCount(1);
  const nameBox = await hitBox(nameControl);
  expect(nameBox.height, `name target is ${nameBox.width}x${nameBox.height}`).toBeGreaterThanOrEqual(MIN_TARGET);
  expect(
    await hits(nameControl, { x: nameBox.x + nameBox.width / 2, y: nameBox.y + nameBox.height / 2 }),
    "a click at the centre of the project name reaches the name",
  ).toBe(true);
  expect(overlaps(nameBox, boxes.plus!), `name ${JSON.stringify(nameBox)} overlaps the +`).toBe(false);
});

test("the row's action menu is a 24px target and stays in its corner", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");

  const row = page.locator("li:has(button[aria-label^='open session'])").first();
  await expect(row).toBeVisible();
  await row.hover();
  const trigger = row.locator("button[aria-label^='more actions for']");
  // **Not `toBeVisible`**, which is a layout question: Playwright ignores `opacity`, so a trigger
  // still at `opacity: 0` satisfies it and the hover above would be proving nothing. `opacity: 0`
  // is also still hit-testable, so this assertion is about *seeing* the control - everything below
  // is about its target, which exists either way.
  await expect
    .poll(async () => trigger.evaluate((element) => getComputedStyle(element).opacity), { timeout: 5_000 })
    .toBe("1");

  const box = await hitBox(trigger);
  expect(box.width, `menu target is ${box.width}x${box.height}`).toBeGreaterThanOrEqual(MIN_TARGET);
  expect(box.height, `menu target is ${box.width}x${box.height}`).toBeGreaterThanOrEqual(MIN_TARGET);
  for (const point of corners(box)) {
    expect(await hits(trigger, point), `menu: click at (${point.x}, ${point.y})`).toBe(true);
  }

  /**
   * Still placed over the row, still in its right-hand gutter.
   *
   * The placement is on the trigger's **tooltip wrapper** now (`Tooltip`'s `anchorClassName`), and
   * the trigger inside it is in ordinary flow with `HIT_TARGET_24`'s `relative`. What must not happen
   * is the wrapper rejoining the row's flex flow and pushing the title along, so it is the wrapper
   * whose `absolute` this pins -- and the box checks below are what say the target stayed put.
   */
  expect(await trigger.evaluate((element) => getComputedStyle(element.parentElement!).position)).toBe("absolute");
  const rowBox = (await row.boundingBox())!;
  // Inside the `pr-7` (28px) the row reserves, so the expanded target sits over reserved space
  // rather than over the title, whose clicks it would otherwise take.
  expect(box.x).toBeGreaterThanOrEqual(rowBox.x + rowBox.width - 28 - EPSILON);
  expect(box.x + box.width).toBeLessThanOrEqual(rowBox.x + rowBox.width + EPSILON);
  // Vertically too: the trigger is centred on a 32px row, so its 24px square cannot reach the row
  // above or below however the row's own height changes.
  expect(box.y).toBeGreaterThanOrEqual(rowBox.y - EPSILON);
  expect(box.y + box.height).toBeLessThanOrEqual(rowBox.y + rowBox.height + EPSILON);

  /**
   * The other half of that claim, which containment alone does not make: opening the session still
   * works where it used to.
   *
   * The row's own button is `w-full` and its `pr-7` is *padding*, so that gutter is part of its hit
   * area too - the trigger merely sits on top of it. Growing the trigger therefore converts a strip
   * of "open" into "more actions", and the assertion that matters is that the strip stays inside the
   * gutter: the status dot, the title and the timestamp must all still open the session. Sampled at
   * the row's midpoint and one pixel left of where the trigger's target begins.
   */
  const open = row.locator("button[aria-label^='open session']");
  for (const point of [
    { x: rowBox.x + rowBox.width / 2, y: rowBox.y + rowBox.height / 2 },
    { x: box.x - 1, y: rowBox.y + rowBox.height / 2 },
  ]) {
    expect(
      await hits(open, point),
      `a click at (${point.x}, ${point.y}) should still open the session`,
    ).toBe(true);
  }
});
