/**
 * The terminal view, driven in a real browser.
 *
 * The unit tests replace the renderer, so nothing below this file's level has ever run xterm - and a
 * screenshot of a plausible-looking terminal is not evidence that it is wired to anything. What makes
 * these worth having is the round trip: bytes emitted by the mock transport must appear as text on
 * screen, and a keystroke typed into that screen must come back out as a `pty.input` command.
 */
import { expect, test, type Page } from "@playwright/test";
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

  test("keeps the binding's screen at its own size and fits it into the pane (§7.3)", async ({ page }) => {
    await gotoScenario(page, "session-terminal");

    const frame = page.locator("[data-terminal-scale]");
    // The size came off the snapshot, not off the pane - the pane is 1280 wide.
    await expect(frame).toHaveAttribute("data-terminal-cols", "80");
    await expect(frame).toHaveAttribute("data-terminal-rows", "24");
    // 24 rows is what xterm is actually rendering, and it is the *binding's* 24 rather than however
    // many would fit: the pane is 800 px tall, which at this cell height is closer to fifty.
    await expect(page.locator(".xterm-rows > div")).toHaveCount(24);
    // No row exceeds 80 cells either. (xterm trims trailing blanks, so this is a ceiling, not an
    // equality - the point is that nothing reflowed to the pane's width.)
    const longest = await page.locator(".xterm-rows").evaluate((rows) =>
      Math.max(...[...rows.children].map((row) => row.textContent?.length ?? 0)));
    expect(longest).toBeLessThanOrEqual(80);

    // Fitted rather than clipped: the painted screen stays inside the frame it is centred in.
    const screen = await page.locator(".xterm-screen").boundingBox();
    const outer = await frame.boundingBox();
    expect(screen).not.toBeNull();
    expect(outer).not.toBeNull();
    expect(screen!.width).toBeLessThanOrEqual(outer!.width + 1);
    expect(screen!.height).toBeLessThanOrEqual(outer!.height + 1);
    // And it really was scaled to use the pane, rather than sitting at 1:1 in a corner.
    expect(Number(await frame.getAttribute("data-terminal-scale"))).toBeGreaterThan(1);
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

  test("asks before restarting the agent, and names what PTY mode gives up", async ({ page }) => {
    await gotoScenario(page, "session-enter-terminal");

    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Run this agent in a terminal?");
    await expect(dialog).toContainText("The agent process restarts");
    /*
      Pinned to "Approvals move into the terminal" until a `PreToolUse` hook brought the prompt back
      into CADRE (`adapter/src/pty/approval-hook.ts`). The dialog exists to name what a user cannot
      discover after consenting, so the assertion moved to the cost that replaced it: the gate
      refuses a call nobody answers, which stops an unattended session where it used to continue.
    */
    await expect(dialog).toContainText("wait for an Allow / Deny in CADRE");
    await expect(dialog).toContainText("refused if nobody answers");
    // Nothing sent yet: the rebind waits on the confirmation, which is what §7.1 requires.
    expect((await sent(page)).map((command) => command.type)).not.toContain("session.rebind");

    await dialog.getByRole("button", { name: "Restart in a terminal" }).click();

    const after = await page.evaluate(
      () => (window.__cadreScenario?.sent ?? []) as { type?: string; acceptTier?: string; to?: { mode?: string } }[],
    );
    const rebind = after.find((command) => command.type === "session.rebind");
    // T1 is the client asserting that it has told the user their agent restarts; more is refused.
    expect(rebind).toMatchObject({ acceptTier: "T1", to: { mode: "pty" } });
  });

  /**
   * The size, chosen in the dialog that already asks about the restart (§7.3).
   *
   * The size is a property of the binding being created and is fixed for its life, so the moment to
   * choose it is before that binding exists. What must not exist is anything continuous - a handle that
   * restarted the agent per drag frame - which is why the choice is a short list of named sizes.
   */
  test("takes the terminal's size in the same dialog, and sends it with the rebind", async ({ page }) => {
    await gotoScenario(page, "session-enter-terminal");

    const dialog = page.getByRole("dialog");
    const sizes = dialog.getByRole("radiogroup", { name: "terminal size" });
    // The protocol default is pre-selected, so ignoring this choice still yields a valid binding.
    await expect(sizes.getByRole("radio", { name: /80 × 24/ })).toHaveAttribute("aria-checked", "true");
    await expect(sizes.getByRole("radio")).toHaveCount(4);

    await sizes.getByRole("radio", { name: /120 × 36/ }).click();
    await dialog.getByRole("button", { name: "Restart in a terminal at 120 × 36" }).click();

    const after = await page.evaluate(
      () => (window.__cadreScenario?.sent ?? []) as { type?: string; acceptTier?: string; to?: Record<string, unknown> }[],
    );
    expect(after.find((command) => command.type === "session.rebind")).toMatchObject({
      acceptTier: "T1",
      to: { mode: "pty", cols: 120, rows: 36 },
    });
  });
});

/**
 * Changing the size of a terminal that is **already running** (§7.3, §4.1).
 *
 * Its own action and its own consent, because it is the same T1 rebind: the agent process is torn down
 * and the CLI comes back under a new pseudo-terminal. The current size comes off a `pty.snapshot` - the
 * only frame that carries one - which is why this scenario emits one.
 */
test.describe("changing a running terminal's size", () => {
  test("asks before restarting, marks the current size, and refuses to restart at it", async ({ page }) => {
    await gotoScenario(page, "session-terminal-size");

    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Restart the terminal at a different size?");
    await expect(dialog).toContainText("restarts the agent process");
    // The size the snapshot reported, marked and not confirmable: a rebind to it restarts for nothing.
    await expect(dialog.getByRole("radio", { name: /100 × 30/ })).toHaveAttribute("aria-checked", "true");
    await expect(dialog.getByRole("button", { name: "Restart at 100 × 30" })).toBeDisabled();
    expect((await sent(page)).map((command) => command.type)).not.toContain("session.rebind");

    await dialog.getByRole("radio", { name: /160 × 48/ }).click();
    await dialog.getByRole("button", { name: "Restart at 160 × 48" }).click();

    const after = await page.evaluate(
      () => (window.__cadreScenario?.sent ?? []) as { type?: string; acceptTier?: string; to?: Record<string, unknown> }[],
    );
    expect(after.find((command) => command.type === "session.rebind")).toMatchObject({
      acceptTier: "T1",
      to: { mode: "pty", cols: 160, rows: 48 },
    });
  });

  test("names the size on the button itself, so it reads as a size and not as a handle", async ({ page }) => {
    await gotoScenario(page, "session-terminal-size");
    await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("button", { name: "Size: 100 × 30…" })).toBeVisible();
  });

  /**
   * Nothing continuous, which §7.3 rules out: a control that tracked a drag would restart the agent
   * per frame.
   *
   * Asserted against the shapes a continuous control actually takes - a range input, a
   * `draggable` element, a resize-cursor handle, anything with `resize` in a class - rather than
   * against a marker attribute this codebase does not use, which is what an earlier version of this
   * did and could not have failed. The positive half is the discrete list: exactly four fixed
   * choices, each a radio.
   */
  test("offers discrete sizes and nothing that can be dragged", async ({ page }) => {
    await gotoScenario(page, "session-terminal-size");
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("radio")).toHaveCount(4);

    const continuous = await page.evaluate(() => {
      // Scoped to the two surfaces this change owns - the dialog and the view bar it opens from -
      // because the app at large is full of unrelated controls, and one of them (the composer) is
      // marked `resize-none`, which a substring match on class names would have flagged as its
      // opposite. Measured on `cursor` and on the real drag/slider affordances instead.
      const scopes = [
        document.querySelector("[role=dialog]"),
        document.querySelector("[role=group][aria-label='session views']")?.parentElement ?? null,
      ].filter((node): node is HTMLElement => node !== null);
      const suspects: string[] = [];
      for (const scope of scopes) {
        for (const node of [scope, ...scope.querySelectorAll<HTMLElement>("*")]) {
          const style = getComputedStyle(node);
          const dragable = node.getAttribute("draggable") === "true";
          const slider = node.getAttribute("role") === "slider"
            || (node instanceof HTMLInputElement && node.type === "range");
          if (dragable || slider || style.cursor.includes("resize") || style.resize !== "none") {
            suspects.push(`${node.tagName}.${node.className}`);
          }
        }
      }
      return suspects;
    });
    expect(continuous).toEqual([]);
  });
});
