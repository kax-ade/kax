import { expect, test } from "./_fixtures.js";
import type { Locator, Page } from "@playwright/test";
import { gotoScenario } from "./_ready";

declare global {
  interface Window {
    /** Installed by `session-rounds-windowed*`. See the scenario's `installStreamHook`. */
    __cadreStreamEvent?: (event: { kind: string; data: unknown }) => void;
  }
}

/**
 * **The nav rail's jumps.** One dot per prompt; pressing one goes to that round.
 *
 * Its own file rather than an addition to `transcript-rounds.spec.ts`, and beside it rather than
 * against it: that spec owns the round *chrome* — folds, sticky headers, the rail's dots and their
 * labels — and this one owns what a press does to the scroll box. A press is also the only place
 * the transcript's **window** and its rail meet, so every case here runs on a conversation long
 * enough that the window holds rounds back.
 *
 * All of it is geometry and scrolling, which jsdom has neither of. See `transcript-rounds.spec.ts`
 * for that argument; it is the same one.
 */

function viewport(page: Page): Locator {
  return page.locator("[data-transcript-viewport]");
}

function dots(page: Page): Locator {
  return page.locator("[data-round-dot]");
}

/** Park the scroll box at the top of what is mounted, and wait for it to hold. */
async function parkAtTop(page: Page): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    // The reader's wheel before the move: a transcript stops following its end only for the reader's
    // own input, and a bare `scrollTop` write is what a layout clamp looks like (`readerIsScrolling`).
    await viewport(page).evaluate((el) => { el.dispatchEvent(new WheelEvent("wheel", { bubbles: true })); el.scrollTop = 0; });
    await page.waitForTimeout(120);
    if ((await viewport(page).evaluate((el) => el.scrollTop)) === 0) return;
  }
  throw new Error("the transcript never came to rest at the top");
}

/**
 * Wait for a smooth scroll to finish, and give back where it came to rest.
 *
 * **"Two equal readings" is not enough, and the near-miss is worth recording.** It was, and it made
 * a working reveal look broken: a jump across a ninety-round conversation travels ~29,000px, and the
 * smooth scroll has not *started* on the frame the click returns — so two readings taken before it
 * began matched each other, the helper returned the pre-jump offset, and the test asserted that the
 * pane had never moved. Measured: the scroll runs 17,501 -> 337 over about six seconds, and this
 * returned 28,895 in the same state.
 *
 * So the settled condition is a *run* of equal readings, which the scroll cannot produce before it
 * starts, and the budget is a clock rather than a count of samples.
 */
async function settled(page: Page): Promise<number> {
  const deadline = Date.now() + 20_000;
  let last = -1;
  let still = 0;
  let seen = -1;
  while (Date.now() < deadline) {
    await page.waitForTimeout(100);
    const now = await viewport(page).evaluate((el) => Math.round(el.scrollTop));
    if (now !== seen) {
      // It moved, so the scroll is live; the run starts over.
      still = 0;
      seen = now;
    } else {
      still += 1;
      // Five samples, ~500ms of stillness, is past the tail of a smooth scroll's easing.
      if (still >= 5) return now;
    }
    last = now;
  }
  return last;
}

/**
 * The empty space between the bottom of the transcript's **content** and the bottom of its box.
 *
 * The symptom, measured. Zero is a full pane; a large number is the hole the reader sees under the
 * last message. Taken from the children rather than from `scrollHeight`, because `scrollHeight` is
 * the one number that cannot show this: it is defined to include whatever the box is scrolled to
 * display, so it reports a full pane even when the app shell has slid the whole column up and the
 * space is under the *box* rather than inside it.
 */
async function blankBelow(page: Page): Promise<number> {
  return viewport(page).evaluate((el) => {
    const box = el.getBoundingClientRect();
    let bottom = box.top;
    for (const child of Array.from(el.children)) {
      const rect = child.getBoundingClientRect();
      if (rect.height > 0) bottom = Math.max(bottom, rect.bottom);
    }
    return Math.round(box.bottom - bottom);
  });
}

/**
 * The app shell's scroll **range**, in px, and where it is scrolled to.
 *
 * The range is the assertion that matters, and it is not the same claim as `scrollTop === 0`. The
 * shell is `h-screen overflow-hidden` and has no business being scrollable at all: the range is what
 * the escaping spans create, and a viewport-only jump simply never writes to it. So a regression
 * that put the overflow back while leaving the jump fixed would keep `scrollTop` at 0 and be caught
 * only here.
 */
async function shellRange(page: Page): Promise<{ range: number; top: number }> {
  return page.evaluate(() => {
    const shell = document.querySelector<HTMLElement>("div.h-screen.overflow-hidden");
    if (shell === null) return { range: -1, top: -1 };
    return { range: Math.round(shell.scrollHeight - shell.clientHeight), top: Math.round(shell.scrollTop) };
  });
}

/**
 * How far the app shell has been scrolled, which is the other half of the symptom.
 *
 * The shell is `h-screen overflow-hidden`, so it should never move at all: `overflow: hidden` is
 * "no scrollbar and no user scrolling", not "cannot be scrolled" — a scripted scroll still works,
 * and anything that escapes the transcript makes it scrollable. The rail's old
 * `scrollIntoView({ block: "start" })` walked up to it.
 */
async function shellScroll(page: Page): Promise<number> {
  return page.evaluate(() => {
    const shell = document.querySelector<HTMLElement>("div.h-screen.overflow-hidden");
    return shell === null ? -1 : Math.round(shell.scrollTop);
  });
}

/**
 * Push `count` agent events into the live scenario's session, and prove they arrived.
 *
 * `window.__cadreStreamEvent` is the scenario's `applyEvent` — the same call the transport makes — so
 * this drives the converter, the window and the runtime's commit rather than mutating the DOM.
 * **The presence check and the marker wait are the point of the helper**: the hook is optional by
 * type, so a scenario that stopped installing it would make every test that uses it pass against a
 * transcript that never grew.
 *
 * The marker is `unique` per call, so the wait cannot be satisfied by words an earlier call left on
 * screen.
 */
async function sendStreamEvents(page: Page, count: number, unique: string): Promise<void> {
  const hook = await page.evaluate(() => typeof window.__cadreStreamEvent);
  expect(hook, "the scenario did not install __cadreStreamEvent").toBe("function");
  for (let i = 0; i < count; i += 1) {
    await page.evaluate(
      ([n, tag]) => window.__cadreStreamEvent?.({ kind: "assistant_text", data: { text: `${tag} ${n}. ` } }),
      [i, unique] as const,
    );
    // Waited for on screen, one at a time, so the text is known to have reached the transcript.
    await expect(page.getByText(`${unique} ${i}.`, { exact: false }).first()).toBeVisible({ timeout: 5_000 });
  }
}

test.describe("round nav jumps", () => {
  /**
   * **The report: clicking the last dot leaves the bottom of the pane blank.**
   *
   * Two mechanisms had to line up, and both are asserted here because either alone leaves the
   * symptom reachable. Absolutely positioned `sr-only` spans made the app shell scrollable, and the
   * rail's `scrollIntoView` — which scrolls every scrollable ancestor — used that to slide the whole
   * pane up. Then the alignment itself asked for something the last round cannot give: its top at
   * the top of the pane, with nothing below it to fill the space that leaves.
   *
   * Posed from the top, which is where the reader is when they go looking for the newest round, and
   * on a live one, which is the shape the report came in on: the round below the click is still
   * growing while the scroll is decided.
   */
  test("lands the last dot at the end of the conversation, with no blank band", async ({ page }) => {
    await gotoScenario(page, "session-rounds-windowed-live");
    await parkAtTop(page);
    // Focus first: it slides an off-screen dot into the rail, as a keyboard user's Tab does.
    await dots(page).last().focus();
    await dots(page).last().click();
    const landed = await settled(page);

    // At the end of the content, not merely near it.
    const limit = await viewport(page).evaluate((el) => Math.round(el.scrollHeight - el.clientHeight));
    expect(landed).toBeGreaterThan(limit - 40);

    // And no hole under the last thing drawn. The transcript has `py-2`, so the floor is a couple of
    // rem at most; 60px is generous against that and nowhere near the hundreds the defect produced.
    expect(await blankBelow(page)).toBeLessThan(60);
    // The shell has not moved, which is what "the pane slid up" would look like from here...
    expect(await shellScroll(page)).toBe(0);
    /*
      ...and it has nothing to move *by*. This is the fix's real claim: the whole symptom was one
      absolutely positioned span escaping a scroll box that never declared a containing block, and a
      tolerance of one pixel covers sub-pixel layout rounding without covering a single escapee —
      each is hundreds of pixels tall.
    */
    expect((await shellRange(page)).range).toBeLessThanOrEqual(1);
  });

  /**
   * The same press on the same fixture, for the dot the reader actually pressed.
   *
   * The rail answered the click by scrolling and then left its marker on some *earlier* round: the
   * scroll-spy's band is the top 30% of the pane, the newest round cannot put its top there, so at
   * the end of a conversation the marker sat on the round before while the reader looked at the last
   * one. A control that does not light the dot you pressed reads as one that did not work.
   */
  test("marks the dot the reader pressed, on the last round", async ({ page }) => {
    await gotoScenario(page, "session-rounds-windowed");
    await parkAtTop(page);
    const last = dots(page).last();
    const lastKey = await last.getAttribute("data-round-dot");
    // Focus first: it slides an off-screen dot into the rail, as a keyboard user's Tab does.
    await last.focus();
    await last.click();
    await settled(page);
    await expect(page.locator(`[data-round-dot="${lastKey}"][data-round-dot-active]`)).toHaveCount(1);

    /*
      **And it survives the conversation growing under it.**

      This fixture's last round is a single line of prose, so at the bottom of the pane the scroll
      spy's band — the top 30% — does not contain it, and the spy alone would mark an *earlier* round
      while the reader looks at the last one. That is what makes the assertion discriminating: an
      override cleared when the rounds array is replaced (which a live transcript does on every
      event, see `indexRounds`) would fall back to the spy and the marker would move off the round
      the reader chose.

      The stream is proved to have arrived, or every assertion after it is satisfied by the state the
      click left rather than by surviving anything.
    */
    await sendStreamEvents(page, 4, "the marker survives");
    await expect(page.locator(`[data-round-dot="${lastKey}"][data-round-dot-active]`)).toHaveCount(1);
  });

  /**
   * **A dot for a round the window is holding back mounts it and goes there.**
   *
   * Its own test on its own page, and both halves are why. The fixture opens at the newest message
   * with ninety rounds behind it, so the first dot has nothing to scroll to until the window is
   * mounted back — which is the one path in the rail that is not a scroll. And it cannot share a
   * page with a press on a *later* dot: that press mounts the window to the end, so by the time this
   * runs everything is already in the document and there is no reveal left to exercise.
   *
   * **All three claims.** The marker alone proves none of them — the handler sets it before the
   * reveal has succeeded, so a rail that mounted nothing, or mounted it and never scrolled, would
   * leave a marker-only assertion green. What the reader is owed is that the round arrives and is put
   * in front of them.
   */
  test("mounts a round the window is holding back, and scrolls to it", async ({ page }) => {
    await gotoScenario(page, "session-rounds-windowed");
    await page.waitForTimeout(800);

    const first = dots(page).first();
    const firstKey = await first.getAttribute("data-round-dot");
    // Held back, or there is no reveal to test.
    await expect(page.locator(`[data-round="${firstKey}"]`)).toHaveCount(0);
    // Focus first: it slides an off-screen dot into the rail, as a keyboard user's Tab does.
    await first.focus();
    await first.click();
    // Mounted back into the document...
    await expect(page.locator(`[data-round="${firstKey}"]`)).toHaveCount(1);
    await settled(page);
    // ...scrolled to, at the top of the pane, and marked.
    const offset = await page.locator(`[data-round="${firstKey}"]`).evaluate((el) => {
      const view = document.querySelector("[data-transcript-viewport]")!;
      return Math.round(el.getBoundingClientRect().top - view.getBoundingClientRect().top);
    });
    expect(Math.abs(offset)).toBeLessThan(120);
    await expect(page.locator(`[data-round-dot="${firstKey}"][data-round-dot-active]`)).toHaveCount(1);
  });

  /**
   * **After a reveal, the scroll spy watches the rounds that arrived** (#1234).
   *
   * A reveal mounts older rounds without changing the conversation's round keys, so an observer
   * rebound only on those keys would still be watching the previous window's wrappers. The press's
   * own override hides that at first; the reader's wheel clears it, and from then on the marker must
   * come from the rounds now on screen. So: reveal, then scroll through what was revealed, and after
   * every step there is exactly one marker and the round it names is actually in the pane.
   *
   * Passing on `main` when written: the round wrappers are direct children of the viewport, so the
   * spy's `childList` observer already sees a reveal. This pins that, so a markup change that nests
   * them again has a test to fail rather than a marker that quietly goes stale.
   */
  test("tracks the revealed rounds as the reader scrolls through them", async ({ page }) => {
    await gotoScenario(page, "session-rounds-windowed");
    await page.waitForTimeout(800);
    // The rounds the window is holding back before the press: the ones the reveal will mount.
    const heldBack = await page.evaluate(() =>
      [...document.querySelectorAll("[data-round-dot]")]
        .map((dot) => dot.getAttribute("data-round-dot")!)
        .filter((key) => document.querySelector(`[data-round="${CSS.escape(key)}"]`) === null));
    const firstKey = await dots(page).first().getAttribute("data-round-dot");
    expect(heldBack).toContain(firstKey);
    // Focus first: it slides an off-screen dot into the rail, as a keyboard user's Tab does.
    await dots(page).first().focus();
    await dots(page).first().click();
    await expect(page.locator(`[data-round="${firstKey}"]`)).toHaveCount(1);
    await settled(page);

    /** One read of the claim: a single marker, and whether the round it names is in the pane. */
    const marked = () => page.evaluate(() => {
      const active = [...document.querySelectorAll("[data-round-dot-active]")];
      const key = active.length === 1 ? active[0].getAttribute("data-round-dot") : null;
      const round = key === null ? null : document.querySelector(`[data-round="${CSS.escape(key)}"]`);
      const view = document.querySelector("[data-transcript-viewport]")!.getBoundingClientRect();
      const box = round?.getBoundingClientRect();
      return { count: active.length, key, inPane: box !== undefined && box.bottom > view.top && box.top < view.bottom };
    });

    await viewport(page).hover();
    const seen = new Set<string>();
    for (let step = 0; step < 4; step += 1) {
      await page.mouse.wheel(0, 900);
      // Polled rather than read once after a fixed wait: the previous marker already satisfies a
      // count of one, so a single read can race the spy's update under load.
      await expect
        .poll(async () => { const now = await marked(); return now.count === 1 && now.inPane; }, { timeout: 5_000 })
        .toBe(true);
      seen.add((await marked()).key!);
    }
    // The marker followed the reader through the *revealed* rounds — at least two of them — rather
    // than sticking to the pressed one or naming something the window had all along.
    const revealedSeen = [...seen].filter((key) => heldBack.includes(key));
    expect(revealedSeen.length, `markers seen: ${[...seen].join(", ")}`).toBeGreaterThanOrEqual(2);
  });

  /**
   * **The marker belongs to the reader, so scrolling takes it back.** Without this the override
   * would be sticky and a reader who scrolled away from the round they jumped to would still be
   * told they were in it.
   */
  test("gives the marker back to the scroll position when the reader scrolls", async ({ page }) => {
    await gotoScenario(page, "session-rounds-windowed");
    await parkAtTop(page);
    // Focus first: it slides an off-screen dot into the rail, as a keyboard user's Tab does.
    await dots(page).last().focus();
    await dots(page).last().click();
    await settled(page);

    // A wheel scroll, which is the reader taking the wheel back — the events the rail watches for.
    // Deliberately not a `scrollTop` write: the rail's own jumps are those, and cancelling on them
    // would cancel the jump it is standing in for.
    await viewport(page).hover();
    await page.mouse.wheel(0, -1200);
    await page.waitForTimeout(400);

    const active = await page.locator("[data-round-dot-active]").getAttribute("data-round-dot");
    const lastKey = await dots(page).last().getAttribute("data-round-dot");
    expect(active).not.toBe(lastKey);
  });

  /**
   * **A press must not stop the pane following the agent.**
   *
   * The other half of the report: the session in it was live ("cooking for 11m 6s"). Measured before
   * the fix, a click on the last dot while that round was streaming left the view 2,000-7,000px
   * behind the newest output in five presses — the pane stayed put while the round below it grew.
   *
   * **Driven through the store**, and that is the point of the hook rather than a convenience:
   * appending a node to the scroll box would test the scroll box, and what is under test is whether
   * a *transcript update* — through the converter, through the window, through the runtime's own
   * commit — still leaves the reader at the end. `window.__cadreStreamEvent` is `applyEvent`, which
   * is what the transport calls.
   */
  test("keeps following new output after a press, on a live round", async ({ page }) => {
    await gotoScenario(page, "session-rounds-windowed-live");
    await parkAtTop(page);
    // Focus first: it slides an off-screen dot into the rail, as a keyboard user's Tab does.
    await dots(page).last().focus();
    await dots(page).last().click();
    await settled(page);
    expect(await blankBelow(page)).toBeLessThan(60);

    /*
      Six events, each waited for on screen by the helper, and then the claim.

      **Not "`scrollHeight` grew".** It is the obvious proxy and it is wrong here: a reader at the end
      of a live transcript has the window *follow the tail*, which drops the rounds that were mounted
      back above — measured, `scrollHeight` went 30,028 -> 19,525 across this very burst while the
      pane stayed pinned to the end. The property that matters is the one the reader sees: the newest
      output is on screen and the pane has not been left behind.
    */
    await sendStreamEvents(page, 6, "follows the tail");
    await expect(page.getByText("follows the tail 5.", { exact: false }).first()).toBeVisible();

    // The reader is still at the end of what is now a longer conversation.
    await expect
      .poll(async () => viewport(page).evaluate((el) => Math.round(el.scrollHeight - el.clientHeight - el.scrollTop)), { timeout: 4_000 })
      .toBeLessThan(40);
    expect(await blankBelow(page)).toBeLessThan(60);

    // And the marker survived the stream, which is the override's own half of the same claim: a new
    // rounds array arrives on every one of those events (`indexRounds`), so an override that reset on
    // `rounds` would have been wiped by the first.
    const lastKey = await dots(page).last().getAttribute("data-round-dot");
    await expect(page.locator(`[data-round-dot="${lastKey}"][data-round-dot-active]`)).toHaveCount(1);
  });
});
