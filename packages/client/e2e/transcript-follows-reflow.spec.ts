import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * **A reader standing on the end of the transcript stays there when the content reflows under
 * them.**
 *
 * The two observers that keep the viewport at the end both watch the wrong thing for this case.
 * assistant-ui's auto-scroll (`useOnResizeContent`) is a `MutationObserver` over the viewport's
 * subtree plus a `ResizeObserver` on the *viewport element*; `Transcript`'s own `ResizeObserver`
 * watches the same element. So a change that makes the **content** taller while mutating nothing
 * and leaving the scroll box's own border box alone is invisible to every one of them: the end of
 * the scrollback moves away from the reader and nothing wakes up to follow it.
 *
 * That is not a contrived shape. It is what a webfont settling does, and it is how issue-in-the-log
 * `agent-thinking-line.spec.ts` "follows the line when a turn begins…" failed on Linux CI in three
 * runs out of four while passing 20/20 on Windows. Measured there: `Hanken Grotesk` renders ~3.6%
 * wider on the Linux runners (a 36-character probe at 14px measures 234px against Windows' 225.95),
 * which is enough to take one assistant paragraph from N to N+1 wrapped lines at the transcript's
 * 588px measure. When the face lands *after* the first auto-scroll, `scrollHeight` grows 464 -> 486
 * with the viewport still parked at 184, and the activity row - the row carrying the interrupt -
 * ends up 14.25px below the fold with the `esc to interrupt` button clipped. It never recovers.
 *
 * Posed with a stylesheet rather than with a font, and the substitution is the point rather than a
 * convenience: racing a font load is exactly the coin toss that made the original failure read as
 * flake for a week. A rule injected into `<head>` reproduces the *shape* deterministically - the
 * mutation is outside the viewport's subtree, so the content observer cannot see it, and the scroll
 * box keeps its height because it is a `flex-1` child of a fixed-height pane.
 *
 * `session-transcript` rather than one of the agent-activity scenarios, and that is load-bearing:
 * a running turn re-renders its elapsed counter once a second, which is a mutation *inside* the
 * viewport, and assistant-ui's observer takes that as its cue to re-pin. So a running scenario
 * masks this defect about a second after it happens, and a case posed on one would pass against the
 * bug. An idle transcript mutates nothing at all.
 */
test.describe("the transcript's end", () => {
  test("stays under the reader when the content reflows beneath them", async ({ page }) => {
    // Short on purpose: the transcript has to overflow, or there is no end to be moved away from.
    await page.setViewportSize({ width: 900, height: 420 });
    await gotoScenario(page, "session-transcript");

    const viewport = page.locator("[data-transcript-viewport]");
    const distanceFromEnd = async (): Promise<number> =>
      await viewport.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);

    // The precondition, in two parts: it really scrolls, and the reader really is at the end.
    expect(await viewport.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0);
    await expect.poll(distanceFromEnd).toBeLessThan(2);

    const grew = await viewport.evaluate((el) => el.scrollHeight);
    /*
      A rule in `<head>`, so nothing inside the transcript mutates. `!important` because the turn's
      own `leading-relaxed` is a utility class and would otherwise win on specificity.

      **It has to reach the paragraph, not the turn.** This targeted `[data-turn="assistant"]` alone,
      and the markdown typographic theme (`9ccd4356`) gave `p` an explicit `line-height` — so the
      rule set 42px on a container whose only child kept its own 24px and the content did not grow at
      all. Measured: the turn's box stayed at 135.98px and `scrollHeight` at 260 across the swap, so
      the case failed on the precondition below rather than on its claim.

      That precondition is the reason this was a five-minute diagnosis instead of a silent hole: a
      test whose way of growing the content has stopped working must say so, not pass.
    */
    await page.addStyleTag({
      content:
        '[data-transcript-viewport] [data-turn="assistant"],'
        + '[data-transcript-viewport] [data-turn="assistant"] p { line-height: 3 !important; }',
    });
    // Asserted rather than assumed: a rule that failed to match would leave this case passing for
    // the reason the bug does not apply, which is the one way it must not be allowed to be green.
    await expect.poll(async () => await viewport.evaluate((el) => el.scrollHeight)).toBeGreaterThan(grew);

    // And the end is still under the reader.
    await expect.poll(distanceFromEnd).toBeLessThan(2);

    /*
     * Said the other way round too, because "at the end" is a number and "the last thing in the
     * conversation is on screen" is the reason anybody cares.
     *
     * The last *message*, and there is deliberately no interrupt button to look for here: this
     * scenario is idle, which is exactly what stops the activity row's elapsed counter from masking
     * the defect (see the header). That the interrupt itself stays reachable is
     * `agent-thinking-line.spec.ts`'s claim, in three cases, one of which measures the button with
     * `toBeInViewport({ ratio: 1 })`. Restating it here would need a running turn and would
     * therefore pass against the bug, which is worse than not stating it.
     */
    const last = viewport.locator("> div").last();
    await expect(async () => {
      const band = (await last.boundingBox())!;
      const box = (await viewport.boundingBox())!;
      expect(band.y + band.height).toBeLessThanOrEqual(box.y + box.height + 1);
    }).toPass();
  });
});
