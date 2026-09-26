import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

// The queue strip's heading and its Send/Clear actions share a row. In a narrow split pane (below
// about 235px, measured) the actions used to be pushed out of the strip; they now drop under the
// heading instead.
test("the queue strip keeps its actions inside it in a narrow pane", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await gotoScenario(page, "session-queued-messages");
  const strip = page.getByRole("status", { name: /queued/i }).first();
  await expect(strip).toBeVisible();
  await strip.evaluate((el) => { (el as HTMLElement).style.width = "200px"; });
  const stripBox = (await strip.boundingBox())!;
  for (const button of await strip.getByRole("button").all()) {
    const box = (await button.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(stripBox.x + stripBox.width + 1);
  }
  expect(await strip.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
});
