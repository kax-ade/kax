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
    **The bar arriving and leaving after mount**, which is what the observer is for: every case above
    loads with the bar already there, so an initial measurement alone would pass them all. A window
    tall enough to hold the whole conversation has no bar; shortening it makes one. The gutter has
    to follow both ways, and the edges with it. (Raised by the independent review.)
  */
  test("the dock follows the scrollbar as it appears and goes", async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 6000 });
    await gotoScenario(page, "session-summary-card-wide");
    const viewport = page.locator("[data-transcript-viewport]").first();
    const gutter = () => viewport.evaluate((node) => (node as HTMLElement).offsetWidth - (node as HTMLElement).clientWidth);
    expect(await gutter(), "a window this tall holds the conversation without a bar").toBe(0);
    await assertEveryPane(page, { panes: 1, mode: "wide" });

    await page.setViewportSize({ width: 1600, height: 700 });
    if (process.platform === "darwin") {
      // Give the bar a moment to arrive before reading "none" as the machine's overlay setting.
      await page.waitForTimeout(500);
      test.skip((await gutter()) === 0, MAC_OVERLAY);
    }
    await expect.poll(gutter, { message: "shortened, the transcript draws a bar" }).toBeGreaterThan(0);
    await assertEveryPane(page, { panes: 1, mode: "wide" });

    await page.setViewportSize({ width: 1600, height: 6000 });
    await expect.poll(gutter, { message: "grown again, the bar goes" }).toBe(0);
    await assertEveryPane(page, { panes: 1, mode: "wide" });
  });
});
