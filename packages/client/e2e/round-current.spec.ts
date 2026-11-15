import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";
import { expectVisibleRoundDots, roundVisibility } from "./_round-visibility.js";

test("scrolling highlights all visible user and agent rounds together", async ({ page }) => {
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
  await expectVisibleRoundDots(page);
  await viewport.evaluate((element) => {
    element.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 600 }));
    element.scrollTop = element.scrollHeight;
  });
  await expect(dots.last()).toHaveAttribute("aria-current", "true");
  await expectVisibleRoundDots(page);
  expect((await roundVisibility(page)).current.length).toBeGreaterThan(1);
  await page.screenshot({ path: "screenshots/round-current-bottom.png", animations: "disabled" });
  await viewport.evaluate((element) => {
    element.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -600 }));
    element.scrollTop = 0;
  });
  await expect(dots.first()).toHaveAttribute("aria-current", "true");
  await expectVisibleRoundDots(page);
});

test("the fourth-, third- and second-last rounds are current together while the last round is off screen", async ({ page }) => {
  await gotoScenario(page, "session-rounds-windowed");
  const dots = page.locator("[data-round-dot]");
  const count = await dots.count();
  const keys = await Promise.all([4, 3, 2].map((fromLast) => dots.nth(count - fromLast).getAttribute("data-round-dot")));
  const viewport = page.locator("[data-transcript-viewport]");
  const geometry = await viewport.evaluate((element, targetKeys) => {
    const rounds = [...element.querySelectorAll<HTMLElement>("[data-round]")];
    const first = rounds.find((round) => round.dataset.round === targetKeys[0])!.getBoundingClientRect();
    const last = rounds.find((round) => round.dataset.round === targetKeys[2])!.getBoundingClientRect();
    return { needed: Math.ceil(last.bottom - first.top - 2), current: element.clientHeight };
  }, keys);
  // Set the browser height so precisely these three real rounds fit, then scroll there normally.
  await page.setViewportSize({ width: 1280, height: 800 + geometry.needed - geometry.current });
  await viewport.evaluate((element, key) => {
    const first = [...element.querySelectorAll<HTMLElement>("[data-round]")].find((round) => round.dataset.round === key)!;
    element.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -600 }));
    element.scrollTop += first.getBoundingClientRect().top - element.getBoundingClientRect().top + 1;
  }, keys[0]);
  await expect.poll(async () => (await roundVisibility(page)).current).toEqual(keys);
  await expect.poll(async () => (await roundVisibility(page)).visible).toEqual(keys);
  await expect(dots.last()).not.toHaveAttribute("aria-current", "true");
  await page.screenshot({ path: "screenshots/round-current-visible-range.png", animations: "disabled" });
});
