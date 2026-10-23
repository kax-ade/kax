import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

/**
 * Hovering a rail dot opens a panel with the round's question, final answer and time, trimmed so a
 * long reply cannot cover the transcript. Both sources: a round in the conversation
 * (`session-rounds`), and one only the daemon's round index knows, far above the loaded tail
 * (`session-rounds-lazy`).
 */
for (const scenario of ["session-rounds", "session-rounds-lazy"]) {
  test(`a hovered dot summarises its round in ${scenario}`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await gotoScenario(page, scenario);
    const dot = page.locator("[data-round-nav] button").first();
    await expect(dot).toBeVisible();
    // Focus slides an off-screen dot into the rail; the hover then rests on it.
    await dot.focus();
    await dot.hover();
    const panel = page.locator("[data-round-summary]");
    await expect(panel).toBeVisible();
    await expect(panel.locator("[data-round-summary-question]")).not.toBeEmpty();
    await expect(panel.locator("[data-round-summary-answer]")).not.toBeEmpty();
    await expect(panel.locator("[data-round-summary-when]")).toBeVisible();
    // Beside the rail and inside the window, and short: never a wall of text over the transcript.
    const box = (await panel.boundingBox())!;
    const dotBox = (await dot.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(dotBox.x + dotBox.width);
    expect(box.width).toBeLessThanOrEqual(320);
    expect(box.height).toBeLessThan(260);
    if (scenario === "session-rounds-lazy") {
      await expect(panel.locator("[data-round-summary-question]")).toHaveText("Indexed prompt 1");
      await expect(panel.locator("[data-round-summary-answer]")).toHaveText(/^Final answer 1 The session history/);
      await expect(panel.locator("[data-round-summary-answer]")).toHaveText(/…$/);
    }
    await page.screenshot({ path: `screenshots/${scenario}-dot-summary.png`, fullPage: false });
    await dot.blur();
    await page.mouse.move(640, 400);
    await expect(panel).toHaveCount(0);
  });
}
