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
  for (const { scenario, width } of [
    { scenario: "session-summary-card-wide", width: 1600 },
    { scenario: "session-queued-messages", width: 1600 },
    { scenario: "session-summary-card-narrow", width: 760 },
  ] as const) {
    test(`${scenario} at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await gotoScenario(page, scenario);
      const gutter = await page
        .locator("[data-transcript-viewport]")
        .first()
        .evaluate((node) => (node as HTMLElement).offsetWidth - (node as HTMLElement).clientWidth);
      expect(gutter, "the transcript draws a scrollbar that takes width").toBeGreaterThan(0);
      await assertEveryPane(page);
    });
  }
});
