/**
 * The terminal view, driven in a real browser.
 *
 * The unit tests replace the renderer, so nothing below this file's level has ever run xterm - and a
 * screenshot of a plausible-looking terminal is not evidence that it is wired to anything. What makes
 * these worth having is the round trip: bytes emitted by the mock transport must appear as text on
 * screen, and a keystroke typed into that screen must come back out as a `pty.input` command.
 */
import { expect, test } from "./_fixtures.js";
import type { Page } from "@playwright/test";
import { gotoScenario } from "./_ready";

/** Commands the page handed to the transport, which is the only place a keystroke can be seen. */
async function sent(page: Page): Promise<{ type?: string; dataB64?: string }[]> {
  return page.evaluate(() => (window.__cadreScenario?.sent ?? []) as { type?: string; dataB64?: string }[]);
}

test.describe("a session running in a terminal", () => {
  test("renders the daemon's bytes, snapshot and deltas alike", async ({ page }) => {
    await gotoScenario(page, "session-terminal");

    const rows = page.locator(".xterm-rows");
    await expect(rows).toHaveCount(1);
    // From the snapshot...
    await expect(rows).toContainText("run the transport tests");
    // ...and from the `pty.output` frames behind it, which is the half a snapshot-only path would
    // render identically to nothing.
    await expect(rows).toContainText("42 passed");
    await expect(rows).toContainText("All three suites are green.");
  });

  test("subscribes to the byte channel, separately from the transcript", async ({ page }) => {
    await gotoScenario(page, "session-terminal");
    const types = (await sent(page)).map((command) => command.type);
    expect(types).toContain("pty.attach");
    // Both: a terminal tab still needs the session's own events to know what it is looking at.
    expect(types).toContain("session.attach");
  });

  /**
   * **This test replaced one that asserted the opposite, and the reversal is the feature.**
   *
   * It used to read "keeps the binding's screen at its own size and fits it into the pane (§7.3)":
   * the grid stayed at the snapshot's 80x24 in a 1280-wide pane, and a CSS transform scaled a
   * picture of it. That was the design - size was a property of the binding, and changing it cost a
   * T1 restart of the agent - and in use it meant a TUI laid out for 80 columns sat magnified in
   * the middle of a wide pane with no cure short of killing the process. `pty.resize` inverts it
   * for the view that may write: it measures the pane, tells the daemon, and draws at 1:1.
   */
  test("fits the terminal to the pane it is in, at 1:1", async ({ page }) => {
    await gotoScenario(page, "session-terminal");

    const frame = page.locator("[data-terminal-scale]");
    // Wider than the 80 columns the snapshot named, because the pane is 1280 px wide. A number
    // still at 80 means the fit never ran; a number pulled out of the air cannot land here.
    await expect
      .poll(async () => Number(await frame.getAttribute("data-terminal-cols")), { timeout: 10_000 })
      .toBeGreaterThan(80);
    // xterm really re-gridded, rather than the attribute alone moving.
    const grid = Number(await frame.getAttribute("data-terminal-rows"));
    await expect(page.locator(".xterm-rows > div")).toHaveCount(grid);

    // Inside the frame, and not scaled: the grid *is* the pane, so magnifying it would blur every
    // glyph to reclaim the fraction of a cell that flooring left over.
    const screen = await page.locator(".xterm-screen").boundingBox();
    const outer = await frame.boundingBox();
    expect(screen).not.toBeNull();
    expect(outer).not.toBeNull();
    expect(screen!.width).toBeLessThanOrEqual(outer!.width + 1);
    expect(screen!.height).toBeLessThanOrEqual(outer!.height + 1);
    expect(Number(await frame.getAttribute("data-terminal-scale"))).toBe(1);

    // And the daemon was told, which is what makes the child redraw at the width it is shown at.
    const resizes = (await sent(page)).filter((command) => command.type === "pty.resize");
    expect(resizes.length).toBeGreaterThan(0);
  });

  test("sends what the user types as pty.input, and echoes nothing itself (§7.2 R2)", async ({ page }) => {
    await gotoScenario(page, "session-terminal");
    const rows = page.locator(".xterm-rows");
    const before = await rows.textContent();

    await page.locator(".xterm-helper-textarea").focus();
    await page.keyboard.type("ls");
    await page.keyboard.press("Enter");

    const keystrokes = (await sent(page)).filter((command) => command.type === "pty.input");
    // base64 of "l", "s" and CR: raw bytes, not a string the daemon would have to interpret.
    expect(keystrokes.map((command) => command.dataB64)).toEqual(["bA==", "cw==", "DQ=="]);
    // Nothing new on screen: the PTY echoes and the tail writes the turn. A local echo would draw
    // input that the daemon's lease check may have refused.
    expect(await rows.textContent()).toBe(before);
  });

  /**
   * A snapshot replaces the screen in the *real* renderer, which the unit tests cannot show.
   *
   * A `pty.snapshot` is a byte prefix that reproduces a screen, not a delta, so it has to land on a
   * cleared terminal. The hazard is ordering: xterm's `write()` is asynchronous - it buffers and parses
   * on its own schedule - while `reset()` takes effect immediately, so a bare reset clears the screen
   * *before* bytes still in the parser are applied to it, and the tail of the old stream ends up on top
   * of the new snapshot. The sink therefore resets by writing RIS into the byte stream, and this is the
   * test that the reset actually happens and happens in order.
   */
  test("replaces the screen when a fresh snapshot arrives, rather than appending to it", async ({ page }) => {
    await gotoScenario(page, "session-terminal");
    const rows = page.locator(".xterm-rows");
    await expect(rows).toContainText("42 passed");

    await page.evaluate(() => {
      window.__cadreScenario!.emit({
        type: "pty.snapshot",
        sessionId: "session-pty",
        cols: 80,
        rows: 24,
        seq: 9,
        dataB64: btoa("a completely different screen\r\n"),
        truncated: false,
      });
    });

    await expect(rows).toContainText("a completely different screen");
    // The old screen is gone, not scrolled off: `scrollback: 0`, and the reset went through the parser.
    await expect(rows).not.toContainText("42 passed");
  });

  test("marks the terminal as the pane's typing target", async ({ page }) => {
    // `workbench/panes.tsx` focuses this attribute when a tab is activated; without it, activating a
    // terminal tab and typing sends the keystrokes nowhere.
    await gotoScenario(page, "session-terminal");
    const target = page.locator("[data-cadre-terminal]");
    await expect(target).toHaveCount(1);
    expect(await target.evaluate((node) => node.tagName)).toBe("TEXTAREA");
  });

  test("names the daemon's refusal instead of dropping a keystroke silently", async ({ page }) => {
    await gotoScenario(page, "session-terminal-refused");
    const alert = page.getByRole("alert", { name: "not sent" });
    await expect(alert).toContainText("Dana holds the turn");
    await alert.getByRole("button", { name: "Dismiss" }).click();
    await expect(alert).toHaveCount(0);
  });

  /**
   * The palette is the app's, not xterm's.
   *
   * Asserted on the **text** colour, and measured rather than assumed: xterm's stock foreground is
   * near-white, so a terminal that ignored `--foreground` would be white-on-white in light mode -
   * unreadable, and a defect no logic test can see.
   */
  test("takes its text colour from the app, so a light theme is not white-on-white", async ({ page }) => {
    await gotoScenario(page, "session-terminal-light");
    const light = await page.locator(".xterm-rows").evaluate((node) => getComputedStyle(node).color);
    const lightChannels = light.match(/\d+/g)?.map(Number) ?? [255, 255, 255];
    expect(Math.max(...lightChannels.slice(0, 3))).toBeLessThan(80);

    await gotoScenario(page, "session-terminal");
    const dark = await page.locator(".xterm-rows").evaluate((node) => getComputedStyle(node).color);
    const darkChannels = dark.match(/\d+/g)?.map(Number) ?? [0, 0, 0];
    expect(Math.min(...darkChannels.slice(0, 3))).toBeGreaterThan(180);
  });

  /**
   * And the **background**, which this file previously said was inert. It is not.
   *
   * The claim here used to be that xterm 6 leaves the viewport transparent and the pane's own
   * `bg-background` shows through - so `theme.background` was passed and nothing asserted it. Measured
   * in this browser, that is wrong twice over: xterm 6 paints the screen on `.xterm-scrollable-element`
   * (a VS Code scrollable widget) and writes the theme background there as an inline style, which
   * computes to exactly the app's `--background` in both themes. The setting is live.
   *
   * The thing that misled the earlier reading is asserted too: `.xterm-viewport` survives as a
   * vestigial element with `background-color: #000` from `xterm.css`, so it measures black under a
   * light theme - and would be a black rectangle if it were ever on top. It is not; the scrollable
   * element follows it in the DOM at the same size. Both halves are here so that neither can be
   * re-derived incorrectly from the other.
   *
   * This is the assertion that fails if `themeFromDocument()` stops sending `background`: the light
   * theme's screen goes to xterm's stock black behind unchanged dark text.
   */
  test("paints the app's background under the screen, in both themes", async ({ page }) => {
    for (const [scenario, expected] of [
      ["session-terminal-light", "rgb(255, 255, 255)"],
      ["session-terminal", "rgb(10, 12, 17)"],
    ] as const) {
      await gotoScenario(page, scenario);
      await expect(page.locator(".xterm-rows")).toContainText("42 passed");
      const measured = await page.evaluate(() => {
        const themed = document.querySelector(".xterm-scrollable-element") as HTMLElement;
        const vestigial = document.querySelector(".xterm-viewport") as HTMLElement;
        const box = themed.getBoundingClientRect();
        // The middle of the screen, and a point near each corner of it: a viewport peeking out along
        // one edge would pass a single centre probe.
        const probes: [number, number][] = [
          [box.left + box.width / 2, box.top + box.height / 2],
          [box.left + 2, box.top + 2],
          [box.right - 2, box.bottom - 2],
        ];
        return {
          painted: getComputedStyle(themed).backgroundColor,
          // The app's own variable, so this compares the terminal against the theme rather than
          // against a colour hard-coded in a test.
          theme: getComputedStyle(document.documentElement).getPropertyValue("--background").trim(),
          vestigial: getComputedStyle(vestigial).backgroundColor,
          // Which element is actually on top at each probe - a hit test, not an inference from DOM
          // order. The black one must be under the themed one everywhere it overlaps.
          onTop: probes.map(([x, y]) => {
            const hit = document.elementFromPoint(x, y);
            return hit === null ? "none" : `${hit.className}`;
          }),
          // ...and the themed surface must cover it, not merely sit above part of it.
          covers: (() => {
            const under = vestigial.getBoundingClientRect();
            return box.left <= under.left && box.top <= under.top
              && box.right >= under.right && box.bottom >= under.bottom;
          })(),
        };
      });
      expect(measured.painted, `${scenario}: xterm ignored theme.background`).toBe(expected);
      expect(measured.theme).toBe(expected === "rgb(255, 255, 255)" ? "#ffffff" : "#0a0c11");
      // xterm.css's leftover, named so a future reader does not mistake it for the painted surface.
      expect(measured.vestigial).toBe("rgb(0, 0, 0)");
      // Nothing hit-tests to the black element, at the centre or at either far corner - and each
      // probe hit *something*, so an empty result cannot pass as "not the viewport".
      expect(measured.onTop).toHaveLength(3);
      expect(measured.onTop.filter((className) => className === "none")).toEqual([]);
      expect(measured.onTop.filter((className) => className.includes("xterm-viewport"))).toEqual([]);
      expect(measured.covers, `${scenario}: the themed surface does not cover the black one`).toBe(true);
    }
  });
});

/**
 * §7.2 R1's live half, in a real browser: is the terminal working *right now*?
 *
 * The unit tests drive the store; these drive the **wire**. A `pty.activity` frame goes through the
 * mock transport, so it travels `engine.onEvent` -> the store -> this render. The frame is *broadcast*
 * by the daemon rather than fanned out to byte subscribers, which is what lets a chat view show this
 * without a `pty.attach` - and the last test here is the one that would fail if a client ever tried to
 * derive it from the byte stream instead. The real socket, including protocol decode, is driven in
 * `app-boot.spec.ts`.
 */
test.describe("whether the terminal is working right now", () => {
  const SESSION = "session-pty";

  async function reportActivity(page: Page, idle: boolean): Promise<void> {
    await page.evaluate(
      ([sessionId, isIdle]) => {
        window.__cadreScenario!.emit({ type: "pty.activity", sessionId: sessionId as string, idle: isIdle as boolean });
      },
      [SESSION, idle] as const,
    );
  }

  test("shows no light for a terminal that has never reported", async ({ page }) => {
    // The third state, and a requirement rather than a fallback: a daemon that does not send the signal
    // must not leave every terminal looking busy for as long as the window is open.
    await gotoScenario(page, "session-views-terminal");
    await expect(page.getByLabel("transcript granularity")).toContainText("only when a whole block finishes");
    await expect(page.getByLabel("terminal activity")).toHaveCount(0);
  });

  test("lights up when bytes start, and goes out when they stop", async ({ page }) => {
    await gotoScenario(page, "session-views-terminal");

    await reportActivity(page, false);
    const light = page.getByLabel("terminal activity");
    await expect(light).toHaveAttribute("data-pty-activity", "busy");
    await expect(light).toContainText("Working now");

    await reportActivity(page, true);
    await expect(light).toHaveAttribute("data-pty-activity", "idle");
    await expect(light).toContainText("Idle");
  });

  test("does not subscribe to the byte stream to find out", async ({ page }) => {
    // The whole reason the daemon reports edges: a chat view that attached to the PTY would carry a
    // TUI's every redraw across the wire and throw all of it away to render one dot.
    await gotoScenario(page, "session-views-terminal");
    await reportActivity(page, false);
    await expect(page.getByLabel("terminal activity")).toHaveAttribute("data-pty-activity", "busy");

    expect((await sent(page)).map((command) => command.type)).not.toContain("pty.attach");
  });
});

test.describe("the chat | terminal | diff switch", () => {
  test("offers all three, marks where the reader is, and says the terminal leads", async ({ page }) => {
    await gotoScenario(page, "session-views-terminal");

    const views = page.getByRole("group", { name: "session views" });
    await expect(views.getByRole("button")).toHaveText(["Chat", "Terminal", "Diff"]);
    await expect(views.getByRole("button", { name: "Chat" })).toHaveAttribute("aria-current", "page");
    // §7.2 R1: this view trails the terminal by a block boundary plus the tail poll, and has to say so.
    await expect(page.getByLabel("transcript granularity")).toContainText("only when a whole block finishes");
  });

  test("marks the diff when that is the tab you are on", async ({ page }) => {
    await gotoScenario(page, "session-views-diff");
    const views = page.getByRole("group", { name: "session views" });
    await expect(views.getByRole("button", { name: "Diff" })).toHaveAttribute("aria-current", "page");
    await expect(views.getByRole("button", { name: "Chat" })).not.toHaveAttribute("aria-current", "page");
  });

  /**
   * **Entering PTY mode, as a view switch.**
   *
   * The two tests that lived here drove a consent dialog ("Run this agent in a terminal?") and its
   * size picker. Both are gone: two of the dialog's three stated consequences expired (a
   * `PreToolUse` hook restores Allow / Deny in CADRE, and `pty.resize` retires the fixed size), and
   * the third - a lossless restart - is information rather than a decision. What did **not** become
   * silent is the case that stops somebody else's process; `terminal-entry.spec.ts` drives that
   * against a real daemon.
   *
   * The daemon-side consent tier is untouched, and this is what asserts it: the switch sends
   * `acceptTier: "T1"`, and the daemon still computes the real tier and refuses anything above it.
   */
  test("switches straight into a terminal, sending the T1 rebind with no dialog", async ({ page }) => {
    await gotoScenario(page, "session-views-sdk");

    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.getByRole("group", { name: "session views" }).getByRole("button", { name: "Terminal" }).click();
    // Still no dialog, and no size to pick.
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("radiogroup", { name: "terminal size" })).toHaveCount(0);

    const after = await page.evaluate(
      () => (window.__cadreScenario?.sent ?? []) as { type?: string; acceptTier?: string; to?: Record<string, unknown> }[],
    );
    const rebind = after.find((command) => command.type === "session.rebind");
    // T1 is the client asserting the user asked for this; the daemon refuses anything costlier. No
    // `cols`/`rows`: the terminal fits the pane it opens in.
    expect(rebind).toMatchObject({ acceptTier: "T1", to: { mode: "pty" } });
    expect(rebind?.to).not.toHaveProperty("cols");
  });
});

/**
 * **There is no "change the terminal's size" surface any more.**
 *
 * A describe block lived here driving one: a "Size: 100 × 30…" button, a confirmation naming the
 * restart, four discrete presets with the current one marked and unconfirmable, and a check that
 * nothing in the dialog could be dragged. All of it followed from §7.3 making the size a property
 * of the binding, so changing it was the same T1 rebind entering PTY mode is. `pty.resize` removes
 * the premise, and the thing that check was guarding against - a continuous control that restarts
 * the agent per drag frame - cannot exist when a resize costs a `SIGWINCH`.
 *
 * What replaced it is the fit assertion at the top of this file, plus `TerminalView.test.tsx`'s
 * multi-viewer block, which pins whose pane wins when several people are watching one screen.
 */

/**
 * **The terminal used to be an absolute keyboard trap, and this is what proves it is not.**
 *
 * Measured before the fix, on this scenario and on `shell-terminal`: focus lands in the terminal on
 * load, and all twelve of `Tab`, `Shift+Tab`, `Escape`, `F6`, `Shift+F6`, `Ctrl+F6`, `Ctrl+Tab`,
 * `Ctrl+Shift+Tab`, `Alt+Tab`, `Alt+ArrowLeft`, `Ctrl+M` and `Escape`-then-`Tab` left
 * `document.activeElement` as `textarea.xterm-helper-textarea`. 12 / 12.
 *
 * These drive the app rather than reading the markup, because "the attribute is present" was never
 * the question - the question is whether a person can get out.
 */
test.describe("getting the keyboard back out of a terminal", () => {
  /** Where focus actually is, named the way a person would describe it. */
  const focusIsTerminal = (page: Page): Promise<boolean> =>
    page.evaluate(() => document.activeElement?.classList.contains("xterm-helper-textarea") === true);

  /** Every keystroke the page put on the wire, decoded - the only place a key reaching the PTY shows. */
  const keystrokes = async (page: Page): Promise<string[]> =>
    page.evaluate(() =>
      ((window.__cadreScenario?.sent ?? []) as { type?: string; dataB64?: string }[])
        .filter((command) => command.type === "pty.input")
        .map((command) => atob(command.dataB64 ?? "")),
    );

  for (const [name, scenario, hint] of [
    ["an agent terminal", "session-terminal", "terminal keyboard"],
    ["a plain shell", "shell-terminal", "terminal keyboard"],
  ] as const) {
    test(`${name} says how to leave, and Shift+F6 does it`, async ({ page }) => {
      await gotoScenario(page, scenario);
      // The trap's precondition: focus is *given* to the terminal, so a keyboard user is put here
      // without asking. That is deliberate (`TerminalView`) and is why an exit is not optional.
      await page.locator(".xterm-helper-textarea").first().focus();
      expect(await focusIsTerminal(page)).toBe(true);

      // Discoverable: the key is on screen, and it is the description of the element that has focus -
      // the hidden textarea - so a screen reader speaks it on arrival rather than leaving it to a
      // sighted glance.
      const note = page.getByLabel(hint);
      await expect(note).toContainText("Shift+F6");
      // Resolved the way a screen reader resolves it - by id, off the focused element - rather than
      // by asserting the attribute exists and hoping it points somewhere.
      const description = await page.evaluate(() => {
        const id = document.activeElement?.getAttribute("aria-describedby");
        return id === null || id === undefined ? null : document.getElementById(id)?.textContent ?? null;
      });
      expect(description).toContain("Shift+F6");

      // Tab still types, which is the trade this design is making: it is a *tab*, not a way out.
      await page.keyboard.press("Tab");
      expect(await focusIsTerminal(page)).toBe(true);

      await page.keyboard.press("Shift+F6");
      await expect(note).toHaveAttribute("data-tab-moves-focus", "true");
      await expect(note).toContainText("Tab moves focus out");

      // ...and now it does.
      await page.keyboard.press("Tab");
      expect(await focusIsTerminal(page)).toBe(false);
    });
  }

  /**
   * **Backwards is the direction that matters**, and it is why the escape is a toggle rather than a
   * jump to somewhere this code picked. Everything a reader of a terminal tab wants - the way back
   * to Chat, the view switch - is *before* the terminal in the document, so a "jump forwards past
   * the terminal" escape would put them somewhere they then have to `Shift+Tab` from, straight back
   * into the trap. Handing both directions to the browser lands them on a real control instead.
   */
  test("Shift+Tab leaves backwards too, onto a real control, and the escape is reversible", async ({ page }) => {
    await gotoScenario(page, "session-terminal");
    await page.locator(".xterm-helper-textarea").first().focus();
    await page.keyboard.press("Shift+F6");
    await page.keyboard.press("Shift+Tab");
    expect(await focusIsTerminal(page)).toBe(false);
    // Named, not merely "not the terminal": this is the pane's own switch, which is the thing a
    // keyboard user pressed Enter on to get here and could not get back to.
    await expect(page.getByRole("group", { name: "session views" }).getByRole("button", { name: "Terminal" }))
      .toBeFocused();

    // Back in, and turn it off: Tab has to be a tab again, or the terminal is broken in the other
    // direction.
    await page.locator(".xterm-helper-textarea").first().focus();
    await page.keyboard.press("Shift+F6");
    await expect(page.getByLabel("terminal keyboard")).toHaveAttribute("data-tab-moves-focus", "false");
    await page.keyboard.press("Tab");
    expect(await focusIsTerminal(page)).toBe(true);
  });

  /**
   * The other half of the trade, and the half a fix could silently break: a terminal that cannot
   * send Tab, Escape or Ctrl+C is not a terminal. `Shift+F6` itself must reach nothing.
   */
  test("Tab, Escape and Ctrl+C still reach the program; Shift+F6 does not", async ({ page }) => {
    await gotoScenario(page, "session-terminal");
    await page.locator(".xterm-helper-textarea").first().focus();

    await page.keyboard.press("Tab");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Control+c");
    await expect.poll(() => keystrokes(page)).toEqual(expect.arrayContaining(["\t", "\u001b", "\u0003"]));

    const before = (await keystrokes(page)).length;
    await page.keyboard.press("Shift+F6");
    await page.keyboard.press("Shift+F6");
    // Two presses, no bytes: the toggle is chrome, and `\x1b[17;2~` never goes to the child.
    expect((await keystrokes(page)).length).toBe(before);
  });

  /**
   * **Holding the key is one press, not many.**
   *
   * A toggle that flips per autorepeat makes whether Tab escapes depend on how long a finger stayed
   * down - which for a user who is already stuck and pressing harder is the worst possible
   * behaviour. Playwright's `press` never repeats, so the repeats are synthesised: the event xterm
   * listens for, with `repeat: true`, on the element that really has focus.
   */
  test("holding the escape key does not flip the mode back and forth", async ({ page }) => {
    await gotoScenario(page, "session-terminal");
    await page.locator(".xterm-helper-textarea").first().focus();

    await page.keyboard.press("Shift+F6");
    const note = page.getByLabel("terminal keyboard");
    await expect(note).toHaveAttribute("data-tab-moves-focus", "true");

    await page.evaluate(() => {
      const textarea = document.querySelector(".xterm-helper-textarea");
      for (let i = 0; i < 5; i += 1) {
        textarea?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "F6", shiftKey: true, repeat: true, bubbles: true, cancelable: true }),
        );
      }
    });

    // Five repeats is an odd number, so a per-repeat toggle would land on "false" here.
    await expect(note).toHaveAttribute("data-tab-moves-focus", "true");
  });
});
