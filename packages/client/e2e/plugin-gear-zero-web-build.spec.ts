import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test.use({ locale: "zh-CN" });

for (const width of [1280, 720, 390]) for (const status of ["building", "failed", "ready"] as const) {
  test(`Web upload ${status} at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width: Math.max(1100, width + 440), height: 1100 });
    await gotoScenario(page, "buddy-gear-zero-sync");
    const iframe = page.locator('iframe[title="Gear Zero Sync"]'), view = iframe.contentFrame();
    await iframe.evaluate((el, width) => el.style.setProperty("width", `${width}px`, "important"), width);
  await view.locator("#upload-open").click();
    await expect(view.locator("#upload-preview")).toContainText("先构建 Web，再上传源码与私有试玩");
    await expect(view.locator("#upload")).toHaveText("确认并上传");
    await page.evaluate(status => window.__gearZeroSyncFixture?.({
      action: "push", phase: status === "failed" ? "interrupted" : status,
      operation: "web-build", phaseStartedAt: Date.now() - 65000,
      serverStatus: status === "ready" ? "ready" : null,
      error: status === "failed" ? "Web 构建缺少有效的 index.html，尚未上传。" : undefined,
      binding: { gameId: "fixture_game", title: "GRAVEYARD SHIFT", roomPath: "/coop/fixture", ...(status === "ready" ? { versionId: "version_web_1" } : {}) },
    }, status === "building"), status);
    if (status === "building") {
      await expect(view.locator("#progress-card")).toBeVisible();
      await expect(view.locator("#upload-summary")).toHaveText("Web 构建和实机截图通过后才会上传文件");
      await expect(view.locator("#progress-timing")).toContainText("已用时 1 分");
      await expect(view.locator("#cancel")).toBeVisible();
    } else if (status === "failed") {
      await expect(view.locator("#task-error")).toContainText("index.html，尚未上传");
      await expect(view.locator("#resume")).toBeVisible();
      await expect(view.locator("#open-result")).toBeHidden();
    } else {
      await expect(view.locator("#phase")).toHaveText("私有试玩已就绪");
      await expect(view.locator("#version")).toContainText("私有试玩版本 version_web_1");
      await expect(view.locator("#open-result")).toBeVisible();
    }
    expect(await view.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await view.locator("#sync-operations").evaluate(el => el.scrollIntoView({ block: "start" }));
    await iframe.screenshot({ path: `screenshots/gear-zero-web-${status}-${width}.png` });
  });
}
