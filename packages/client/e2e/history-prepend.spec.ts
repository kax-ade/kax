import type { Page } from "@playwright/test";
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

/**
 * A `session.history` page landing under a reader who is standing in their scrollback.
 *
 * **This has to be a browser test, and the reason is not "jsdom is awkward".** The re-anchor is keyed
 * on the first mounted message id changing, and assistant-ui's external store does not pick up a
 * re-rendered `events` prop under Testing Library - so in jsdom the prepend never reaches the runtime,
 * the head id never moves, and the effect under test is unreachable by construction. The windowing and
 * announcer unit tests record the same limitation. What is left needs a scroll box with a real height,
 * a real layout, and a runtime that has actually republished a grown message list.
 *
 * **The reply is held by the scenario until a case releases it**, and that is not a nicety either. The
 * first version of this file let the scenario answer after a 400ms timer; it was green on a developer
 * machine and red on CI, where a scroll event the page load itself produced asked for history and the
 * answer arrived before the case had measured anything - so `before` and `after` were the same
 * transcript and the compensation could not be seen. Nothing below cares who asked; every case waits
 * for a *held* reply, takes its measurement while it is provably undelivered, and then releases it.
 *
 * The measurement is distance from the **bottom**, because that is what the restore preserves and it is
 * the only quantity comparable across an insertion above the reader. Its own small file - CI shards by
 * file.
 */

/** Short enough that the scenario's fixture overflows it, so there is somewhere to scroll. */
/**
 * A deliberately tiny scroll box, so the scrollback has room to have a *middle*.
 *
 * **160, re-derived from 240.** "Keeps the place the reader moved to" parks the reader at 700 and then
 * asserts they are past both of the listener's thresholds — 600 (`WINDOW_LOOKAHEAD_PX`, or it re-asks)
 * and 32 from the end (`AT_BOTTOM_PX`, or the tail-follow owns them). That needs more than 732px of
 * range, and the markdown typographic theme (`9ccd4356`) tightened the transcript to exactly 700 —
 * so `fromEnd` was 0 and the case failed on its own precondition. Shrinking the box buys the range
 * back without touching the fixture every other case in this file is calibrated against.
 */
const SHORT_VIEWPORT = "[data-transcript-viewport] { max-height: 160px; }";

/** Text that exists only in the held reply, so its arrival dates the prepend and nothing else. */
const FROM_THE_PAGE = "Where did the chat list regress? (0)";

/** How many `session.history` frames the scenario has seen, and how many replies it is holding. */
async function gate(page: Page): Promise<{ asks: number; pending: number }> {
  return page.evaluate(() => ({
    asks: window.__cadreHistoryGate?.asks ?? 0,
    pending: window.__cadreHistoryGate?.pending ?? 0,
  }));
}

async function release(page: Page): Promise<number> {
  return page.evaluate(() => window.__cadreHistoryGate?.release() ?? 0);
}

/**
 * A frame after a scroll, or the browser coalesces two moves: `scroll` is dispatched once per frame
 * with whatever offset the element ended up at, so a trip written without a wait is one event at the
 * destination and the journey never happened.
 */
async function frame(page: Page): Promise<void> {
  await page.evaluate(
    () => new Promise<void>((done) => { requestAnimationFrame(() => requestAnimationFrame(() => done())); }),
  );
}

/** The scenario, scrolled into a short box that has somewhere to scroll. */
async function openScrollback(page: Page) {
  await gotoScenario(page, "history-prepend");
  const viewport = page.locator("[data-transcript-viewport]");
  await expect(viewport).toBeVisible();
  await page.addStyleTag({ content: SHORT_VIEWPORT });
  await expect
    .poll(async () => viewport.evaluate((el) => el.scrollHeight - el.clientHeight))
    .toBeGreaterThan(100);
  return viewport;
}

test("a history page prepends without pushing the reader off their place", async ({ page }) => {
  const viewport = await openScrollback(page);

  /*
    Scrolling to the top is what asks for the page - there is no button, the scroll *is* the fetch -
    and setting `scrollTop` fires a real scroll event, which is the listener's only input. Retried
    rather than done once, because the load may have asked already: `SessionPanel` holds one page in
    flight, so a further ask is refused until the held one is released, and what this needs is a
    *pending* reply rather than a particular one.
  */
  await expect(async () => {
    // The reader's wheel before the move: a transcript stops following its end only for the reader's
    // own input, and a bare `scrollTop` write is what a layout clamp looks like (`readerIsScrolling`).
    await viewport.evaluate((el) => { el.dispatchEvent(new WheelEvent("wheel", { bubbles: true })); el.scrollTop = 0; });
    await frame(page);
    expect((await gate(page)).pending).toBeGreaterThanOrEqual(1);
  }).toPass({ timeout: 5_000 });

  // Measured with the reply still held, so nothing can have grown the transcript since the anchor was
  // taken - and asserted, so a scenario that ever stopped holding fails loudly rather than silently
  // measuring an already-prepended page.
  await expect(page.getByText(FROM_THE_PAGE, { exact: false })).toHaveCount(0);
  const before = await viewport.evaluate((el) => ({
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
    scrollTop: el.scrollTop,
  }));
  expect(before.scrollTop).toBe(0);

  expect(await release(page)).toBeGreaterThanOrEqual(1);
  await expect(page.getByText(FROM_THE_PAGE, { exact: false }).first()).toBeVisible();

  /*
    Polled rather than read once, because the restore lands a commit *after* the store update: the
    runtime republishes its window from a passive effect, so the frame the prepended text becomes
    visible in is not necessarily the frame the offset has been restored in.
  */
  await expect(async () => {
    const after = await viewport.evaluate((el) => ({
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    }));

    // The transcript grew, and by a lot - so the assertion below is about compensation and not about
    // a page that quietly added nothing.
    expect(after.scrollHeight).toBeGreaterThan(before.scrollHeight + 100);

    /*
      **The value only the anchored path can produce.** The reader was at the very top, so the restore
      is `0 + (grown - saved)`: the offset moves down by exactly the height the transcript gained,
      which is the same as saying their distance from the end did not change.

      Without the anchor `scrollTop` stays 0 and this is off by the whole page - hundreds of pixels,
      not a rounding tolerance. The slack is for sub-pixel layout only.
    */
    expect(after.scrollTop).toBeGreaterThan(100);
    expect(Math.abs(after.scrollTop - (after.scrollHeight - before.scrollHeight))).toBeLessThan(2);
    expect(
      Math.abs(
        (after.scrollHeight - after.scrollTop - after.clientHeight)
        - (before.scrollHeight - before.clientHeight),
      ),
    ).toBeLessThan(2);
  }).toPass();
});

/**
 * **The other half, and the one that would be a worse bug than the jump.** A pending anchor is how the
 * listener says "a step is in flight", so anchoring a *fetch* with the same object turns every later
 * request into a hostage of a reply that may never come. A page can be refused (`loadOlderHistory`
 * rejects with no `machineId`), time out, or - the case reproduced here - come back with **nothing
 * new**, which publishes no events, changes no message id, and therefore never releases the lock.
 * Scroll-up paging would end there, silently, for the life of the pane.
 *
 * The discriminating shape is **three** asks with the second answered by an empty page, and the reader
 * kept away from the end throughout. Two asks prove nothing: the first page really does land, so its
 * anchor is consumed either way. The third is the one that needs an anchor that gates nothing.
 *
 * Staying away from the end is what makes this about the guard rather than about the drop-at-the-end
 * rule, which is a second, independent reason the same lock would release. Asserted, not assumed:
 * `away` below checks the offset really is past the lookahead and really is not at the bottom.
 *
 * Counted on the wire rather than in the DOM: "no further frame was sent" is the exact failure, and a
 * DOM negative could be true for a dozen unrelated reasons.
 */
test("keeps asking after a page that came back with nothing", async ({ page }) => {
  const viewport = await openScrollback(page);

  const toTop = async (): Promise<void> => {
    await viewport.evaluate((el) => { el.dispatchEvent(new WheelEvent("wheel", { bubbles: true })); el.scrollTop = 0; });
    await frame(page);
  };
  /** Away from the top, and deliberately **not** to the end - see the docblock. */
  const away = async (): Promise<void> => {
    const at = await viewport.evaluate((el) => {
      el.dispatchEvent(new WheelEvent("wheel", { bubbles: true })); el.scrollTop = 1000;
      return { top: el.scrollTop, fromEnd: el.scrollHeight - el.scrollTop - el.clientHeight };
    });
    // 600 is `WINDOW_LOOKAHEAD_PX` and 32 is `AT_BOTTOM_PX`; both are the listener's own thresholds.
    expect(at.top).toBeGreaterThan(600);
    expect(at.fromEnd).toBeGreaterThan(32);
    await frame(page);
  };
  /*
    Each trip is *retried*, because `SessionPanel` holds one page in flight per panel: a trip taken
    before the previous reply was released is correctly refused, and a case that read the count once
    afterwards would report the product's own gate as the defect. Retrying makes the assertion "a
    further ask is reachable", which is the property, rather than "an ask happened on this frame".
  */
  const asksAtLeast = async (n: number): Promise<void> => {
    await expect(async () => {
      await away();
      await toTop();
      expect((await gate(page)).asks).toBeGreaterThanOrEqual(n);
    }).toPass({ timeout: 5_000 });
  };

  /*
    The first ask, whoever made it, answered with the page. `toTop` alone rather than `asksAtLeast`,
    because `away` needs 1000px of scrollback to move into and the fixture does not have it until the
    page has landed - a trip that clamped to the end would be a trip to the bottom, which is the one
    place this case must not go.
  */
  await expect(async () => {
    await toTop();
    expect((await gate(page)).asks).toBeGreaterThanOrEqual(1);
  }).toPass({ timeout: 5_000 });
  await release(page);
  await expect(page.getByText(FROM_THE_PAGE, { exact: false }).first()).toBeVisible();

  // The second, answered with a page carrying no events and unchanged flags, which
  // `applyHistoryPage` drops without notifying anything - so nothing will ever release a lock taken
  // on it.
  await asksAtLeast(2);
  await release(page);

  // The third. This is the assertion.
  await asksAtLeast(3);
});

/**
 * **A reader who moved while the page was in flight keeps the place they moved to, not the one they
 * asked from.**
 *
 * A page is a round trip, so between the ask and the answer the reader can go on scrolling - and an
 * anchor captured at the moment they asked describes a viewport that no longer exists. Re-measuring on
 * every scroll is what makes the restore preserve their *current* distance from the end.
 *
 * **Two things about where the reader moves to are load-bearing, and both were found by mutation.**
 *
 * *Not to the end*, because assistant-ui re-pins the viewport to the bottom on any mutation while it
 * believes it is there, and a prepend is a mutation - so a reader who returns to the *end* keeps their
 * place whatever this file does, and a case posed that way passes on the library's behaviour rather
 * than on ours. Measured: with the re-measure removed, a bottom-of-the-scrollback version still passed.
 *
 * *Past `WINDOW_LOOKAHEAD_PX`*, because within it the scroll listener reaches its `start === 0` branch
 * and captures an anchor there anyway - so the re-measure is only observable where that branch is not
 * reached. Measured the same way: at the halfway point of a shallow scrollback, removing the
 * re-measure also still passed. The scenario's live fixture is padded specifically so there is
 * somewhere past 600px to go before any page has arrived.
 */
test("keeps the place the reader moved to while the page was in flight", async ({ page }) => {
  const viewport = await openScrollback(page);

  await expect(async () => {
    await viewport.evaluate((el) => { el.dispatchEvent(new WheelEvent("wheel", { bubbles: true })); el.scrollTop = 0; });
    await frame(page);
    expect((await gate(page)).pending).toBeGreaterThanOrEqual(1);
  }).toPass({ timeout: 5_000 });

  // The move, with the reply still held. Asserted rather than assumed, so a scenario that stopped
  // holding fails loudly instead of quietly measuring a transcript that had already grown.
  await expect(page.getByText(FROM_THE_PAGE, { exact: false })).toHaveCount(0);
  const mid = await viewport.evaluate((el) => {
    el.dispatchEvent(new WheelEvent("wheel", { bubbles: true })); el.scrollTop = 700;
    return {
      scrollHeight: el.scrollHeight,
      fromEnd: el.scrollHeight - el.scrollTop - el.clientHeight,
      scrollTop: el.scrollTop,
    };
  });
  await frame(page);
  // Genuinely between the two ends, and past both of the listener's thresholds: 600 is
  // `WINDOW_LOOKAHEAD_PX` and 32 is `AT_BOTTOM_PX`. See the docblock for why each matters.
  expect(mid.scrollTop).toBeGreaterThan(600);
  expect(mid.fromEnd).toBeGreaterThan(32);

  expect(await release(page)).toBeGreaterThanOrEqual(1);
  await expect(page.getByText(FROM_THE_PAGE, { exact: false }).first()).toBeVisible();

  /*
    Their distance from the end is the one they had at 700px, not the one they had at the top.

    Without the re-measure the anchor still says `scrollTop: 0`, so the restore leaves them 700px
    further from the end than they were - the whole of the trip they took while the page was in
    flight. Polled because the prepend and the restore land a commit apart.
  */
  await expect(async () => {
    const fromEnd = await viewport.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
    expect(Math.abs(fromEnd - mid.fromEnd)).toBeLessThan(3);
  }).toPass();
});

/** A rule outside the viewport's subtree: no DOM mutates, and the scroll box keeps its own height. */
const REFLOW_PX = 16;
const LATE_REFLOW = `[data-transcript-viewport] > *:last-child { padding-bottom: ${REFLOW_PX}px !important; }`;

/**
 * **A page landing in the same tick as a reflow *below* the reader.**
 *
 * The live restore is `ArchivedSessionView`'s twin and carried the same defect, for the same reason:
 * the correction was `viewport.scrollHeight - saved.scrollHeight`, which is the whole document's
 * growth and not the reader's. Growth below them is not something they should be moved for, and a
 * webfont settling produces it in bulk - `transcript-follows-reflow.spec.ts` measures the same face
 * taking one assistant bubble from 464px to 486px. `Anchor.awaited`'s re-measure does not reach
 * this: it fires on `scroll`, and a stylesheet applying in the tick the reply is delivered gives it
 * no event and no frame to fire in. The offset is a box's now (`transcript/scroll-anchor.ts`), which
 * is measured after the commit rather than remembered from before it.
 *
 * **Asserted on where a message ended up, not on `scrollTop`.** The two growths land together and
 * nothing may measure between them, so there is no split to assert against; what there is instead is
 * the reader's own experience, which is a box staying where it was. Against `main` this measures
 * **-16px**, exactly the injected reflow, every run.
 *
 * Deliberately from the top of the scrollback rather than the middle: that is where the listener's
 * `start === 0` branch is, which is the fetch this case is about, and it puts the whole reflow below
 * the reader where the two corrections differ by all of it.
 */
test("a page landing beside a reflow moves the reader only by what went above them", async ({ page }) => {
  const viewport = await openScrollback(page);

  await expect(async () => {
    await viewport.evaluate((el) => { el.dispatchEvent(new WheelEvent("wheel", { bubbles: true })); el.scrollTop = 0; });
    await frame(page);
    expect((await gate(page)).pending).toBeGreaterThanOrEqual(1);
  }).toPass({ timeout: 5_000 });
  await expect(page.getByText(FROM_THE_PAGE, { exact: false })).toHaveCount(0);

  const before = await viewport.evaluate((el) => ({ scrollHeight: el.scrollHeight, scrollTop: el.scrollTop }));
  expect(before.scrollTop).toBe(0);

  // The probe is the last message: below the reader, so an over-correction pulls it up under them,
  // and the box the reflow's `padding-bottom` lands on, where it cannot move the probe's own top.
  /*
    Descendants, not `:scope >`. Messages sit inside a round wrapper now, so the direct-child form
    matched nothing and this threw before it could assert anything. The *claim* is untouched: the
    probe still has to be the last message, still sits below the reader, and its own top edge is
    still unmoved by a `padding-bottom` applied to an ancestor.
  */
  const probeId = await viewport.evaluate((el) => {
    const messages = el.querySelectorAll<HTMLElement>("[data-message-id]");
    return messages[messages.length - 1]!.dataset.messageId!;
  });
  const probeTop = async () => viewport.evaluate(
    (el, id) => el.querySelector(`[data-message-id="${id}"]`)!.getBoundingClientRect().top - el.getBoundingClientRect().top,
    probeId,
  );
  const probeBefore = await probeTop();

  // One evaluate, so no frame, task or layout pass separates the reflow from the reply.
  expect(await page.evaluate((css) => {
    const style = document.createElement("style");
    style.textContent = css;
    document.head.append(style);
    return window.__cadreHistoryGate?.release() ?? 0;
  }, LATE_REFLOW)).toBeGreaterThanOrEqual(1);
  await expect(page.getByText(FROM_THE_PAGE, { exact: false }).first()).toBeVisible();

  await expect(async () => {
    // The rule matched, and at the height this case is calibrated to.
    expect(await viewport.evaluate((el) => getComputedStyle(el.lastElementChild!).paddingBottom)).toBe(`${REFLOW_PX}px`);
    // A page really did arrive, so this is about compensation rather than about a page that added
    // nothing. `REFLOW_PX` comes off the total because the two landed together.
    const grown = await viewport.evaluate((el) => el.scrollHeight);
    expect(grown - before.scrollHeight - REFLOW_PX).toBeGreaterThan(100);

    expect(Math.abs(await probeTop() - probeBefore)).toBeLessThanOrEqual(2);
  }).toPass();
});
