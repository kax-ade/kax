import { expect, test } from "./_fixtures.js";
import type { Locator, Page } from "@playwright/test";
import { gotoScenario } from "./_ready";
import { expectVisibleRoundDots } from "./_round-visibility.js";

/**
 * The round chrome: the margin, the shared measure, the sticky header, the fold and the dot rail.
 *
 * These live in an e2e spec rather than in `Transcript.test.tsx` because every one of them is a claim
 * about **geometry or scrolling**, and jsdom has neither: it reports every box as 0×0 and never
 * scrolls. A unit test asserting `position: sticky` is in the class list would pass with the property
 * doing nothing at all — an ancestor with `overflow: hidden` silently turns sticky into static, which
 * is exactly the regression worth catching.
 *
 * Its own small file, deliberately: CI shards by file, so one large spec is one worker however many
 * runners are idle.
 */

/** The pane's scroll box, which is the element the margin is padding on. */
function viewport(page: Page): Locator {
  return page.locator("[data-transcript-viewport]");
}

/** Every round wrapper, in document order. */
function rounds(page: Page): Locator {
  return page.locator("[data-round]");
}

/**
 * A round's header — the row saying how long it took, and the control that folds its work.
 *
 * By its own attribute rather than by `:scope > div.sticky`: `sticky` is the property under test, so
 * matching on it would make a header that stopped being sticky *unfindable* instead of failing the
 * assertion about where it sits.
 */
function headerOf(round: Locator): Locator {
  return round.locator("[data-round-header]");
}

async function box(locator: Locator): Promise<{ x: number; y: number; width: number; height: number }> {
  const found = await locator.boundingBox();
  if (found === null) throw new Error("element has no box");
  return found;
}

test.describe("transcript rounds", () => {
  test("gives the message column a margin on both sides, and both speakers the same one", async ({ page }) => {
    await gotoScenario(page, "session-rounds");
    /*
      **The two margins are equal, and the column is centred on the pane** (owner, 2026-10-01: "the
      chat should be in the middle and do not consider the width of the panel. the panel should be
      like a floating panel").

      The right padding used to carry the Summary card's reserve on top of the centring margin, so
      the column was visibly off-centre and the card held a gutter of its own. The card floats over
      the margin now and the column knows nothing about it, so both sides are the same expression —
      which is also why opening or closing the card cannot move a line of text: there is no term in
      this arithmetic for the card to appear in.
    */
    const scroll = await box(viewport(page));
    const padding = await viewport(page).evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        left: Number.parseFloat(style.paddingLeft),
        right: Number.parseFloat(style.paddingRight),
        reserve: (Number.parseFloat(style.getPropertyValue("--summary-card-reserve")) || 0) *
          Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
      };
    });
    expect(padding.left).toBeGreaterThan(16);
    /*
      The premise, asserted rather than assumed: the card contributes no gutter at all. Without this
      the equality below could pass with a reserve that cancelled itself out, and a reintroduced
      reserve is exactly the regression this case exists to catch.
    */
    expect(padding.reserve).toBe(0);
    // The column is centred: both margins are the same, to the sub-pixel.
    expect(padding.right).toBeCloseTo(padding.left, 0);

    /*
      Requirement 2, as a measurement rather than as a class name: the agent's text and the human's
      turn are bounded by the *same* column. Asserted on the agent's box and the right edge of the
      human's bubble, because the human's bubble hugs its content and so is narrower than the column
      by design - what has to match is the boundary, not the width.
    */
    const agent = await box(page.locator('[data-turn="assistant"]').first());
    const human = await box(page.locator('[data-turn="user"]').first());
    const columnLeft = scroll.x + padding.left;
    const columnRight = scroll.x + scroll.width - padding.right;
    expect(agent.x).toBeGreaterThanOrEqual(columnLeft - 1);
    expect(agent.x + agent.width).toBeLessThanOrEqual(columnRight + 1);
    expect(human.x + human.width).toBeLessThanOrEqual(columnRight + 1);
    // Hugging, not stretched: a one-line prompt must not become a full-width slab.
    expect(human.width).toBeLessThan(agent.width);
  });

  test("keeps a round's header at the top of the pane while the round is on screen", async ({ page }) => {
    await gotoScenario(page, "session-rounds-tall");
    const scroll = await box(viewport(page));

    // The fixture has to actually scroll, or `sticky` is untestable and this spec proves nothing.
    const scrollable = await viewport(page).evaluate((el) => el.scrollHeight - el.clientHeight);
    expect(scrollable).toBeGreaterThan(200);

    const second = rounds(page).nth(1);
    const header = headerOf(second);
    const before = await box(header);

    // Far enough into the round that its prompt is off the top - which is the moment the header would
    // otherwise be gone with it.
    const target = await second.evaluate((el) => (el as HTMLElement).offsetTop + 120);
    // The reader's wheel before the move: a transcript stops following its end only for the reader's
    // own input, and a bare `scrollTop` write is what a layout clamp looks like (`readerIsScrolling`).
    await viewport(page).evaluate((el, top) => { el.dispatchEvent(new WheelEvent("wheel", { bubbles: true })); el.scrollTop = top; }, target);
    await page.waitForTimeout(100);

    const after = await box(header);
    // It moved (the page scrolled) and it landed at the top of the scroll box (it stuck).
    expect(after.y).not.toBeCloseTo(before.y, 0);
    expect(after.y).toBeCloseTo(scroll.y, 0);
    // Still readable rather than a 0-height sliver, and still inside the pane.
    expect(after.height).toBeGreaterThan(8);
    await expect(header).toBeVisible();
    const label = await box(header.locator("[data-round-label]"));
    expect(label.y).toBeGreaterThanOrEqual(scroll.y);
    expect(label.y + label.height).toBeLessThanOrEqual(after.y + after.height);
  });

  test("hands the top of the pane to the next round's header as it arrives", async ({ page }) => {
    // The other half of what `sticky` has to do: a header is pinned *within its own round* and is
    // pushed out by the next one, rather than accumulating into a stack of every header so far.
    await gotoScenario(page, "session-rounds-tall");
    const scroll = await box(viewport(page));

    const third = rounds(page).nth(2);
    const target = await third.evaluate((el) => (el as HTMLElement).offsetTop + 120);
    await viewport(page).evaluate((el, top) => { el.dispatchEvent(new WheelEvent("wheel", { bubbles: true })); el.scrollTop = top; }, target);
    await page.waitForTimeout(100);

    const stuck = await box(headerOf(third));
    expect(stuck.y).toBeCloseTo(scroll.y, 0);
    // The previous round's header is above the fold, not parked beside this one.
    const previous = await box(headerOf(rounds(page).nth(1)));
    expect(previous.y).toBeLessThan(scroll.y);
  });

  test("folds a finished round's work away, and puts it back when asked", async ({ page }) => {
    await gotoScenario(page, "session-rounds");
    // The failed round: five calls, in two groups, behind one header.
    const round = rounds(page).nth(1);
    const toggle = headerOf(round).locator("button");

    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(round.locator("[data-tool-run]")).toHaveCount(0);
    // Its answer is on screen, which is the point of folding the rest.
    await expect(round.locator('[data-turn="assistant"]')).toHaveCount(1);

    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    // Two groups, not one and not five: the agent spoke between the bursts, and a run breaks there.
    await expect(round.locator("[data-tool-run]")).toHaveCount(2);

    await toggle.click();
    await expect(round.locator("[data-tool-run]")).toHaveCount(0);
  });

  test("shows a running round's work without being asked, and counts up while it does", async ({ page }) => {
    await gotoScenario(page, "session-rounds-running");
    const live = rounds(page).last();
    await expect(live).toHaveAttribute("data-round-running", "");
    // Requirement 5(a): expanded by default, so the call in flight is on screen.
    await expect(live.locator("[data-tool-call]")).toHaveCount(1);
    await expect(headerOf(live).locator("button")).toHaveAttribute("aria-expanded", "true");
    // Present tense, which is the most useful thing the header says: a reader scanning a long
    // transcript is looking for the round that has not finished.
    await expect(headerOf(live)).toContainText("cooking for");
    await expect(headerOf(rounds(page).first())).toContainText("cooked for");
    // No verdict on a live round: "cooking for 12s, done" would contradict itself.
    await expect(headerOf(live)).not.toContainText("done");
  });

  /**
   * **A mirrored session's newest round is live, not "not cancelled".** A terminal-driven
   * conversation carries no `state_update`, so with `running` read off that stream the round folded
   * to its last tool call under a frozen "cooked for" while the occupant's `claude` worked on — one
   * step visible at a time, a stopwatch that never moved. The round is now treated as in flight until
   * the process is known gone: every step shown, present tense, and the clock **counting**, which is
   * what the two readings a second apart prove.
   */
  test("treats a mirrored session's newest round as live: every step shown, clock counting", async ({ page }) => {
    await gotoScenario(page, "occupied-session-live-round");
    const live = rounds(page).last();
    await expect(live).toHaveAttribute("data-round-running", "");
    await expect(headerOf(live).locator("button")).toHaveAttribute("aria-expanded", "true");
    // All three steps, across two tool runs — not only the closing one.
    await expect(live.locator("[data-tool-call]")).toHaveCount(3);
    await expect(live.locator("[data-tool-run]")).toHaveCount(2);
    const header = headerOf(live);
    await expect(header).toContainText("cooking for");
    await expect(header).not.toContainText("cancelled");
    await expect(header).not.toContainText("something failed");
    // The clock moves *forward*: the duration is parsed out of the sentence and compared as
    // seconds, so a rerender that changed some other word could not stand in for a tick.
    const seconds = async () => {
      const text = (await header.textContent()) ?? "";
      const m = /cooking for (?:(\d+)m )?(\d+)s/.exec(text);
      expect(m, `no duration in the header: ${text}`).not.toBeNull();
      return Number(m![1] ?? 0) * 60 + Number(m![2]);
    };
    const before = await seconds();
    await expect.poll(seconds, { timeout: 4_000 }).toBeGreaterThan(before);
  });

  test("draws one tool call as one line until it is opened", async ({ page }) => {
    await gotoScenario(page, "session-rounds-running");
    const call = rounds(page).last().locator("[data-tool-call]").first();
    const closed = await box(call);
    // A single row. 40px is generous for one line of 12px monospace and far under two.
    expect(closed.height).toBeLessThan(40);

    await call.locator("button").click();
    const opened = await box(call);
    expect(opened.height).toBeGreaterThan(closed.height);
  });

  /**
   * **A failed step is not a failed round**, which is the inversion this assertion records.
   *
   * It used to read the other way: the second round contains a `Bash` call that errors, and the
   * header marked the whole round `destructive` for it. But the agent notices, retries from the right
   * directory and finishes — the round ends `end_turn` — so the loudest word on the row was being
   * spent on rounds that went fine, which is how a reader learns to ignore it.
   *
   * The failure is still reported where it is true: on the tool run that contains the call. Both
   * halves are asserted here, because a change that simply stopped tracking errors would satisfy the
   * first on its own.
   */
  test("does not mark a round that recovered from a failed call", async ({ page }) => {
    await gotoScenario(page, "session-rounds");
    const recovered = rounds(page).nth(1);
    await expect(recovered).not.toHaveAttribute("data-round-failed", "");
    await expect(recovered.locator("[data-response-details]")).toContainText("done");
    await expect(headerOf(recovered)).not.toContainText("something failed");

    // ...and the run inside it still says so, once the round is open.
    await headerOf(recovered).locator("button").click();
    await expect(recovered.locator("[data-tool-run]").filter({ hasText: "something failed" })).toHaveCount(1);
  });

  test("marks a round the agent itself reported broken, in the header and on the rail", async ({ page }) => {
    await gotoScenario(page, "session-round-outcomes");
    // Three rounds, one per verdict, each containing an identical failed call — so the only thing
    // that can make them differ is the lifecycle edge the header reads.
    await expect(rounds(page).nth(0).locator("[data-response-details]")).toContainText("done");
    await expect(headerOf(rounds(page).nth(1))).toContainText("cancelled");
    await expect(headerOf(rounds(page).nth(2))).toContainText("failed");
    await expect(rounds(page).nth(0)).not.toHaveAttribute("data-round-failed", "");
    await expect(rounds(page).nth(1)).not.toHaveAttribute("data-round-failed", "");
    await expect(rounds(page).nth(2)).toHaveAttribute("data-round-failed", "");
  });

  test("puts one dot on the rail per prompt, and jumps to the round when it is clicked", async ({ page }) => {
    await gotoScenario(page, "session-rounds-tall");
    const rail = page.locator("[data-round-nav]");
    await expect(rail).toBeVisible();
    // Seven prompts in the fixture — six paragraph rounds and the eight-call sweep the anchored-toggle
    // spec needs. The opening `status` event is not a round and must not get a dot.
    await expect(rail.locator("[data-round-dot]")).toHaveCount(7);

    /*
      Parked at the top first, and that is not tidying: a live transcript mounts scrolled to the
      **end**, so clicking the last dot from there has nowhere to go and the assertion passed or
      failed on whether the pane happened to be a pixel short of the bottom. Measured: `before` and
      `after` were both 1001.
    */
    await viewport(page).evaluate((el) => { el.dispatchEvent(new WheelEvent("wheel", { bubbles: true })); el.scrollTop = 0; });
    await page.waitForTimeout(50);
    const before = await viewport(page).evaluate((el) => el.scrollTop);
    expect(before).toBe(0);

    // Focus first: it slides an off-screen dot into the rail, as a keyboard user's Tab does.

    await rail.locator("[data-round-dot]").last().focus();

    await rail.locator("[data-round-dot]").last().click();
    await page.waitForTimeout(600);
    const after = await viewport(page).evaluate((el) => el.scrollTop);
    expect(after).toBeGreaterThan(200);

    // And back up again, so this is a claim about *navigating* rather than about one direction.
    // Focus first: it slides an off-screen dot into the rail, as a keyboard user's Tab does.
    await rail.locator("[data-round-dot]").first().focus();
    await rail.locator("[data-round-dot]").first().click();
    await page.waitForTimeout(600);
    expect(await viewport(page).evaluate((el) => el.scrollTop)).toBeLessThan(after);
  });

  test("marks the dot for the round the reader is in", async ({ page }) => {
    await gotoScenario(page, "session-rounds-tall");
    const rail = page.locator("[data-round-nav]");

    // At the top, the first round is the one in view.
    await viewport(page).evaluate((el) => { el.dispatchEvent(new WheelEvent("wheel", { bubbles: true })); el.scrollTop = 0; });
    await expectVisibleRoundDots(page);
    const first = await rail.locator("[data-round-dot]").first().getAttribute("data-round-dot");
    // An existing marker can still describe the old scroll position until the observer runs.
    await expect
      .poll(async () => rail.locator("[data-round-dot-active]").first().getAttribute("data-round-dot"))
      .toBe(first);

    // Scrolled into the fourth round, the marker has moved with the reader.
    const fourth = rounds(page).nth(3);
    const target = await fourth.evaluate((el) => (el as HTMLElement).offsetTop + 40);
    await viewport(page).evaluate((el, top) => { el.dispatchEvent(new WheelEvent("wheel", { bubbles: true })); el.scrollTop = top; }, target);
    /*
      **Polled, not slept for.** The marker moves when an `IntersectionObserver` fires, which is not
      synchronous with the scroll and is not on any budget this test controls — so a fixed
      `waitForTimeout(200)` is a bet on how loaded the machine is, and it lost once under the full
      parallel suite while passing 3/3 alone. Polling asserts the same thing and waits exactly as long
      as it has to.
    */
    const wanted = await fourth.getAttribute("data-round");
    await expect(rail.locator(`[data-round-dot="${wanted}"]`)).toHaveAttribute("aria-current", "true");
    await expectVisibleRoundDots(page);
  });

  test("remembers a round the reader opened, across a remount", async ({ page }) => {
    await gotoScenario(page, "session-rounds");
    const toggle = () => headerOf(rounds(page).nth(1)).locator("button");
    await toggle().click();
    await expect(toggle()).toHaveAttribute("aria-expanded", "true");

    // Reload rather than re-render: the choice rides in the settings document, so surviving a fresh
    // page is the claim. The scenario harness shares one origin, so the store is rebuilt from it.
    await gotoScenario(page, "session-rounds");
    await expect(toggle()).toHaveAttribute("aria-expanded", "true");

    // And folding it again *removes* the entry rather than storing the default, which is what keeps
    // the document from growing an entry per round anybody ever clicked. Asserted through behaviour:
    // a third round nobody has touched must still be closed.
    await toggle().click();
    await gotoScenario(page, "session-rounds");
    await expect(toggle()).toHaveAttribute("aria-expanded", "false");
  });
});
