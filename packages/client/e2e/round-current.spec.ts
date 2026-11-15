import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

test("manual scrolling to the bottom selects the last of three user messages", async ({ page }) => {
  await gotoScenario(page, "session-rounds");
  const viewport = page.locator("[data-transcript-viewport]");
  const dots = page.locator("[data-round-dot]");
  await expect(dots).toHaveCount(3);
  await expect(page.locator("[data-round]")).toHaveCount(3);
  // Leave the end first, then use the reader's wheel/scroll path. Clicking a dot would exercise
  // the navigation override and hide the scroll-spy defect this regression must detect.
  await viewport.evaluate((element) => {
    element.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -600 }));
    element.scrollTop = 0;
  });
  await expect(dots.first()).toHaveAttribute("aria-current", "true");
  await viewport.evaluate((element) => {
    element.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 600 }));
    element.scrollTop = element.scrollHeight;
  });
  await expect(dots.last()).toHaveAttribute("aria-current", "true");
  await page.screenshot({ path: "screenshots/round-current-bottom.png", animations: "disabled" });
  await viewport.evaluate((element) => {
    element.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -600 }));
    element.scrollTop = 0;
  });
  await expect(dots.first()).toHaveAttribute("aria-current", "true");
});
