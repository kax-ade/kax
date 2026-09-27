import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test.use({ locale: "zh-CN" });

for (const width of [1280, 720]) {
  test(`sync shows live progress, slow diagnostics and a completion notice at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width: Math.max(1100, width + 440), height: 1050 });
    await gotoScenario(page, "buddy-gear-zero-sync");
    const iframe = page.locator('iframe[title="Gear Zero Sync"]');
    const view = iframe.contentFrame();
    await iframe.evaluate((el, width) => { el.style.setProperty("width", `${width}px`, "important"); }, width);
  await view.locator("#upload-open").click();
    await expect(view.locator("#phase")).toContainText("私有试玩已就绪");
    await page.evaluate(() => {
      const now = Date.now();
      window.__gearZeroSyncFixture!({ phase: "finalizing", operation: "op-progress", action: "push", serverJob: "job-progress", serverStatus: "committing",
        phaseStartedAt: now - 83000, lastCheckedAt: now - 3000,
        uploadProgress: { completedFiles: 692, totalFiles: 692, completedBytes: 40000000, totalBytes: 40000000 },
        progress: { stage: "validating", completedFiles: 428, totalFiles: 692, completedBytes: 20000000, totalBytes: 40000000,
          startedAt: new Date(now - 83000).toISOString(), stageStartedAt: new Date(now - 80000).toISOString(), updatedAt: new Date(now - 3000).toISOString() } }, true);
    });
    await expect(view.locator("#progress-detail")).toContainText("428/692");
    await expect(view.locator("#upload-summary")).toContainText("692/692");
    await expect(view.locator("#cancel")).toBeHidden();
    await expect(view.locator("#recover")).toBeHidden();
    await expect(view.locator("#task-log")).not.toHaveAttribute("open", "");
    await view.locator("#progress-card").scrollIntoViewIfNeeded();
    expect(await view.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await iframe.screenshot({ path: `screenshots/gear-zero-progress-${width}.png` });
    await page.evaluate(() => {
      const now = new Date().toISOString();
      window.__gearZeroSyncFixture!({ progress: { stage: "saving_source", completedFiles: 384, totalFiles: 689, completedBytes: 1000, totalBytes: 2000,
        startedAt: now, stageStartedAt: now, updatedAt: now } }, true);
    });
    await expect(view.locator("#progress-detail")).toContainText("384/689");
    await expect(view.locator("#sync-progress")).toHaveAttribute("max", "689");
    await iframe.screenshot({ path: `screenshots/gear-zero-source-progress-${width}.png` });
    await page.evaluate(() => window.__gearZeroSyncFixture!({ progress: null, phaseStartedAt: Date.now() - 310000 }, true));
    await expect(view.locator("#progress-hint")).toContainText("处理时间较长");
    await view.getByRole("button", { name: "查看诊断信息" }).focus();
    await page.keyboard.press("Enter");
    await expect(view.locator("#diagnostic-info")).toContainText("job-progress");
    await expect(view.locator("#diagnostic-info")).toBeFocused();
    await expect(view.locator("#sync-progress")).not.toHaveAttribute("value");
    await iframe.screenshot({ path: `screenshots/gear-zero-progress-slow-${width}.png` });
    // Closing the real editor unmounts its iframe; the host monitor must survive.
    await page.getByRole("tab", { name: "Gear Zero Sync", exact: true }).getByRole("button", { name: /^(Close|关闭)/ }).click();
    await expect(iframe).toHaveCount(0);
    await page.evaluate(() => window.__gearZeroSyncFixture!({ phase: "ready", serverJob: undefined, serverStatus: "ready", localApplyStatus: "applied" }, false));
    await expect(page.getByRole("button", { name: "查看同步", exact: true })).toBeVisible({ timeout: 10000 });
    await page.screenshot({ path: `screenshots/gear-zero-sync-notice-${width}.png` });
    await page.getByRole("button", { name: "查看同步", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(iframe).toBeVisible();
    await expect(view.locator("#phase")).toContainText("私有试玩已就绪");
    await expect(view.locator("#open-result")).toBeVisible();
  });
}
