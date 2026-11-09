import type { Page } from "@playwright/test";
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

/**
 * A windowed archive, in a real browser, because the two things that make the window usable are
 * things jsdom cannot have: a scroll box with a height, and assistant-ui's runtime republishing a
 * grown message list into a laid-out DOM.
 *
 * A small file on purpose - CI shards by file.
 */
test("a windowed archive renders its tail, its seam, and the step above it", async ({ page }) => {
  await gotoScenario(page, "archive-windowed");

  // The tail is on screen - which is the whole change: before this, an archive over the ceiling
  // rendered nothing at all.
  await expect(page.getByText("And the chat row's title cell has no", { exact: false }).first()).toBeVisible();
  // And it says so, rather than passing a suffix off as the conversation.
  const seam = page.locator("[data-archive-seam]");
  await expect(seam).toContainText("Earlier history is above this line");

  const viewport = page.locator("[data-transcript-viewport]");
  const before = (await viewport.innerText()).length;

  await page.getByRole("button", { name: "Load earlier history" }).click();

  // One step further up the file, prepended *above* what was already there: the transcript grew and
  // the tail the reader was looking at is still on screen.
  await expect.poll(async () => (await viewport.innerText()).length).toBeGreaterThan(before);
  await expect(page.getByText("And the chat row's title cell has no", { exact: false }).first()).toBeVisible();
  await expect(seam).toContainText("Earlier history is above this line");
});

/**
 * **A window step landing under a reader who is standing in their scrollback, after the content
 * reflowed while the step was in flight.**
 *
 * `ArchivedSessionView` captures its scroll anchor *before* the `await` that fetches the page, and
 * used to consume it on the first `viewport.scrollHeight !== saved.scrollHeight`. A height is not an
 * identity: anything that reflows the content in the round trip that follows - a webfont settling is
 * the one that happens in the wild - satisfies that test, spends the anchor on the reflow, and leaves
 * the real prepend to land uncompensated. The reader is then pushed down by the whole page they
 * scrolled up to read. The signal is now the first mounted message's id
 * (`data-transcript-head`), which a reflow cannot forge. Same class as #498, one layer up.
 *
 * **Three preconditions, all asserted rather than assumed, because each one silently makes the case
 * vacuous:**
 *
 * 1. *The pane really scrolls.* `renderComponent`'s block-box host leaves this transcript's scroll box
 *    exactly as tall as its content - `archive-windowed` measures `scrollHeight === clientHeight ===
 *    170` - and in that pane there is no scroll offset to lose and no restore to get wrong. The
 *    scenario uses the flex-column host for this reason; the assertion below is what will notice if
 *    that regresses.
 * 2. *The reader sits between the two lookaheads.* `Transcript.tsx`'s own scroll listener captures an
 *    identical anchor of its own within `WINDOW_LOOKAHEAD_PX` (600) of the top, and that one is
 *    already keyed on the head id - so anywhere above 600px the transcript covers this defect for us
 *    and the case would pass against the bug. `SEAM_LOOKAHEAD_PX` (900) is where *this* view starts
 *    fetching, and the band between them is the only place the behaviour is this file's to test.
 * 3. *The step is genuinely held when the reflow is injected.* An in-memory fetch settles in a
 *    microtask, so without the gate there is nowhere to stand between the anchor and the answer.
 *
 * The reflow is a stylesheet in `<head>` rather than a real font, for the reason
 * `transcript-follows-reflow.spec.ts` gives at more length: racing a font load is the coin toss that
 * made the original defect read as flake. It is applied to **one** box and adds a bounded amount of
 * height, which is what lets the tolerance below be much smaller than the prepend it has to
 * distinguish itself from.
 *
 * **And the real font has to be out of the way before any of that starts**, which was not obvious
 * until it was measured. On a cold browser `Hanken Grotesk` was still settling when the step landed,
 * and it takes every assistant bubble in this fixture from 244px to 266px - one wrapped line each,
 * 364px across the transcript, arriving in the same frame as the prepend. A font landing in the
 * middle of a case is a coin toss whatever the product does about it, so `fonts.ready` is awaited
 * first and the exact size of the injected reflow is asserted below - a font landing anywhere in
 * between fails *that* line, by name, instead of the arithmetic at the end.
 */
const REFLOW_PX = 16;

/** A rule outside the viewport's subtree: no DOM mutates, and the scroll box keeps its own height. */
const LATE_REFLOW = `[data-transcript-viewport] > *:last-child { padding-bottom: ${REFLOW_PX}px !important; }`;

/** `Transcript.tsx`'s `WINDOW_LOOKAHEAD_PX` and `ArchivedSessionView`'s `SEAM_LOOKAHEAD_PX`. */
const WINDOW_LOOKAHEAD_PX = 600;
const SEAM_LOOKAHEAD_PX = 900;
/** Strictly between them - see precondition 2. */
const READER_AT = 750;
/** `AT_BOTTOM_PX`: nearer the end than this and assistant-ui re-pins, whatever this file does. */
const AT_BOTTOM_PX = 32;

/**
 * Text carried only by the record immediately above the first window, so its arrival dates the
 * prepend and nothing else. At least one chunk is added per step whatever the byte budget says
 * (`archive-reader.ts`), so this one is in the step under test by construction rather than by
 * arithmetic over the fixture's record sizes.
 */
const FROM_THE_STEP = "Answering 31.";

async function frame(page: Page): Promise<void> {
  await page.evaluate(
    () => new Promise<void>((done) => { requestAnimationFrame(() => requestAnimationFrame(() => done())); }),
  );
}

test("a window step keeps the reader's place even when the content reflowed while it was in flight", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 600 });
  await gotoScenario(page, "archive-windowed-scrollback");

  const viewport = page.locator("[data-transcript-viewport]");
  await expect(viewport).toBeVisible();
  const metrics = async () => viewport.evaluate((el) => ({
    scrollTop: el.scrollTop,
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
  }));

  // Before anything is measured: the transcript's own webfont must have stopped changing the layout,
  // or the case races it instead of the stylesheet it injects on purpose. See the header.
  await page.evaluate(async () => { await document.fonts.ready; });
  await frame(page);

  /*
    Precondition 1, and precondition 2's headroom in the same measurement. Past `SEAM_LOOKAHEAD_PX`
    rather than merely past `READER_AT`, so the reader's initial position - the end of the transcript -
    is itself outside the fetching band and no step is asked for before the gate is closed.
  */
  await expect
    .poll(async () => { const at = await metrics(); return at.scrollHeight - at.clientHeight; })
    .toBeGreaterThan(SEAM_LOOKAHEAD_PX + AT_BOTTOM_PX);

  await page.evaluate(() => window.__cadreArchiveGate!.hold());
  /*
    Nothing held yet, so the one held below is provably the step and not a straggler from the initial
    read. Without this baseline `pending >= 1` would also be satisfied by a first-window chunk that
    had not landed, and the case would go on to measure a load rather than a prepend. (The absence of
    `FROM_THE_STEP` before the release says the same thing from the other end; this says it about the
    request rather than about the text, which is where the ambiguity actually is.)
  */
  expect(await page.evaluate(() => window.__cadreArchiveGate!.pending)).toBe(0);

  // Standing in the band asks for the step, because the scroll *is* the request. Retried: the reader
  // starts at the end, and a `scroll` is dispatched once per frame with wherever the box ended up.
  await expect(async () => {
    // The reader's wheel before the move: a transcript stops following its end only for the reader's
    // own input, and a bare `scrollTop` write is what a layout clamp looks like (`readerIsScrolling`).
    await viewport.evaluate((el, top) => { el.dispatchEvent(new WheelEvent("wheel", { bubbles: true })); el.scrollTop = top; }, READER_AT);
    await frame(page);
    expect(await page.evaluate(() => window.__cadreArchiveGate?.pending ?? 0)).toBeGreaterThanOrEqual(1);
  }).toPass({ timeout: 5_000 });

  // Precondition 2, stated in numbers, and precondition 3, asserted with the step still unanswered.
  const parked = await metrics();
  expect(parked.scrollTop).toBeGreaterThan(WINDOW_LOOKAHEAD_PX);
  expect(parked.scrollTop).toBeLessThanOrEqual(SEAM_LOOKAHEAD_PX);
  expect(parked.scrollHeight - parked.scrollTop - parked.clientHeight).toBeGreaterThan(AT_BOTTOM_PX);
  await expect(page.getByText(FROM_THE_STEP, { exact: false })).toHaveCount(0);

  /*
    The reflow, mid-step. Asserted to have actually taken effect - a rule that matched nothing would
    leave this case green for the reason the defect does not apply, which is the one way it must not
    be allowed to pass. The scroll box keeps its own height throughout: it is a `flex-1` child of a
    pane with a fixed height, which is the shape that hides this growth from every observer watching
    the viewport element.
  */
  await page.addStyleTag({ content: LATE_REFLOW });
  await expect.poll(async () => (await metrics()).scrollHeight).toBeGreaterThan(parked.scrollHeight);
  const reflowed = await metrics();
  // Exactly the height that was injected and nothing else - which is also the guard against the real
  // font settling in here after all, since that arrives 22px per bubble rather than 16px once.
  expect(reflowed.scrollHeight - parked.scrollHeight).toBe(REFLOW_PX);
  expect(reflowed.clientHeight).toBe(parked.clientHeight);

  expect(await page.evaluate(() => window.__cadreArchiveGate!.release())).toBeGreaterThanOrEqual(1);
  await expect(page.getByText(FROM_THE_STEP, { exact: false }).first()).toBeAttached();

  /*
    Polled, because the restore lands a commit after the state update: the runtime republishes its
    window from a passive effect, so the frame the prepended text mounts in is not necessarily the
    frame the offset has been restored in.
  */
  await expect(async () => {
    const after = await metrics();
    const prepended = after.scrollHeight - reflowed.scrollHeight;

    // The step really did add a page, so the assertion below is about compensation rather than about
    // a step that quietly added nothing - and it is far larger than the tolerance it is measured to.
    expect(prepended).toBeGreaterThan(400);

    /*
      **The reader moved down by exactly what was inserted above them, and by nothing else.**

      Against the defect this is off by `prepended` - the whole page, hundreds of pixels - because
      the anchor was spent on the reflow at the commit the window state changed, one commit before
      the messages mounted, and nothing was left to compensate the insertion.

      The tolerance is sub-pixel slack and nothing else. It used to be `REFLOW_PX + 4`, because the
      anchor remembered the `scrollHeight` it was captured at and so charged the reader for the 16px
      that appeared *below* them - measured at exactly 16 here, and at 364 for the webfont this
      stylesheet stands in for. The offset is a box's now (`transcript/scroll-anchor.ts`), which
      cannot confuse growth above the reader with growth below them, and the case below poses the
      interleaving that no re-measure could have covered.
    */
    expect(Math.abs(after.scrollTop - (reflowed.scrollTop + prepended))).toBeLessThanOrEqual(2);
  }).toPass();
});

/**
 * **The same step, with the reflow landing in the very tick the page is released** - which is the
 * interleaving that separates an element-relative anchor from every re-measured height.
 *
 * The case above injects its reflow and *waits* for the layout to settle before releasing the step,
 * so a restore that simply re-read `scrollHeight` immediately before applying its correction would
 * also pass it. This one gives that nowhere to stand: the stylesheet is appended and
 * {@link ArchiveGate.release} is called in one `page.evaluate`, so no frame, no task and no layout
 * pass separates them, and the reflow is still un-laid-out when the fetch resumes. It is the shape
 * `ArchivedSessionView`'s restore effect used to name as unclosable - "a reflow landing in the same
 * frame as the prepend, which no re-measure can be in front of" - and it is closable, because an
 * element's offset is measured *after* the frame rather than during it.
 *
 * **What is asserted is where a box ended up, not where the scroll bar did.** `scrollTop` cannot
 * distinguish the two growths on its own without knowing how the total split between them, and here
 * the point of the interleaving is that nothing may measure in between. So the case tracks one
 * message across the step - the last one, which the archive's backwards numbering
 * (`ARCHIVE_SEQ_END`) gives an id that survives a prepend - and asserts its top edge is in the same
 * place inside the viewport afterwards. That is the reader's own experience stated in pixels:
 * against `main` it measures **-16px**, exactly the reflow, every run.
 */
test("a window step keeps the reader's place when the reflow lands in the same tick as the step", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 600 });
  await gotoScenario(page, "archive-windowed-scrollback");

  const viewport = page.locator("[data-transcript-viewport]");
  await expect(viewport).toBeVisible();
  const metrics = async () => viewport.evaluate((el) => ({
    scrollTop: el.scrollTop,
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
  }));

  await page.evaluate(async () => { await document.fonts.ready; });
  await frame(page);

  // Preconditions 1 and 2, exactly as the case above states them.
  await expect
    .poll(async () => { const at = await metrics(); return at.scrollHeight - at.clientHeight; })
    .toBeGreaterThan(SEAM_LOOKAHEAD_PX + AT_BOTTOM_PX);

  await page.evaluate(() => window.__cadreArchiveGate!.hold());
  expect(await page.evaluate(() => window.__cadreArchiveGate!.pending)).toBe(0);

  await expect(async () => {
    await viewport.evaluate((el, top) => { el.dispatchEvent(new WheelEvent("wheel", { bubbles: true })); el.scrollTop = top; }, READER_AT);
    await frame(page);
    expect(await page.evaluate(() => window.__cadreArchiveGate?.pending ?? 0)).toBeGreaterThanOrEqual(1);
  }).toPass({ timeout: 5_000 });

  const parked = await metrics();
  expect(parked.scrollTop).toBeGreaterThan(WINDOW_LOOKAHEAD_PX);
  expect(parked.scrollTop).toBeLessThanOrEqual(SEAM_LOOKAHEAD_PX);
  expect(parked.scrollHeight - parked.scrollTop - parked.clientHeight).toBeGreaterThan(AT_BOTTOM_PX);
  await expect(page.getByText(FROM_THE_STEP, { exact: false })).toHaveCount(0);

  /*
    The probe, chosen for two properties and not for what it says. It is *below* the reader, so a
    restore that over-corrects moves it up under them; and it is the last message, so the reflow's
    `padding-bottom` lands on the probe itself, where it cannot move the probe's own top edge and
    therefore cannot flatter the measurement.

    Descendants, not `:scope >`. Messages sit inside a round wrapper now, so the direct-child form
    matched nothing and this threw before it could assert anything. Both properties above survive the
    wrapper: the last message is still last, and a `padding-bottom` on its round is still below it.
  */
  const probeId = await viewport.evaluate((el) => {
    const messages = el.querySelectorAll<HTMLElement>("[data-message-id]");
    return messages[messages.length - 1]!.dataset.messageId!;
  });
  const probeTop = async () => viewport.evaluate(
    (el, id) => el.querySelector(`[data-message-id="${id}"]`)!.getBoundingClientRect().top - el.getBoundingClientRect().top,
    probeId,
  );
  const before = await probeTop();

  /*
    One evaluate, so the reflow and the release are the same tick. Asserted after the fact rather
    than before it: measuring the stylesheet's effect here would flush layout, which is the one
    thing this case exists not to do.
  */
  expect(await page.evaluate((css) => {
    const style = document.createElement("style");
    style.textContent = css;
    document.head.append(style);
    return window.__cadreArchiveGate!.release();
  }, LATE_REFLOW)).toBeGreaterThanOrEqual(1);

  await expect(page.getByText(FROM_THE_STEP, { exact: false }).first()).toBeAttached();

  await expect(async () => {
    const after = await metrics();

    // The rule matched, and matched with the height the case is calibrated to: a real font settling
    // in here would arrive at 22px per bubble instead and must not be mistaken for it.
    expect(await viewport.evaluate((el) => getComputedStyle(el.lastElementChild!).paddingBottom)).toBe(`${REFLOW_PX}px`);
    // A page really did arrive, so this is about compensation rather than about a step that added
    // nothing. `REFLOW_PX` comes off the total because the two landed together and cannot be
    // measured apart.
    expect(after.scrollHeight - parked.scrollHeight - REFLOW_PX).toBeGreaterThan(400);

    // **The reader is looking at the same place.** Against `main`: -16px, the whole reflow.
    expect(Math.abs(await probeTop() - before)).toBeLessThanOrEqual(2);
  }).toPass();
});
