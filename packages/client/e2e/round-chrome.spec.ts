import { expect, test } from "./_fixtures.js";
import type { Locator, Page } from "@playwright/test";
import { gotoScenario } from "./_ready";

/**
 * The round chrome's **appearance and its scrolling**: the band's fill, the tool rows' margin and
 * width, and the rule that opening a disclosure does not move the row that was clicked.
 *
 * All of it lives here rather than in `Transcript.test.tsx` for the reason `transcript-rounds.spec.ts`
 * gives: jsdom reports every box as 0×0 and never scrolls, so a unit test could only assert that a
 * class name is in a list — which is exactly what these regressions were hiding behind. The header
 * *had* `bg-background`, the tool block *had* a `max-w`, and both looked wrong on screen anyway.
 *
 * Its own small file, deliberately: CI shards by file.
 */

function viewport(page: Page): Locator {
  return page.locator("[data-transcript-viewport]");
}

function rounds(page: Page): Locator {
  return page.locator("[data-round]");
}

/**
 * Click every element matching a selector that describes a *closed* control, until none is left.
 *
 * Always the **first** match, re-resolved each time, rather than iterating `.all()`. The selector
 * matches on `aria-expanded="false"`, so opening one changes what the selector matches — and an
 * index-bound locator taken from a snapshot then waits thirty seconds for an `nth(2)` that has
 * stopped existing. That cost a debugging round trip.
 *
 * Bounded, so a control that fails to change state fails the test rather than hanging it.
 */
async function openAll(page: Page, selector: string): Promise<void> {
  for (let guard = 0; guard < 50; guard += 1) {
    const closed = page.locator(selector).first();
    if ((await closed.count()) === 0) return;
    await closed.click();
  }
  throw new Error(`still finding closed controls for ${selector} after 50 clicks`);
}

/** How far below the scroll box's top edge an element's own top edge sits. */
async function offsetIn(page: Page, target: Locator): Promise<number> {
  const box = await target.boundingBox();
  const frame = await viewport(page).boundingBox();
  if (box === null || frame === null) throw new Error("element has no box");
  return Math.round(box.y - frame.y);
}

test.describe("round chrome", () => {
  /**
   * **The sticky band takes the pane's own surface**, rather than naming a colour that is only right
   * in one of the two layouts.
   *
   * It was `bg-background/95`, and the transcript renders onto `--card` in the buddy layout — so the
   * band came out a pale slab on a darker pane, drawing the eye to the least interesting row on
   * screen. `bg-inherit` cannot say the wrong thing, but it *can* say nothing: `background-color:
   * inherit` only carries a colour as far as the first transparent ancestor, and there were four of
   * them between this row and the pane. So the assertion is against the pane's computed fill, which
   * is what fails if any link in that chain is dropped.
   */
  test("fills the round header with the surface the pane is painted in", async ({ page }) => {
    await gotoScenario(page, "session-rounds");
    const colours = await page.evaluate(() => {
      const header = document.querySelector("[data-round-header]")!;
      const pane = document.querySelector("[data-transcript-viewport]")!.closest(".bg-background")!;
      return {
        header: getComputedStyle(header).backgroundColor,
        pane: getComputedStyle(pane).backgroundColor,
      };
    });
    // Opaque — a transparent band would let the transcript scroll through its text — and the same
    // colour as the pane it is drawn on.
    expect(colours.header).not.toContain("rgba(0, 0, 0, 0)");
    expect(colours.header).toBe(colours.pane);
  });

  /**
   * Every tool row at one indent, and every one of them the width of the column.
   *
   * Two defects in one shape. A lone call used to be drawn bare, so it sat at the *call's* `ml-2`
   * inside a run wrapper that also had one — half a rem right of every grouped run's header, giving
   * the column a ragged left edge that encoded nothing. And the rows were shrink-to-fit inside an
   * `items-start` column, so a tool block was as wide as its own truncated headline: a 500px strip of
   * machinery in a pane three times that, beside an answer running the full width.
   */
  test("puts every tool row at one indent, across the width of the column", async ({ page }) => {
    await gotoScenario(page, "session-rounds");
    // Open every round, then every run inside them, so single-call and multi-call runs are both here.
    await openAll(page, '[data-round-header] button[aria-expanded="false"]');
    await openAll(page, '[data-tool-run] > button[data-tool-toggle="false"]');

    // Both shapes are on screen, or this asserts alignment over one kind of row: a lone call, drawn
    // bare with no group header (#1029), and a group of several under one.
    await expect(page.locator("[data-tool-run]:not([data-tool-run-grouped]) [data-tool-call]").first()).toBeVisible();
    await expect(page.locator("[data-tool-run][data-tool-run-grouped] > button").first()).toBeVisible();

    const edges = await page.evaluate(() => {
      const read = (selector: string) =>
        [...document.querySelectorAll(selector)].map((el) => {
          const box = el.getBoundingClientRect();
          return { left: Math.round(box.left), right: Math.round(box.right) };
        });
      /*
        The **scroll box's content edge**, not an assistant bubble's.

        The obvious reference — `[data-turn="assistant"]` — is itself shrink-to-fit inside an
        `items-start` column, so its right edge is wherever its longest line happens to end (measured:
        739px short of the column). That is the very property under test here, so using it as the
        ruler would have made the assertion compare two things that are wrong together.
      */
      const view = document.querySelector<HTMLElement>("[data-transcript-viewport]")!;
      const padding = Number.parseFloat(getComputedStyle(view).paddingRight);
      const column = Math.round(view.getBoundingClientRect().right - (view.offsetWidth - view.clientWidth) - padding);
      return { runs: read("[data-tool-run] > button"), calls: read("[data-tool-call]"), column };
    });

    expect(edges.runs.length).toBeGreaterThan(0);
    expect(edges.calls.length).toBeGreaterThan(1);
    // One left edge for every group header and every call, the lone ones included: a group header and
    // the calls under it are the same kind of quiet line and start in one column.
    expect(new Set([...edges.runs, ...edges.calls].map((row) => row.left)).size).toBe(1);
    // And they reach the column's right edge rather than stopping at their own text.
    for (const row of [...edges.runs, ...edges.calls]) {
      expect(Math.abs(row.right - edges.column)).toBeLessThanOrEqual(2);
    }
  });

  /**
   * **Opening a disclosure must not move the row that was clicked.**
   *
   * Expanding a round inserted several screens below a header near the bottom of the pane, and the
   * viewport's stick-to-bottom carried the header off the top with it — so the reader pressed a
   * control and lost sight of both it and the thing it revealed. The first line of what opens should
   * appear where the row already was.
   *
   * **Posed at the bottom of the scrollback, and it has to be.** Expanding a round in the *middle*
   * inserts content below the header and moves nothing at all, so a test written there passes with
   * or without the compensation — measured, and it did. What produces the defect is the viewport's
   * own stick-to-bottom: pinned to the end, it re-pins after the growth and carries the header up by
   * everything that was revealed.
   *
   * Which is also why the fixture's last round holds eight calls. The correction scrolls down by what
   * the expansion added, so there has to *be* that much new content; a round revealing a single 25px
   * row cannot hold its header still at the end of a transcript however good the arithmetic is. See
   * `tallRoundsTranscriptSample`.
   */
  test("keeps the clicked row where it is when a round opens and closes", async ({ page }) => {
    await gotoScenario(page, "session-rounds-tall");
    await viewport(page).evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await page.waitForTimeout(150);

    // The last round's header: on screen, with the reader pinned to the end beneath it.
    const target = page.locator("[data-round-header] button").last();
    await expect(target).toBeVisible();
    const before = await offsetIn(page, target);

    await target.click();
    await page.waitForTimeout(250);
    expect(Math.abs((await offsetIn(page, target)) - before)).toBeLessThanOrEqual(2);

    // And back: collapsing removes content below the row, which pulls it the other way.
    await target.click();
    await page.waitForTimeout(250);
    expect(Math.abs((await offsetIn(page, target)) - before)).toBeLessThanOrEqual(2);
  });

  /**
   * Every human turn on the right, under a name — whoever typed it.
   *
   * The side used to carry attribution (mine right, everyone else left), which could not survive a
   * session with more than two participants: "left" meant another person, an unattributed human *and*
   * the agent at once. It says one thing now — right is a human — and the name says who.
   */
  test("aligns every human turn to the right, under a visible name", async ({ page }) => {
    await gotoScenario(page, "session-rounds");
    const frame = (await viewport(page).boundingBox())!;
    const turns = await page.locator('[data-turn="user"]').all();
    expect(turns.length).toBeGreaterThan(1);
    for (const turn of turns) {
      const box = (await turn.boundingBox())!;
      // Hugging the right edge of the column, not the left.
      expect(box.x + box.width).toBeGreaterThan(frame.x + frame.width / 2);
    }
    // A name over each of them, which is what tells two people apart now that the side does not.
    const names = page.locator("[data-turn-speaker]:not(.sr-only)");
    expect(await names.count()).toBeGreaterThanOrEqual(turns.length);
  });

  /**
   * **The reader's own bubble reads in the fill's foreground, not the page's.**
   *
   * `@tailwindcss/typography` does not inherit colour: it sets `color: var(--tw-prose-body)` from the
   * page's foreground token. So a turn drawn on `bg-primary` with `text-primary-foreground` kept that
   * colour only until the markdown renderer mounted, and then went back — black text on a saturated
   * accent fill in every light theme. It was invisible in a dark theme by coincidence, the page
   * foreground there being near-white anyway, which is why an eyeball check on the default theme
   * would have passed.
   *
   * Asserted against the *tokens* rather than against a literal colour: the six runtime themes each
   * pick their own, and a literal would pin one of them.
   */
  test("colours a bubble's markdown with the bubble's own foreground", async ({ page }) => {
    await gotoScenario(page, "session-rounds");
    const measured = await page.evaluate(() => {
      const vars = getComputedStyle(document.documentElement);
      const bubble = document.querySelector('[data-turn="user"]')!;
      const prose = bubble.querySelector("[data-markdown] p") ?? bubble.querySelector("[data-markdown]")!;
      const hex = (name: string) => vars.getPropertyValue(name).trim();
      const rgb = (value: string) => {
        const [, r, g, b] = /^#(\w\w)(\w\w)(\w\w)$/.exec(value) ?? [];
        return r === undefined ? value : `rgb(${parseInt(r, 16)}, ${parseInt(g!, 16)}, ${parseInt(b!, 16)})`;
      };
      return {
        prose: getComputedStyle(prose).color,
        bubble: getComputedStyle(bubble).color,
        pageForeground: rgb(hex("--foreground")),
        bubbleForeground: rgb(hex("--primary-foreground")),
      };
    });
    // The two tokens differ in this theme, or the assertion below could not tell them apart.
    expect(measured.pageForeground).not.toBe(measured.bubbleForeground);
    expect(measured.prose).toBe(measured.bubbleForeground);
    expect(measured.prose).toBe(measured.bubble);
  });

  /** The round header, in Claude Code's words, with the clock time the round landed at. */
  test("says how long the round cooked, how many tools it used, and when it landed", async ({ page }) => {
    await gotoScenario(page, "session-round-outcomes");
    const header = rounds(page).first().locator("[data-round-header]");
    await expect(header).toContainText("cooked for");
    await expect(header).not.toContainText("tool use");
    // `done` followed by a clock reading. The format is `Intl`'s and follows the UI locale, so the
    // assertion is on the shape rather than on a literal time.
    await expect(header).not.toHaveText(/done \d{1,2}:\d{2}/);
    const footer = rounds(page).first().locator("[data-response-details]");
    await expect(footer).toContainText("tool use");
    await expect(footer).toContainText(/done \d{1,2}:\d{2}/);
    const geometry = await header.evaluate((node) => {
      const label = node.querySelector("[data-round-label]")!.getBoundingClientRect();
      const divider = node.querySelector("[data-round-divider]")!.getBoundingClientRect();
      return { labelBottom: label.bottom, dividerTop: divider.top, dividerWidth: divider.width, headerWidth: node.getBoundingClientRect().width };
    });
    expect(geometry.dividerTop).toBeGreaterThan(geometry.labelBottom);
    expect(geometry.dividerWidth).toBeCloseTo(geometry.headerWidth - 8, 0);
  });
});
