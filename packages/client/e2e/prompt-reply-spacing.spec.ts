import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const width of [390, 1280]) {
  for (const scenario of ["session-rounds", "session-rounds-running", "session-rounds-lazy"]) {
    test(`${scenario} reserves only the action row before the agent header at ${width}px`, async ({ page }) => {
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
        const label = element.querySelector("[data-round-label]")!.getBoundingClientRect();
        return { gap: label.top - bubble.bottom, actionHeight: actions.height,
          actionTop: actions.top - bubble.bottom, afterActions: label.top - actions.bottom };
      });
      // Leave the normal 4px between the bubble and its 24px controls; the header adds no spacer.
      await expect.poll(async () => (await measure()).afterActions).toBeCloseTo(0, 0);
      const geometry = await measure();
      expect(geometry.actionHeight).toBe(24);
      expect(geometry.actionTop).toBe(4);
      expect(geometry.gap).toBe(28);

      const actions = round.locator('[data-message-actions="user"]');
      await actions.hover();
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
        await page.screenshot({ path: "screenshots/compact-prompt-reply-gap.png", animations: "disabled" });
      }
    });
  }
}
