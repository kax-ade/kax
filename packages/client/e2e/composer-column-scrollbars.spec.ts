/**
 * #1085 with real scrollbars: its own file because `launchOptions` is per worker.
 */
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";
import { assertEveryPane } from "./_composer-column.js";

/*
  **With real scrollbars.** Playwright's Chromium runs with `--hide-scrollbars`, so every case above
  sees overlay-width (zero) bars and could never notice the one that Windows and Linux draw inside the
  transcript's scroll box. Turning the flag off gives a classic bar, and the premise - that there *is*
  one, taking width - is asserted rather than assumed, or this would pass for the reason the cases
  above do. (Raised by the independent review, and measured: 11px, column 995 against card 1006.)
*/
test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

/*
  **macOS decides its own bars**, so on a Mac the premise is the machine's setting, not this file's.
  Chromium there follows System Settings → "Show scroll bars", and its default (automatic, with a
  trackpad) draws overlay bars that take no width whatever the flag says: every case failed on a Mac
  that way while passing on Linux CI. With "Always" set, the bar is classic and these cases run.

  So a zero-width bar **skips on macOS only** and still fails everywhere else. A platform-wide skip
  would throw away the Macs that can run this; a skip on any zero bar would also skip a Linux run whose
  bar had genuinely vanished, which is exactly what the premise assertion exists to catch.
*/
const MAC_OVERLAY = "macOS is drawing overlay scrollbars (System Settings → Show scroll bars); these cases need classic ones";

test.describe("the composer is as wide as the chat, with classic scrollbars", () => {
  for (const { scenario, width, mode } of [
    { scenario: "session-summary-card-wide", width: 1600, mode: "wide" },
    { scenario: "session-queued-messages", width: 1600, mode: "wide" },
    { scenario: "session-summary-card-narrow", width: 760, mode: "narrow" },
  ] as const) {
    test(`${scenario} at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await gotoScenario(page, scenario);
      const gutter = await page
        .locator("[data-transcript-viewport]")
        .first()
        .evaluate((node) => (node as HTMLElement).offsetWidth - (node as HTMLElement).clientWidth);
      test.skip(process.platform === "darwin" && gutter === 0, MAC_OVERLAY);
      expect(gutter, "the transcript draws a scrollbar that takes width").toBeGreaterThan(0);
      await assertEveryPane(page, { panes: 1, mode });
    });
  }

  /*
    Overflow changes after mount without changing the reserved gutter or the column edges.
    A tall window holds the conversation; shortening it draws a scrollbar into the existing space.
  */
  test("the dock reserves the same gutter before and after overflow", async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 6000 });
    await gotoScenario(page, "session-summary-card-wide");
    const viewport = page.locator("[data-transcript-viewport]").first();
    const gutter = () => viewport.evaluate((node) => (node as HTMLElement).offsetWidth - (node as HTMLElement).clientWidth);
    const overflows = () => viewport.evaluate((node) => node.scrollHeight > node.clientHeight);
    expect(await overflows(), "the tall window does not overflow").toBe(false);
    const reserved = await gutter();
    test.skip(process.platform === "darwin" && reserved === 0, MAC_OVERLAY);
    expect(reserved, "a short transcript already reserves the scrollbar space").toBeGreaterThan(0);
    await assertEveryPane(page, { panes: 1, mode: "wide" });

    await page.setViewportSize({ width: 1600, height: 700 });
    if (process.platform === "darwin") {
      // Give the bar a moment to arrive before reading "none" as the machine's overlay setting.
      await page.waitForTimeout(500);
      test.skip((await gutter()) === 0, MAC_OVERLAY);
    }
    await expect.poll(gutter, { message: "overflow uses the reserved space" }).toBe(reserved);
    await expect.poll(overflows, { message: "shortening the window actually causes overflow" }).toBe(true);
    await assertEveryPane(page, { panes: 1, mode: "wide" });

    await page.setViewportSize({ width: 1600, height: 6000 });
    await expect.poll(gutter, { message: "without overflow the gutter remains" }).toBe(reserved);
    await expect.poll(overflows, { message: "the tall window no longer overflows" }).toBe(false);
    await assertEveryPane(page, { panes: 1, mode: "wide" });
  });
});
