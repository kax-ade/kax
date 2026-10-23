import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test("a long history rail scrolls when the pointer is between dots", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 400 });
  await gotoScenario(page, "session-rounds-windowed");
  const rail = page.locator("[data-round-nav]");
  await expect.poll(() => rail.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0);
  await rail.evaluate((el) => { el.scrollTop = 0; });
  const buttons = rail.locator("button");
  const first = await buttons.nth(0).boundingBox();
  const second = await buttons.nth(1).boundingBox();
  await page.mouse.move(first!.x + first!.width / 2, (first!.y + first!.height + second!.y) / 2);
  await page.mouse.wheel(0, 160);
  await expect.poll(() => rail.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
});

for (const width of [390, 1280]) {
  for (const scenario of ["session-partial-reply", "session-ui-polish", "session-rounds-tall"]) {
    test(`${scenario} has navigable dots with a minimum gap at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await gotoScenario(page, scenario);
      const dots = page.locator("[data-round-nav] button");
      await expect(dots.first()).toBeVisible();
      const dotBox = await dots.first().boundingBox();
      const roundBox = await page.locator("[data-transcript-viewport] > [data-round]").first().boundingBox();
      expect(roundBox!.x - (dotBox!.x + dotBox!.width)).toBeGreaterThanOrEqual(16);
      const cardBox = await page.locator(".cadre-composer-card").boundingBox();
      expect(cardBox!.x).toBeCloseTo(roundBox!.x, 0);
      const key = await dots.first().getAttribute("data-round-dot");
      await dots.first().click();
      await expect(page.locator("[data-round-dot-active]")).toHaveAttribute("data-round-dot", key!);
      if (scenario === "session-partial-reply") {
        await expect(dots).toHaveCount(1);
        await expect(page.locator("[data-tool-call='Bash']")).toBeVisible();
        // In the transcript: the dot just clicked is still hovered, and its summary panel quotes the
        // same answer.
        await expect(page.locator("[data-transcript-viewport]").getByText("The rebuilt client is running.", { exact: true })).toBeVisible();
      }
    });
  }
}
