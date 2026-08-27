import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

/**
 * A `session.history` page landing under a reader who is standing at the top of the scrollback.
 *
 * **This has to be a browser test, and the reason is not "jsdom is awkward".** The re-anchor is keyed
 * on the first mounted message id changing, and assistant-ui's external store does not pick up a
 * re-rendered `events` prop under Testing Library - so in jsdom the prepend never reaches the runtime,
 * the head id never moves, and the effect under test is unreachable by construction. The windowing and
 * announcer unit tests record the same limitation. What is left needs a scroll box with a real height,
 * a real layout, and a runtime that has actually republished a grown message list.
 *
 * The measurement is distance from the **bottom**, because that is what the restore preserves and it is
 * the only quantity that is comparable across an insertion above the reader. Its own small file - CI
 * shards by file.
 */

/** Short enough that a seven-event fixture overflows it, so there is somewhere to scroll. */
const SHORT_VIEWPORT = "[data-transcript-viewport] { max-height: 240px; }";

test("a history page prepends without pushing the reader off their place", async ({ page }) => {
  await gotoScenario(page, "history-prepend");
  const viewport = page.locator("[data-transcript-viewport]");
  await expect(viewport).toBeVisible();
  await page.addStyleTag({ content: SHORT_VIEWPORT });

  // Overflowing, or every assertion below is free: with nothing to scroll there is no top to reach.
  await expect
    .poll(async () => viewport.evaluate((el) => el.scrollHeight - el.clientHeight))
    .toBeGreaterThan(100);

  /*
    Scrolling to the top is what asks for the page - there is no button, the scroll *is* the fetch -
    and setting `scrollTop` fires a real scroll event, which is the listener's only input.

    Measured in the same evaluate as the scroll so the two cannot be separated by a frame in which
    something else changed the height.
  */
  const before = await viewport.evaluate((el) => {
    el.scrollTop = 0;
    return { scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
  });

  // The page really landed: this text exists nowhere in the live fixture, only in the reply.
  await expect(page.getByText("Where did the chat list regress? (0)", { exact: false }).first()).toBeVisible();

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

    // The transcript grew, and by a lot - so the assertion below is about compensation and not
    // about a page that quietly added nothing.
    expect(after.scrollHeight).toBeGreaterThan(before.scrollHeight + 100);

    /*
      **The value only the anchored path can produce.** The reader was at the very top, so the
      restore is `0 + (grown - saved)`: the offset moves down by exactly the height the transcript
      gained, which is the same as saying their distance from the end did not change.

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
 * **The other half, and the one that would be a worse bug than the jump.** A pending anchor is how
 * the listener says "a step is in flight", so anchoring a *fetch* with the same object turns every
 * later request into a hostage of a reply that may never come. A page can be refused
 * (`loadOlderHistory` rejects with no `machineId`), time out, or - the case reproduced here - come
 * back with **nothing new**, which publishes no events, changes no message id, and therefore never
 * releases the lock. Scroll-up paging would end there, silently, for the life of the pane.
 *
 * The discriminating shape is **three** asks with the second answered by an empty page, and the
 * reader kept away from the end throughout. Two asks prove nothing: the first page really does land,
 * so its anchor is consumed either way. The third is the one that needs an anchor that gates nothing.
 *
 * Staying away from the end is what makes this about the guard rather than about the drop-at-the-end
 * rule, which is a second, independent reason the same lock would release. Asserted, not assumed:
 * `away` below checks the offset really is past the lookahead and really is not at the bottom.
 *
 * Counted on the wire rather than in the DOM: "no further frame was sent" is the exact failure, and
 * a DOM negative could be true for a dozen unrelated reasons.
 */
test("keeps asking after a page that came back with nothing", async ({ page }) => {
  await gotoScenario(page, "history-prepend");
  const viewport = page.locator("[data-transcript-viewport]");
  await expect(viewport).toBeVisible();
  await page.addStyleTag({ content: SHORT_VIEWPORT });
  await expect
    .poll(async () => viewport.evaluate((el) => el.scrollHeight - el.clientHeight))
    .toBeGreaterThan(100);

  const asks = async (): Promise<number> =>
    page.evaluate(
      () => ((window.__cadreScenario?.sent ?? []) as { type?: string }[])
        .filter((c) => c.type === "session.history").length,
    );
  /*
    A frame after each move, or the browser coalesces them: `scroll` is dispatched once per frame with
    whatever offset the element ended up at, so a trip written without a wait is one event at the
    destination and the journey never happened.
  */
  const frame = async (): Promise<void> => {
    await page.evaluate(
      () => new Promise<void>((done) => { requestAnimationFrame(() => requestAnimationFrame(() => done())); }),
    );
  };
  const toTop = async (): Promise<void> => {
    await viewport.evaluate((el) => { el.scrollTop = 0; });
    await frame();
  };
  /** Away from the top, and deliberately **not** to the end - see the docblock. */
  const away = async (): Promise<void> => {
    const at = await viewport.evaluate((el) => {
      el.scrollTop = 1000;
      return { top: el.scrollTop, fromEnd: el.scrollHeight - el.scrollTop - el.clientHeight };
    });
    // 600 is `WINDOW_LOOKAHEAD_PX` and 32 is `AT_BOTTOM_PX`; both are the listener's own thresholds.
    expect(at.top).toBeGreaterThan(600);
    expect(at.fromEnd).toBeGreaterThan(32);
    await frame();
  };

  // First ask, answered with the page. Waited for by its text, so the trips below happen against a
  // transcript tall enough for `away` to have somewhere to go.
  await toTop();
  await expect(page.getByText("Where did the chat list regress? (0)", { exact: false }).first()).toBeVisible();
  await expect.poll(asks).toBeGreaterThanOrEqual(1);

  /*
    Each trip is *retried* rather than made once, because `SessionPanel` holds one page in flight per
    panel and the scenario's reply takes a quarter of a second: a single trip that arrives inside that
    window is correctly refused, and a test that read the count once afterwards would report the
    product's own gate as the defect. Retrying makes the assertion "a further ask is reachable",
    which is the property, instead of "a further ask happened on this exact frame".
  */
  const asksAtLeast = async (n: number): Promise<void> => {
    await expect(async () => {
      await away();
      await toTop();
      expect(await asks()).toBeGreaterThanOrEqual(n);
    }).toPass({ timeout: 5_000 });
  };

  // Second ask. The scenario answers this one with a page carrying no events and unchanged flags,
  // which `applyHistoryPage` drops without notifying anything - so nothing here will ever release a
  // lock taken on it.
  await asksAtLeast(2);
  // Third. This is the assertion.
  await asksAtLeast(3);
});

/**
 * **A reader who moved while the page was in flight keeps the place they moved to, not the one they
 * asked from.**
 *
 * The second rule of an awaited anchor. A page is a round trip, so between the ask and the answer the
 * reader can go on scrolling - and an anchor captured at the moment they asked describes a viewport
 * that no longer exists. Re-measuring on every scroll is what makes the restore preserve their
 * *current* distance from the end rather than the one they had when they reached the top.
 *
 * The scenario's deliberate round-trip delay is what makes this expressible at all: the ask and the
 * answer have to be separable for anything to happen between them.
 *
 * **Two things about where the reader moves to are load-bearing, and both were found by mutation.**
 *
 * *Not to the end*, because assistant-ui re-pins the viewport to the bottom on any mutation while it
 * believes it is there, and a prepend is a mutation - so a reader who returns to the *end* keeps their
 * place whatever this file does, and a case posed that way passes on the library's behaviour rather
 * than on ours. Measured: with the re-measure removed, a bottom-of-the-scrollback version of this case
 * still passed.
 *
 * *Past `WINDOW_LOOKAHEAD_PX`*, because within it the scroll listener reaches its `start === 0` branch
 * and captures an anchor there anyway - so the re-measure is only observable where that branch is not
 * reached. Measured the same way: at the halfway point of a shallow scrollback, removing the
 * re-measure also still passed. The scenario's live fixture is padded specifically so there is
 * somewhere past 600px to go before any page has arrived.
 */
test("keeps the place the reader moved to while the page was in flight", async ({ page }) => {
  await gotoScenario(page, "history-prepend");
  const viewport = page.locator("[data-transcript-viewport]");
  await expect(viewport).toBeVisible();
  await page.addStyleTag({ content: SHORT_VIEWPORT });
  await expect
    .poll(async () => viewport.evaluate((el) => el.scrollHeight - el.clientHeight))
    .toBeGreaterThan(100);
  const before = await viewport.evaluate((el) => el.scrollHeight);

  // Ask, then move - both inside the round trip, and with a frame between so the two moves are two
  // scroll events rather than one coalesced jump straight to the destination.
  await viewport.evaluate((el) => { el.scrollTop = 0; });
  await page.evaluate(
    () => new Promise<void>((done) => { requestAnimationFrame(() => requestAnimationFrame(() => done())); }),
  );
  const mid = await viewport.evaluate((el) => {
    el.scrollTop = 700;
    return {
      scrollHeight: el.scrollHeight,
      fromEnd: el.scrollHeight - el.scrollTop - el.clientHeight,
      scrollTop: el.scrollTop,
    };
  });
  // The page has not landed yet, so this really is a move *during* the round trip. Loud rather than
  // silent: a race lost here would otherwise leave the case measuring nothing.
  expect(mid.scrollHeight).toBe(before);
  // Genuinely between the two ends, and past both of the listener's thresholds: 600 is
  // `WINDOW_LOOKAHEAD_PX` and 32 is `AT_BOTTOM_PX`. See the docblock for why each matters.
  expect(mid.scrollTop).toBeGreaterThan(600);
  expect(mid.fromEnd).toBeGreaterThan(32);

  // The page really did land - so what follows is about the anchor and not about a reply that never
  // came.
  await expect(page.getByText("Where did the chat list regress? (0)", { exact: false }).first()).toBeVisible();

  /*
    Their distance from the end is the one they had halfway up, not the one they had at the top.

    Without the re-measure the anchor still says `scrollTop: 0`, so the restore leaves them
    `mid.scrollTop` further from the end than they were - the whole of the trip they took while the
    page was in flight. Polled because the prepend and the restore land a commit apart.
  */
  await expect(async () => {
    const fromEnd = await viewport.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
    expect(Math.abs(fromEnd - mid.fromEnd)).toBeLessThan(3);
  }).toPass();
});
