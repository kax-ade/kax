import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const width of [390, 1100, 1600]) {
for (const delay of [220, 600]) {
  test(`the first visible transcript is already settled at ${width}px with ${delay}ms history`, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 });
    await page.addInitScript(() => {
      const samples: { elapsed: number; visible: boolean; indexed: boolean; top: number }[] = [];
      Object.assign(window, { __firstPaintSamples: samples });
      let started: number | undefined;
      const sample = () => {
        const viewport = document.querySelector<HTMLElement>("[data-transcript-viewport]");
        if (viewport) {
          started ??= performance.now();
          const answer = [...viewport.querySelectorAll("p")].find((p) => p.textContent?.startsWith("Paragraph 14:"));
          samples.push({ elapsed: performance.now() - started,
            visible: getComputedStyle(viewport).visibility === "visible",
            indexed: viewport.querySelector('[data-round="indexed-round"], [data-round="cached-round"]') !== null,
            top: answer?.getBoundingClientRect().top ?? -1 });
        }
        if (samples.length < 90) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    await gotoScenario(page, "session-cache-handoff", { query: { historyDelay: String(delay), coldOpen: delay > 300 ? "true" : "false" } });
    await expect(page.locator('[data-transcript-first-paint="visible"]')).toBeVisible();
    await expect(page.locator('[data-round="indexed-round"]')).toBeVisible();
    await page.waitForFunction(() => {
      const samples = (window as unknown as { __firstPaintSamples: { visible: boolean }[] }).__firstPaintSamples;
      return samples.filter((sample) => sample.visible).length >= 15;
    });
    const samples = await page.evaluate(() => (window as unknown as {
      __firstPaintSamples: { elapsed: number; visible: boolean; indexed: boolean; top: number }[];
    }).__firstPaintSamples);
    expect(samples.some((sample) => !sample.visible)).toBe(true);
    const visible = samples.filter((sample) => sample.visible);
    expect(visible.every((sample) => sample.indexed)).toBe(true);
    expect(Math.max(...visible.map((sample) => Math.abs(sample.top - visible[0]!.top)))).toBeLessThanOrEqual(2);
    await page.screenshot({ path: `screenshots/session-open-settling-${width}-${delay}.png` });
  });
}
}

test("a slow history request still reveals the cached transcript", async ({ page }) => {
  await gotoScenario(page, "session-cache-handoff");
  await expect(page.locator('[data-transcript-first-paint="visible"]')).toBeVisible();
  await expect(page.getByText("Paragraph 14: the cached answer and the indexed answer have the same content.", { exact: true })).toBeVisible();
  await expect(page.locator('[data-round="cached-round"]')).toBeVisible();
  await expect(page.getByRole("textbox", { name: "message" })).toBeVisible();
});

test("a background pane settles when it becomes displayed", async ({ page }) => {
  await page.addInitScript(() => {
    const style = document.createElement("style");
    style.id = "hide-transcript-pane";
    style.textContent = "[data-transcript-first-paint] { display: none !important; }";
    const observer = new MutationObserver(() => {
      if (document.head) { document.head.append(style); observer.disconnect(); }
    });
    observer.observe(document, { childList: true, subtree: true });
    if (document.head) { document.head.append(style); observer.disconnect(); }
  });
  await gotoScenario(page, "session-cache-handoff");
  await page.waitForTimeout(350);
  await expect(page.locator('[data-transcript-first-paint="settling"]')).toHaveCount(1);
  await page.evaluate(() => document.getElementById("hide-transcript-pane")!.remove());
  await expect(page.locator('[data-transcript-first-paint="visible"]')).toBeVisible();
  await expect(page.locator('[data-round="cached-round"]')).toBeVisible();
});

test("a cold open never flashes replay contents while indexed history is pending", async ({ page }) => {
  const now = Date.now();
  await page.clock.install({ time: now });
  // pauseAt must target a future time. Pause the blank page before navigation.
  await page.clock.pauseAt(now + 60_000);
  await page.goto("/scenarios.html?scenario=session-cache-handoff&coldOpen=true");
  // Readiness polls animation frames. Advance at most one frame per wall-clock poll
  // so the spinner can appear without reaching the 1,500 ms replay fallback.
  await expect.poll(async () => {
    await page.clock.runFor(16);
    return page.evaluate(() => {
      const { scenarioReady, scenarioError } = document.documentElement.dataset;
      if (scenarioReady === "failed") throw new Error(scenarioError ?? "The scenario did not become ready");
      return scenarioReady;
    });
  }, { intervals: [250], timeout: 15_000 }).toBe("true");
  await page.clock.runFor(250);
  await expect(page.locator('[data-transcript-first-paint="loading"]')).toBeVisible();
  const answer = page.getByText("Paragraph 14: the cached answer and the indexed answer have the same content.", { exact: true });
  await expect(answer).toHaveCount(0);
  await expect(page.getByText("Loading this conversation...", { exact: true })).toBeVisible();
  const composer = page.getByRole("textbox", { name: "message" });
  await composer.fill("a draft while history settles");
  await expect(composer).toBeFocused();
  await page.evaluate(() => window.__cadreLoadRoundIndex!());
  await page.clock.resume();
  await expect(answer).toBeVisible();
  await expect(page.locator('[data-round="indexed-round"]')).toBeVisible();
  await expect(page.locator("[data-log-label]")).toHaveCount(0);
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue("a draft while history settles");
});

test("a cold open paints the newest answer while older index pages are still pending", async ({ page }) => {
  await gotoScenario(page, "session-cache-handoff", { query: { coldOpen: "true", recentFirst: "true" } });
  const answer = page.getByText("Paragraph 14: the cached answer and the indexed answer have the same content.", { exact: true });
  await expect(answer).toBeVisible();
  await expect(page.locator('[data-transcript-first-paint="visible"]')).toBeVisible();
  await expect(page.getByText("Loading this conversation...", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Older prompt", { exact: true })).toHaveCount(0);
  await page.evaluate(() => window.__cadreLoadRoundIndex!());
  await expect(page.getByText("Older prompt", { exact: true })).toBeVisible();
  await expect(answer).toHaveCount(1);
});
