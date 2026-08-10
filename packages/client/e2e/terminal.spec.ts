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
   * Asserted on the **text** colour rather than the background, and measured rather than assumed:
   * xterm's stock foreground is near-white, so a terminal that ignored `--foreground` would be
   * white-on-white in light mode - unreadable, and a defect no logic test can see. (The background is
   * set too; xterm 6 leaves `.xterm-viewport` transparent in practice and the pane's own
   * `bg-background` shows through, which is why it is the foreground that is worth asserting.)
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
});

test.describe("the chat | terminal | diff switch", () => {
  test("offers all three, marks where the reader is, and says the terminal leads", async ({ page }) => {
    await gotoScenario(page, "session-views-terminal");

    const views = page.getByRole("group", { name: "session views" });
    await expect(views.getByRole("button")).toHaveText(["Chat", "Terminal", "Diff"]);
    await expect(views.getByRole("button", { name: "Chat" })).toHaveAttribute("aria-current", "page");
    // §7.2 R1: PTY events are turn-granular, so this view lags the terminal and has to say so.
    await expect(page.getByLabel("turn granularity")).toContainText("a whole turn at a time");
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
    await expect(dialog).toContainText("Approvals move into the terminal");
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
});
