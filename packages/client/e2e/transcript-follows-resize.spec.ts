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
 * **A reader who comes back to the end by the pane growing stays there.**
 *
 * The other half of what `transcript-follows-reflow.spec.ts` covers, and the one #1176 is about. That
 * case grows the *content* with no scroll box change; this one grows the **scroll box** with no
 * content change. Both are invisible to a `scroll` listener for the same reason — `scrollTop` does
 * not move — and the two land on opposite sides of a disagreement that stops tail-following.
 *
 * `@assistant-ui/react` recomputes its own `isAtBottom` from geometry, so its viewport
 * `ResizeObserver` gets the growth right. `Transcript.tsx`'s `atBottom` ref is written only by the
 * viewport's `scroll` listener, so a growth leaves it stale — and the store writer that #1173 added
 * exists to close the window between a rail reveal and the scroll it asked for. Keyed on that ref
 * alone it also fired here, clearing a flag the library had just set correctly, after which nothing
 * pinned and the transcript stopped following new output.
 *
 * **Posed with a window resize, which is the gesture that does this to a reader.** The pane is a
 * `flex-1` child of an `h-screen` shell, so the scroll box grows with the window, one-for-one. The
 * reader scrolls up into the scrollback, the window is made taller until the end comes back under
 * them, and the newest output arrives.
 *
 * **The growth is aimed at the remaining distance, not guessed at.** The defect needs the library to
 * read "at the end" while our ref says otherwise, and the library's threshold is one pixel — so the
 * reader has to land *on* the end, and that is what the arithmetic below asks the window for. It is
 * exact rather than lucky: `distance` is read from the box first, and the box grows by exactly that.
 * Aiming a pixel short is the same pose with a tolerance to spare, and is used for the precondition
 * only, where being a pixel off cannot make the assertion below pass.
 *
 * On `session-rounds-windowed-live`, whose newest round is still streaming, because that is the
 * shape the report came in on.
 */
test.describe("the transcript's end, after the pane grows", () => {
  function viewport(page: Page): Locator {
    return page.locator("[data-transcript-viewport]");
  }

  /** How far the bottom of the content sits below the bottom of the scroll box. */
  async function distanceFromEnd(page: Page): Promise<number> {
    return viewport(page).evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
  }

  test("keeps following new output when a taller pane brings the end back to the reader", async ({ page }) => {
    await gotoScenario(page, "session-rounds-windowed-live");
    await page.waitForTimeout(600);

    /*
      Count the scroll box's own events, so "the growth fired no scroll" is measured rather than
      assumed. It is the premise the whole case rests on: if a resize delivered a scroll the ref
      would be re-measured, the two copies would agree, and this would assert nothing.
    */
    await viewport(page).evaluate((el) => {
      const w = window as unknown as { __growthScrolls?: number };
      w.__growthScrolls = 0;
      el.addEventListener("scroll", () => { w.__growthScrolls = (w.__growthScrolls ?? 0) + 1; }, { passive: true });
    });

    // Far enough above the end that the ref is a real observation, not a rounding of the tail.
    // The reader's wheel before the move: a transcript stops following its end only for the reader's
    // own input, and a bare `scrollTop` write is what a layout clamp looks like (`readerIsScrolling`).
    await viewport(page).evaluate((el) => { el.dispatchEvent(new WheelEvent("wheel", { bubbles: true })); el.scrollTop = el.scrollHeight - el.clientHeight - 500; });
    await page.waitForTimeout(300);
    const parked = await distanceFromEnd(page);
    expect(parked).toBeGreaterThan(400);

    /*
      The window grows until the end is exactly under the reader. `innerHeight` rather than the
      viewport's own box: Playwright takes a window size, and the shell hands the pane all of the
      height the chrome does not use, so the two move together by the same number of pixels.
    */
    const before = await page.evaluate(() => window.innerHeight);
    const scrollsBefore = await page.evaluate(() => (window as unknown as { __growthScrolls?: number }).__growthScrolls ?? 0);
    await page.setViewportSize({ width: 1280, height: before + Math.round(parked) });
    await page.waitForTimeout(400);

    const landed = await distanceFromEnd(page);
    const scrollsAfter = await page.evaluate(() => (window as unknown as { __growthScrolls?: number }).__growthScrolls ?? 0);
    // The reader is at the end, and got there without the scroll box ever telling anyone.
    expect(landed).toBeLessThan(2);
    expect(scrollsAfter, "the growth delivered a scroll, so this case would prove nothing").toBe(scrollsBefore);

    // New output arrives, and the pane is still standing on the end.
    for (let i = 0; i < 4; i += 1) {
      await page.evaluate(
        ([n]) => window.__cadreStreamEvent?.({ kind: "assistant_text", data: { text: `grew under them ${n}. ` } }),
        [i] as const,
      );
      await expect(page.getByText(`grew under them ${i}.`, { exact: false }).first()).toBeVisible({ timeout: 5_000 });
    }

    await expect
      .poll(() => distanceFromEnd(page), { timeout: 4_000 })
      .toBeLessThan(2);
    // And the newest line is the one on screen, which is what "following" means to the reader.
    await expect(page.getByText("grew under them 3.", { exact: false }).first()).toBeInViewport({ ratio: 1 });
  });
});
