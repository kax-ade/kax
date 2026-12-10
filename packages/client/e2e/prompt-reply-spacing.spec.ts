import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const width of [390, 1280]) {
  for (const scenario of ["session-rounds", "session-rounds-running", "session-rounds-lazy"]) {
    test(`${scenario} keeps the prompt-to-header gap stable at ${width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 800 });
      await gotoScenario(page, scenario);
      const viewport = page.locator("[data-transcript-viewport]");
      // Indexed history extends when reaching its top. Measure its newest round at the bottom so
      // loading older rounds cannot replace the target while its geometry is being checked.
      const indexed = scenario === "session-rounds-lazy";
      const round = indexed ? page.locator("[data-round]").last() : page.locator("[data-round]").first();
      await viewport.evaluate((element, atEnd) => {
        element.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: atEnd ? 1000 : -1000 }));
        element.scrollTop = atEnd ? element.scrollHeight : 0;
      }, indexed);
      const measure = () => round.evaluate((element) => {
        const bubble = element.querySelector('[data-turn="user"]')!.getBoundingClientRect();
        const actions = element.querySelector('[data-message-actions="user"]')!.getBoundingClientRect();
        const copy = element.querySelector('[data-message-actions="user"] [data-testid="message-copy"]')!.getBoundingClientRect();
        const label = element.querySelector("[data-round-label]")!.getBoundingClientRect();
        return {
          gap: label.top - bubble.bottom,
          actionHeight: actions.height,
          actionTop: actions.top - bubble.bottom,
          controlsTop: copy.top - bubble.bottom,
          afterActions: label.top - actions.bottom,
        };
      });
      await expect.poll(async () => (await measure()).gap).toBeGreaterThanOrEqual(32);
      const geometry = await measure();
      expect(geometry.gap).toBeLessThan(40);
      expect(geometry.actionHeight).toBe(28);
      expect(Math.abs(geometry.actionTop)).toBeLessThan(1);
      expect(geometry.controlsTop).toBeGreaterThanOrEqual(4);
      expect(geometry.afterActions).toBeGreaterThanOrEqual(4);

      const actions = round.locator('[data-message-actions="user"]');
      await round.locator('[data-turn="user"]').hover();
      await expect(actions).toHaveCSS("opacity", "1");
      const hovered = await measure();
      expect(hovered).toEqual(geometry);
      const copy = actions.getByTestId("message-copy");
      await expect(copy).toBeVisible();
      expect(await copy.evaluate((element) => {
        const box = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      })).toBe(true);
      if (scenario === "session-rounds" && width === 1280) {
        await page.screenshot({ path: testInfo.outputPath("prompt-reply-gap.png"), animations: "disabled" });
      }
    });
  }
}

test.describe("touch prompts", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 800 } });

  test("keeps the actions in flow with a small gap below them", async ({ page }) => {
    await gotoScenario(page, "session-rounds");
    await page.locator("[data-transcript-viewport]").evaluate((element) => {
      element.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -1000 }));
      element.scrollTop = 0;
    });
    const round = page.locator("[data-round]").first();
    const actions = round.locator('[data-message-actions="user"]');
    await expect(actions).toHaveCSS("opacity", "1");
    await expect(actions).not.toHaveCSS("position", "absolute");
    const gap = await round.evaluate((element) => {
      const actions = element.querySelector('[data-message-actions="user"]')!.getBoundingClientRect();
      const label = element.querySelector("[data-round-label]")!.getBoundingClientRect();
      return label.top - actions.bottom;
    });
    expect(gap).toBeGreaterThanOrEqual(8);
    expect(gap).toBeLessThan(16);
  });
});
