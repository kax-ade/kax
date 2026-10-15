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

test.describe("the composer is as wide as the chat, with classic scrollbars", () => {
  /*
    **Not on macOS, by name rather than by a runtime check.** Chromium on macOS draws overlay bars
    whatever the flag says (the system's "show scroll bars" setting decides, and its default is
    overlay), so the premise above can never be made true there and every case failed on a Mac
    while passing on Linux CI. Gated on the platform, not on measuring the bar: a runtime skip would
    also skip on a Linux run whose bar had genuinely vanished, which is exactly what the premise
    assertion exists to catch. The Windows and Linux bars this file is about are still covered.
  */
  test.skip(process.platform === "darwin", "macOS Chromium draws overlay scrollbars; the classic-bar premise cannot hold");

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
    await expect.poll(gutter, { message: "shortened, the transcript draws a bar" }).toBeGreaterThan(0);
    await assertEveryPane(page, { panes: 1, mode: "wide" });

    await page.setViewportSize({ width: 1600, height: 6000 });
    await expect.poll(gutter, { message: "grown again, the bar goes" }).toBe(0);
    await assertEveryPane(page, { panes: 1, mode: "wide" });
  });
});
