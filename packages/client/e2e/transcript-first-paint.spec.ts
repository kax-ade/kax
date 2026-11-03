import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const width of [390, 1100, 1600]) {
test(`the cached answer stays in place during the history handoff at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 720 });
  await gotoScenario(page, "session-cache-handoff");
  const answer = page.getByText("Paragraph 14: the cached answer and the indexed answer have the same content.", { exact: true });
  await expect(answer).toBeInViewport();
  await expect(answer).toBeVisible();
  await expect(page.locator("[data-log-label]")).toHaveCount(0);
  const samples = await page.evaluate(async () => {
    const viewport = document.querySelector<HTMLElement>("[data-transcript-viewport]")!;
    const paragraph = () => [...viewport.querySelectorAll("p")].find((el) => el.textContent?.startsWith("Paragraph 14:"));
    const positions: number[] = [];
    const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const before = paragraph()!.getBoundingClientRect().top;
    window.__cadreLoadRoundIndex!();
    for (let i = 0; i < 30; i++) {
      await frame();
      const p = paragraph();
      if (p) positions.push(p.getBoundingClientRect().top - before);
    }
    return positions;
  });
  await expect(page.locator('[data-round="indexed-round"]')).toBeVisible();
  expect(samples.length).toBe(30);
  expect(Math.max(...samples.map(Math.abs))).toBeLessThanOrEqual(2);
  await page.screenshot({ path: `screenshots/transcript-first-paint-${width}.png` });
});
}

test("history handoff preserves the reader's position above the bottom", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 420 });
  await gotoScenario(page, "session-cache-handoff");
  const viewport = page.locator("[data-transcript-viewport]");
  await expect(page.getByText("Paragraph 14: the cached answer and the indexed answer have the same content.", { exact: true })).toBeInViewport();
  await viewport.hover();
  await page.mouse.wheel(0, -180);
  await expect.poll(() => viewport.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeGreaterThan(100);
  const before = await viewport.evaluate((el) => el.scrollTop);
  await page.evaluate(() => window.__cadreLoadRoundIndex!());
  await expect(page.locator('[data-round="indexed-round"]')).toBeVisible();
  await expect.poll(() => viewport.evaluate((el) => el.scrollTop)).toBeCloseTo(before, 0);
});
