import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test.use({ locale: "zh-CN" });

for (const width of [1280, 720]) {
  test(`source preparation and timeout remain actionable at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width: Math.max(1100, width + 440), height: 1050 });
    await gotoScenario(page, "buddy-gear-zero-sync");
    const iframe = page.locator('iframe[title="Gear Zero Sync"]');
    const view = iframe.contentFrame();
    await iframe.evaluate((el, width) => { el.style.setProperty("width", `${width}px`, "important"); }, width);
  await view.locator("#upload-open").click();
    await expect(view.locator("#phase")).toContainText("私有试玩已就绪");
    await page.evaluate(() => window.__gearZeroSyncFixture!({
      phase: "downloading", action: "pull", operation: "source-operation", serverJob: undefined,
      serverStatus: null, progress: null, uploadProgress: null, error: undefined, localApplyStatus: null,
      sourceRequest: { stage: "snapshot", startedAt: Date.now() - 35000, elapsedMs: null, errorCode: null },
    }, true));
    await expect(view.locator("#phase")).toHaveText("正在准备云端源码");
    await expect(view.locator("#progress-timing")).toContainText("已用时");
    await expect(view.locator("#progress-hint")).toContainText("云端准备较慢");
    await expect(view.locator("#sync-progress")).not.toHaveAttribute("value");
    await expect(view.locator(".sync-steps")).toBeHidden();
    await expect(view.locator("#cancel")).toBeEnabled();
    await expect(view.locator("#task-log")).not.toHaveAttribute("open", "");
    await view.locator("#progress-card").scrollIntoViewIfNeeded();
    expect(await view.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await iframe.screenshot({ path: `screenshots/gear-zero-source-wait-${width}.png` });
    await view.locator("#cancel").focus();
    await page.keyboard.press("Enter");
    await expect(view.locator("#phase")).toHaveText("已取消");
    await expect(view.locator("#progress-card")).toBeHidden();
    await page.evaluate(() => window.__gearZeroSyncFixture!({
      phase: "interrupted", error: "读取云端源码超过 120 秒，可继续重试。",
      sourceRequest: { stage: "snapshot", startedAt: Date.now() - 120000, elapsedMs: 120001, errorCode: "SOURCE_TIMEOUT" },
    }, false));
    await expect(view.locator("#task-error")).toContainText("超过 120 秒");
    await expect(view.locator("#resume")).toBeEnabled();
    await view.locator("#diagnostics").focus();
    await page.keyboard.press("Enter");
    await expect(view.locator("#diagnostic-info")).toBeFocused();
    await expect(view.locator("#diagnostic-info")).toContainText("SOURCE_TIMEOUT");
    await expect(view.locator("#diagnostic-info")).toContainText("120001");
    await iframe.screenshot({ path: `screenshots/gear-zero-source-timeout-${width}.png` });
  });
}
