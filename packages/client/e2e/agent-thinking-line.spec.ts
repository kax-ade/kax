import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * **The line above the composer while you wait.**
 *
 * Three claims, and each of them needs layout rather than jsdom:
 *
 * - **No fill.** This was a `bg-accent` pill, and the request was the quiet grey line Claude Code
 *   puts there. Asserting the class is gone would pass against a stylesheet that paints the same
 *   pill some other way, so this asks the browser for the computed background instead.
 * - **One line, whatever the model said.** The thought is untrusted output on a strip of chrome, so
 *   what matters is that it ends in an ellipsis rather than wrapping or shoving its neighbours --
 *   read off the computed `overflow`/`text-overflow`/`white-space` triple *and* real horizontal
 *   overflow, not off the `truncate` class, because a stylesheet change can keep the class and drop
 *   the behaviour, and a text that fits would satisfy the triple while clipping nothing.
 * - **Shown, not announced.** The thought changes on every streamed chunk, so the live region keeps
 *   the steady verb and the changing line sits outside it. Asserted both ways round: a screen reader
 *   hears `Thinking…` once and never a half-sentence several times a second.
 * - **`Stop` survives it.** That is the whole reason a long thought must clip: an unclipped one
 *   pushes the interrupt off the right edge. `truncate` alone does not achieve it -- a flex item
 *   refuses to shrink below its content without `min-w-0`, so the overflow lands on the row instead
 *   of inside the span. The viewport is narrowed deliberately to make that failure reachable, and
 *   narrowed by measurement rather than by feel: at the default 1280 and at 820 the capped thought
 *   still fits, nothing clips, and the assertions below would pass against a broken layout. 640 is
 *   where the row is genuinely under pressure.
 */
test.describe("the agent activity line", () => {
  test("quotes the newest thought as plain grey text, clipped to one line", async ({ page }) => {
    // Narrow on purpose: see the header. A thought only crowds the stop button on a pane that is
    // not half empty, so the wide default would assert nothing.
    await page.setViewportSize({ width: 640, height: 720 });
    await gotoScenario(page, "session-agent-thinking");

    const strip = page.getByTestId("agent-activity");
    await expect(strip).toBeVisible();

    // The model's own sentence, not the word `Thinking`. Its tail, because a chunk is a fragment and
    // the strip shows the newest line of the run rather than the head of it.
    const phrase = strip.getByText(/held until the peer/);
    await expect(phrase).toBeVisible();

    // …and the live region is still the verb, not that sentence.
    const announced = strip.getByRole("status");
    await expect(announced).toHaveText("Thinking…");
    await expect(announced).not.toContainText("held until the peer");

    // Transparent, i.e. it inherits the pane behind it. `rgba(0, 0, 0, 0)` is what a browser reports
    // for no background at all; anything else means a fill came back.
    const fill = await strip.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(fill).toBe("rgba(0, 0, 0, 0)");

    // One line, and clipped rather than wrapped. Measured on the *phrase*, not on the row: the row
    // also holds the stop button, which is taller than a line of text and would mask a wrap.
    const line = await phrase.evaluate((el) => Number.parseFloat(getComputedStyle(el).lineHeight));
    const box = (await strip.boundingBox())!;
    const phraseBox = (await phrase.boundingBox())!;
    expect(phraseBox.height).toBeLessThan(line * 2);
    expect(
      await phrase.evaluate((el) => {
        const css = getComputedStyle(el);
        return [css.overflow, css.textOverflow, css.whiteSpace].join(" ");
      }),
    ).toBe("hidden ellipsis nowrap");
    expect(await phrase.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeGreaterThan(0);

    // The overflow is inside the span and not on the row -- which is `min-w-0` doing its job, and is
    // the half that `truncate` on its own does not buy.
    expect(phraseBox.x + phraseBox.width).toBeLessThanOrEqual(box.x + box.width + 1);

    // …which is the point: the interrupt is still on screen and still inside the strip.
    const stop = strip.getByRole("button", { name: /stop/i });
    await expect(stop).toBeVisible();
    const stopBox = (await stop.boundingBox())!;
    expect(stopBox.x + stopBox.width).toBeLessThanOrEqual(box.x + box.width + 1);
  });
});
