import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * **The line at the foot of the transcript while you wait.**
 *
 * Every claim here needs layout rather than jsdom. First, how it looks:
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

  /**
   * **Where it is, which was the whole of the complaint.**
   *
   * For one release this was a strip pinned above the composer, outside the scrolling transcript: a
   * band at the bottom of the pane, far from the message that had just been sent. So the reader
   * pressed send at one end of the window and had to look at the other end to learn whether anything
   * was happening. Now it is the transcript's last row.
   *
   * Layout rather than jsdom, and three separate claims, because each can break on its own:
   *
   * - **Inside the scroll box.** Asserted by a descendant selector on the viewport's own attribute -
   *   the same one `Transcript` scrolls - so a line rendered anywhere else in the pane fails here
   *   however correct it looks in a screenshot.
   * - **Under the turn that asked.** Compared against the human bubble, since "below the user's sent
   *   message" is the request in the words it was made in.
   * - **Still on screen.** The consequence of the move, and the one thing the old placement bought
   *   for free: a row inside a scroll box can be scrolled out of sight, and `Stop` lives on this
   *   row. The pane is deliberately shortened until the transcript really overflows, and the
   *   overflow asserted, or the claim would hold for the trivial reason that nothing scrolls. This
   *   case only covers a line that was there before the first scroll; the one after it covers a line
   *   that arrives later, which is the harder half.
   */
  test("sits inside the transcript, under the turn that started it", async ({ page }) => {
    // Short on purpose: at the default height this transcript does not fill the box, so the
    // visible-band assertion below would hold because nothing could be out of view.
    await page.setViewportSize({ width: 900, height: 420 });
    await gotoScenario(page, "session-agent-thinking");

    const strip = page.locator('[data-transcript-viewport] [data-testid="agent-activity"]');
    await expect(strip).toBeVisible();

    const asked = page.getByText("Why is the ack landing before the flush?");
    await expect(asked).toBeVisible();
    const stripBox = (await strip.boundingBox())!;
    const askedBox = (await asked.boundingBox())!;
    expect(stripBox.y).toBeGreaterThan(askedBox.y + askedBox.height);

    const viewport = page.locator("[data-transcript-viewport]");
    // The precondition, asserted rather than assumed - see the header.
    expect(
      await viewport.evaluate((el) => el.scrollHeight - el.clientHeight),
    ).toBeGreaterThan(0);

    const viewportBox = (await viewport.boundingBox())!;
    expect(stripBox.y).toBeGreaterThanOrEqual(viewportBox.y - 1);
    expect(stripBox.y + stripBox.height).toBeLessThanOrEqual(viewportBox.y + viewportBox.height + 1);
  });

  /**
   * **And the same thing when the row is appended rather than already there.**
   *
   * The case above loads a scenario whose turn is already running, so the line is in the tree before
   * the viewport first scrolls: it would pass on the initial scroll alone, and say nothing about a
   * line that arrives later. That is the interesting moment - the reader is at the end of a
   * conversation, presses send, and a row appears below the last message. If the viewport does not
   * follow it, the row is off-screen and `Stop` with it, which is precisely what the old strip above
   * the composer could not get wrong.
   *
   * `session-agent-turn-begins` seeds the session idle and announces the turn one frame later with a
   * lone `state_update`. That event adds no message, so the activity row is the only thing that grew
   * and the viewport can only be following the row itself.
   */
  test("follows the line when a turn begins under a transcript already at its end", async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 420 });
    await gotoScenario(page, "session-agent-turn-begins");

    const viewport = page.locator("[data-transcript-viewport]");
    // Overflowing, or the viewport has nowhere to scroll and the assertion below is free.
    expect(await viewport.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0);

    const strip = page.locator('[data-transcript-viewport] [data-testid="agent-activity"]');
    await expect(strip).toBeVisible();

    const stripBox = (await strip.boundingBox())!;
    const viewportBox = (await viewport.boundingBox())!;
    expect(stripBox.y).toBeGreaterThanOrEqual(viewportBox.y - 1);
    expect(stripBox.y + stripBox.height).toBeLessThanOrEqual(viewportBox.y + viewportBox.height + 1);

    // Scrolled to the end rather than merely near it, which is what "followed" means.
    expect(
      await viewport.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop),
    ).toBeLessThan(2);
  });
  /**
   * **And when the box gets shorter under it.**
   *
   * The two cases above cover the row arriving; this one covers the box around it shrinking while
   * the row sits still, which is the failure mode that actually shipped. The transcript's
   * auto-scroll watches its *content* for mutations, so a viewport that loses height on its own
   * moves the end away from a reader standing on it and nothing wakes up to follow: the last row -
   * this row, the one carrying the interrupt - slides under the fold and stays there.
   *
   * It reached the two cases above as flake rather than as a failure, which is why it read as a
   * missing wait for a while. The pane's chrome reflows once on load: the UI font resolves, the
   * "terminal unavailable" note above the transcript wraps onto a second line, and the viewport
   * loses exactly 16px - after which the row sat exactly 16px low, in four runs out of five,
   * depending on whether the swap landed before or after the first auto-scroll.
   *
   * Racing a font is a bad test, so the height comes off deliberately - and off the viewport
   * itself, not off the window. That distinction is the test: resizing the *window* is already
   * followed, so a window-resize version of this case passed against the bug and proved nothing.
   * What nothing was watching is the scroll box's own height, so that is what changes here, with no
   * mutation inside the transcript and no window resize to mask it.
   *
   * `max-height` rather than `height` because the box is a `flex-1` child - a plain height loses to
   * the flex line, and a case that quietly failed to shrink anything would pass for the wrong
   * reason. Asserted after the fact: `scrollHeight - clientHeight` has to have grown, or nothing
   * moved and there was nothing to follow.
   */
  test("keeps the row on screen when the scroll box loses height under it", async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 420 });
    await gotoScenario(page, "session-agent-thinking");

    const viewport = page.locator("[data-transcript-viewport]");
    const strip = page.locator('[data-transcript-viewport] [data-testid="agent-activity"]');
    await expect(strip).toBeVisible();
    // The starting position, so a failure below distinguishes "did not follow the resize" from
    // "was never at the end to begin with".
    await expect(async () => {
      const band = (await strip.boundingBox())!;
      const box = (await viewport.boundingBox())!;
      expect(band.y + band.height).toBeLessThanOrEqual(box.y + box.height + 1);
    }).toPass();

    const before = await viewport.evaluate((el) => el.clientHeight);
    await page.addStyleTag({ content: "[data-transcript-viewport] { max-height: 150px; }" });
    await expect
      .poll(async () => await viewport.evaluate((el) => el.clientHeight))
      .toBeLessThan(before);

    await expect(async () => {
      const band = (await strip.boundingBox())!;
      const box = (await viewport.boundingBox())!;
      expect(band.y).toBeGreaterThanOrEqual(box.y - 1);
      expect(band.y + band.height).toBeLessThanOrEqual(box.y + box.height + 1);
    }).toPass();

    // And the interrupt with it, since being on screen is what the row is on screen *for*.
    await expect(strip.getByRole("button", { name: /stop/i })).toBeInViewport({ ratio: 1 });
  });
});
