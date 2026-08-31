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
 * - **The interrupt survives it.** That is the whole reason a long thought must clip: an unclipped
 *   one pushes it off the right edge. `truncate` alone does not achieve it -- a flex item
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

    // …which is the point: the interrupt is still on screen and still inside the strip. Found by
    // its accessible name rather than its text, because the text is the key and the name is the
    // action -- see the case below, which is about exactly that split.
    const stop = strip.getByRole("button", { name: /stop/i });
    await expect(stop).toBeVisible();
    const stopBox = (await stop.boundingBox())!;
    expect(stopBox.x + stopBox.width).toBeLessThanOrEqual(box.x + box.width + 1);

    /*
     * …and the row itself does not overflow, which is a separate claim now that the hint is visible
     * at every width. It used to be `hidden sm:inline`, so below 640 there was nothing there to
     * overflow; the tail is `shrink-0` on purpose - a clipped `esc to inter…` would be worse than a
     * long phrase clipping - and the price of that is a tail wider than the row if a locale's string
     * is long enough. Pinned at the narrowest width the suite exercises, which leaves a *much*
     * longer translation than either catalog carries as the residual risk rather than as coverage.
     */
    expect(await strip.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);

    // The focus indicator, since the fill went away: nothing here sets `outline-none`, so the UA
    // ring is still what a keyboard user sees, and asserting it catches a future `outline-none`
    // added without a `ring-` to replace it.
    await stop.focus();
    const outline = await stop.evaluate((el) => getComputedStyle(el).outlineStyle);
    expect(outline).not.toBe("none");
  });

  /**
   * **The interrupt is the Esc hint, and it is not in the corner.**
   *
   * For one release this row ended with a filled `Stop` pill *and* a grey `esc to interrupt` beside
   * it, both pinned to the right edge by an `ml-auto` on the seconds. Two things were wrong with
   * that and this case pins both:
   *
   * - **One control, not two.** The pill and the hint were one action written twice, and the fill
   *   made a quiet status line look like the pane's primary button. So the hint became the control:
   *   plain text, no background. Asserted off the computed `background-color`, because a class name
   *   proves nothing about what a stylesheet paints.
   * - **Beside the text, not against the far edge.** `ml-auto` put the interrupt an inch of empty
   *   grey away from the verb it interrupts on any wide window. Measured as gaps rather than
   *   positions, in three parts, because `ml-auto` on any member of the tail breaks a different one:
   *   the visible phrase must end about one `gap-2` before the button starts; the tail must be
   *   *contiguous*, so no free space opens up between the button, the separator and the seconds; and
   *   real slack must be left over to the row's right edge. Each was falsified -- `ml-auto` on the
   *   button fails the first and the third, and `ml-auto` on the seconds, where it used to live,
   *   fails the second and the third. Neither breaks all three, which is why all three are here.
   *
   * Wide on purpose, and `session-agent-working` rather than the thinking scenario, because a short
   * phrase on a wide pane is the arrangement that has room to get this wrong.
   *
   * The accessible name is asserted apart from the text for the same reason they differ: "esc to
   * interrupt" read aloud names a key, which is not what the control does.
   */
  test("offers the interrupt as the esc hint itself, next to the text rather than in the corner", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await gotoScenario(page, "session-agent-working");

    const strip = page.getByTestId("agent-activity");
    await expect(strip).toBeVisible();

    const stop = strip.getByRole("button", { name: /stop/i });
    await expect(stop).toHaveText("esc to interrupt");
    // No second control saying the same thing.
    await expect(strip.getByRole("button")).toHaveCount(1);
    // The separator, which the tail measurement below cannot see: it spans from the button to the
    // seconds and a missing `·` between them would not change either edge.
    await expect(strip).toContainText("·");

    /*
     * The accessible name *starts with the visible text*, which is WCAG 2.5.3 and not a stylistic
     * preference: a speech-input user says the words on screen, so a name of "Stop the agent" alone
     * would leave this control unsayable. The action follows, because "esc to interrupt" on its own
     * tells a screen-reader user which key to press and never what the control does.
     *
     * Read off the computed accessible name rather than off `aria-label`, so composing it some other
     * way in the future still satisfies this.
     */
    const name = await stop.evaluate((el) => el.ariaLabel ?? el.textContent ?? "");
    expect(name.toLowerCase().startsWith("esc to interrupt")).toBe(true);
    expect(name.toLowerCase()).toContain("stop the agent");

    // Plain text: whatever paints the row paints this, and nothing else.
    const buttonFill = await stop.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(buttonFill).toBe("rgba(0, 0, 0, 0)");

    const geometry = await strip.evaluate((el) => {
      const button = el.querySelector("button")!;
      // The element before the button is the visible phrase in either shape the row takes: the
      // truncated live region when there is no thought, the thought's own span when there is. The
      // last child is the seconds, which stay at the end of the tail.
      const phrase = button.previousElementSibling!;
      const row = el.getBoundingClientRect();
      const buttonBox = button.getBoundingClientRect();
      const secondsBox = el.lastElementChild!.getBoundingClientRect();
      return {
        afterPhrase: buttonBox.left - phrase.getBoundingClientRect().right,
        tail: secondsBox.right - buttonBox.left,
        slack: row.right - secondsBox.right,
        rowWidth: row.width,
      };
    });
    // One `gap-2` is 8px, so the window is one gap wide either way: the upper bound rules out a
    // second gap's worth of free space, and the lower bound rules out the button *overlapping* the
    // phrase, which a bare `toBeLessThan` would have accepted at any negative value.
    expect(geometry.afterPhrase).toBeGreaterThanOrEqual(0);
    expect(geometry.afterPhrase).toBeLessThan(16);
    // `esc to interrupt · 12s` is a short phrase, so a tail spanning a third of the row means free
    // space opened up inside it.
    expect(geometry.tail).toBeLessThan(geometry.rowWidth / 3);
    expect(geometry.slack).toBeGreaterThan(geometry.rowWidth / 3);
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
    /*
      Short on purpose: at the default height this transcript does not fill the box, so the
      visible-band assertion below would hold because nothing could be out of view.

      **Re-calibrated from 420, and the precondition below is what caught it.** The markdown
      typographic theme (`9ccd4356`) tightened the transcript enough that it no longer overflowed 420
      px, so `scrollHeight - clientHeight` was 0 and the case failed on its own precondition rather
      than on its claim — which is the precondition doing exactly its job. A height, not a `toPass`
      loop: the number is a property of this fixture and should be re-derived when the fixture
      changes, not searched for at runtime.
    */
    await page.setViewportSize({ width: 900, height: 320 });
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

    /*
     * Polled, because the claim is that the row *ends up* on screen and the scroll that puts it
     * there is not synchronous with the row appearing: assistant-ui scrolls from a
     * `MutationObserver` callback, and a windowed transcript is still mounting rows behind it. A
     * one-shot read of these boxes measured whichever frame the assertion happened to land on, and
     * failed by a few pixels roughly one run in ten - which is a flaky test, not a moving target.
     * Nothing is weakened: the same inequalities have to hold, just not on the first frame.
     */
    await expect(async () => {
      const band = (await strip.boundingBox())!;
      const viewportBox = (await viewport.boundingBox())!;
      expect(band.y).toBeGreaterThanOrEqual(viewportBox.y - 1);
      expect(band.y + band.height).toBeLessThanOrEqual(viewportBox.y + viewportBox.height + 1);
    }).toPass();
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

    // Polled for the same reason as the case above: the scroll follows the mutation, so the first
    // frame after the row appears is not the frame it has been followed on.
    await expect(async () => {
      const band = (await strip.boundingBox())!;
      const viewportBox = (await viewport.boundingBox())!;
      expect(band.y).toBeGreaterThanOrEqual(viewportBox.y - 1);
      expect(band.y + band.height).toBeLessThanOrEqual(viewportBox.y + viewportBox.height + 1);

      // Scrolled to the end rather than merely near it, which is what "followed" means.
      expect(
        await viewport.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop),
      ).toBeLessThan(2);
    }).toPass();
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
