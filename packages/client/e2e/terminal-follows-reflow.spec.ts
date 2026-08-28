import { expect, test } from "./_fixtures.js";
import type { Page } from "@playwright/test";
import { gotoScenario } from "./_ready";

/**
 * **The terminal keeps matching its pane when the *renderer* reflows underneath it.**
 *
 * `TerminalView`'s two size effects each pair two boxes that are not the same box: the pane
 * (`frame.clientWidth/Height`, `frame`'s own border box) and `sink.naturalSize()`, which xterm
 * answers with `term.element.offsetWidth/offsetHeight` - an element two levels *inside* `frame`. Both
 * used to observe only `frame`, and a `ResizeObserver` cannot see a change to a box it does not
 * observe: a box does not resize because something inside it did. So the renderer's box could move
 * with nothing firing, and the arithmetic went on dividing by a pixel size that was no longer true.
 * That is #498's shape, one component over - see `transcript-follows-reflow.spec.ts`.
 *
 * **Posed with a stylesheet, and measured to make sure it really is the descendant that moved.**
 * What moves that box in production is xterm re-measuring its cell - a second mono family reaching
 * `applyTheme`, or a glyph metric changing under it - which mutates no DOM and is a coin toss to
 * race. A rule in `<head>` reproduces the *shape* deterministically, and the cases below assert the
 * shape rather than assume it: `.xterm` has to have grown **and** `frame` has to have stayed
 * exactly where it was, or the case would be green for the reason the bug does not apply. (Measured
 * on this scenario: `.xterm` 1274x672 -> 1308x706 with `frame` unmoved at 1280x686, and against the
 * unfixed view the grid stayed at 177x42 - a screen 28px wider than the pane it is drawn in.)
 *
 * The two cases are the two effects, and they are not the same claim: one *fits* the grid and tells
 * the daemon, the other *scales* a picture of somebody else's grid and tells nobody. A pane only
 * ever runs one of them, chosen by the turn lease, so a fix that reached only the first would leave
 * every watching viewer with a clipped screen.
 */
test.describe("a terminal whose renderer reflows", () => {
  /** Every box the two effects read, plus what the view did about them. */
  async function geometry(page: Page): Promise<{
    frameW: number;
    frameH: number;
    naturalW: number;
    naturalH: number;
    cols: number;
    rows: number;
    scale: number;
  }> {
    return await page.evaluate(() => {
      const frame = document.querySelector("[data-terminal-scale]") as HTMLElement;
      // The element xterm reports as `naturalSize()`, read exactly as the sink reads it.
      const rendered = document.querySelector(".xterm") as HTMLElement;
      return {
        frameW: frame.clientWidth,
        frameH: frame.clientHeight,
        naturalW: rendered.offsetWidth,
        naturalH: rendered.offsetHeight,
        cols: Number(frame.getAttribute("data-terminal-cols")),
        rows: Number(frame.getAttribute("data-terminal-rows")),
        scale: Number(frame.getAttribute("data-terminal-scale")),
      };
    });
  }

  /** Every `pty.resize` this view has put on the wire, which is the only place the traffic is visible. */
  async function resizes(page: Page): Promise<{ cols?: number; rows?: number }[]> {
    return await page.evaluate(() =>
      (window.__cadreScenario?.sent ?? [])
        .filter((command) => (command as { type?: string }).type === "pty.resize")
        .map((command) => ({
          cols: (command as { cols?: number }).cols,
          rows: (command as { rows?: number }).rows,
        })));
  }

  /**
   * Wait until the grid has stopped moving, and prove it stopped rather than assuming it.
   *
   * The fitting effect now observes the element its own `sink.resize` re-renders, so a pass can wake
   * the next one - and it converges rather than oscillating only because `naturalSize / grid` is
   * monotone in the grid (the argument is in `TerminalView.tsx`; measured, the worst case is three
   * further resizes). A single poll on "the grid moved" would sample a run that was still in flight,
   * and would say nothing at all about a run that never stops. This is the fence for both: the last
   * `pty.resize` names the grid on screen, and no further one arrives.
   */
  async function settled(page: Page): Promise<{ cols?: number; rows?: number }[]> {
    await expect(async () => {
      const before = await resizes(page);
      await page.waitForTimeout(400);
      expect(await resizes(page)).toEqual(before);
    }).toPass();
    return await resizes(page);
  }

  /**
   * Grow the renderer's own box and nothing else.
   *
   * Padding rather than a font rule, because xterm sizes its rows and its screen with inline styles
   * computed from the cell it measured - so `font-size` on them is overridden and changes no box at
   * all (measured). `.xterm` itself is auto-sized, which is what makes it the one element a
   * stylesheet can move. `!important` because xterm's own sheet sets padding on it.
   */
  async function growTheRenderer(page: Page): Promise<void> {
    await page.addStyleTag({ content: ".xterm { padding: 17px !important; }" });
  }

  test("re-fits the grid to the pane, rather than dividing by a stale cell", async ({ page }) => {
    await gotoScenario(page, "session-terminal");
    const frame = page.locator("[data-terminal-scale]");
    // The pane is 1280 wide, so the fit has run once the grid is off the snapshot's 80.
    await expect
      .poll(async () => Number(await frame.getAttribute("data-terminal-cols")), { timeout: 10_000 })
      .toBeGreaterThan(80);
    await settled(page);
    const before = await geometry(page);
    expect(before.scale).toBe(1);

    await growTheRenderer(page);

    // The precondition, asserted: the descendant moved and the pane did not. Without this the case
    // could pass by resizing the whole pane, which both the old code and the new one handle.
    await expect.poll(async () => (await geometry(page)).naturalW).toBeGreaterThan(before.naturalW);
    const grown = await geometry(page);
    expect(grown.naturalH).toBeGreaterThan(before.naturalH);
    expect({ w: grown.frameW, h: grown.frameH }).toEqual({ w: before.frameW, h: before.frameH });

    // A wider cell holds fewer columns in the same pane, and a taller one fewer rows. The grid
    // shrinks; against the unfixed view it does not move at all. Read after the traffic has stopped,
    // so every number below describes one settled state rather than three passes of a run in flight.
    await expect.poll(async () => (await geometry(page)).cols).toBeLessThan(before.cols);
    const sent = await settled(page);
    const after = await geometry(page);
    expect(after.rows).toBeLessThan(before.rows);

    // ...and the point of doing it: the screen is inside the pane again. It is drawn at 1:1 here,
    // so this is the grid fitting rather than a transform hiding the overflow.
    expect(after.scale).toBe(1);
    expect(after.naturalW).toBeLessThanOrEqual(after.frameW);
    expect(after.naturalH).toBeLessThanOrEqual(after.frameH);

    // xterm really re-gridded, rather than the attribute alone moving.
    await expect(page.locator(".xterm-rows > div")).toHaveCount(after.rows);
    // And the daemon was told, which is what makes the child redraw at the width it is shown at.
    expect(sent.at(-1)).toEqual({ cols: after.cols, rows: after.rows });
  });

  test("re-letterboxes a screen it may not resize, rather than letting it spill out of the pane", async ({ page }) => {
    await gotoScenario(page, "session-terminal");
    const frame = page.locator("[data-terminal-scale]");
    await expect
      .poll(async () => Number(await frame.getAttribute("data-terminal-cols")), { timeout: 10_000 })
      .toBeGreaterThan(80);
    await settled(page);
    // The driving pane's pin, asserted *before* the lease moves: without it the "no longer 1" below
    // could be satisfied by a scale that was never 1, and by a missing attribute reading as 0.
    const driving = await geometry(page);
    expect(driving.scale).toBe(1);

    /*
      Hand the keyboard to somebody else, which is what puts this pane on the letterbox path:
      `canDriveSize` is the turn lease, so from here the view may not reflow the terminal and must
      scale a picture of the grid the holder chose. There is no scenario in the registry for that -
      the terminal ones all leave the lease free - and one event is a smaller thing to add than a
      scenario that exists only to be observed from.
    */
    await page.evaluate(() => {
      window.__cadreScenario!.emit({
        type: "turn",
        sessionId: "session-pty",
        holder: { userId: "u-dana", name: "Dana" },
        expiresAt: "2026-06-09T00:01:00.000Z",
      });
    });
    // The pin to 1 is the driver's; a viewer measures, so a scale that is no longer exactly 1 is how
    // this pane says it has taken the other path. Bounded on both sides, because `Number(null)` is 0
    // and an attribute that vanished would otherwise read as a successful switch.
    await expect.poll(async () => (await geometry(page)).scale).not.toBe(1);
    const sentWhileDriving = await resizes(page);
    const before = await geometry(page);
    expect(before.scale).toBeGreaterThan(0);

    await growTheRenderer(page);

    await expect.poll(async () => (await geometry(page)).naturalW).toBeGreaterThan(before.naturalW);
    const grown = await geometry(page);
    expect({ w: grown.frameW, h: grown.frameH }).toEqual({ w: before.frameW, h: before.frameH });
    // The grid is untouched: a viewer does not resize, so this really is the letterbox and not the
    // fit having quietly cleaned up after it. Said twice - the grid on screen, and the wire, because
    // a `pty.resize` from a viewer is the thing the daemon would refuse.
    expect({ cols: grown.cols, rows: grown.rows }).toEqual({ cols: before.cols, rows: before.rows });
    expect(await settled(page)).toEqual(sentWhileDriving);

    // Scaled down to fit, where the unfixed view keeps the scale it computed for the smaller box and
    // paints a terminal wider than the pane - and a clipped terminal hides the line the agent is
    // asking its question on.
    await expect.poll(async () => (await geometry(page)).scale).toBeLessThan(before.scale);

    // Said as pixels on the glass, which is the reason anybody cares. `boundingBox` is the *painted*
    // box, so unlike `offsetWidth` above it carries the transform the letterbox is made of.
    await expect(async () => {
      const painted = (await page.locator(".xterm").boundingBox())!;
      const pane = (await frame.boundingBox())!;
      expect(painted.width).toBeLessThanOrEqual(pane.width + 1);
      expect(painted.height).toBeLessThanOrEqual(pane.height + 1);
    }).toPass();
  });
});
