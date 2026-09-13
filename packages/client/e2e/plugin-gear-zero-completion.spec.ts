import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test.use({ locale: "zh-CN" });

for (const width of [1280, 720]) {
  test(`pull completion survives a closed editor and retains its results at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width: Math.max(1100, width + 440), height: 1050 });
    await gotoScenario(page, "buddy-gear-zero-sync");
    const iframe = page.locator('iframe[title="Gear Zero Sync"]');
    const view = iframe.contentFrame();
    await view.locator("#upload-open").click();
    await expect(view.locator("#phase")).toContainText("私有试玩已就绪");
    await page.evaluate(() => window.__gearZeroSyncFixture!({ phase: "downloading", action: "pull", operation: "pull-complete",
      serverJob: undefined, serverStatus: null, localSyncResult: null, sourceRequest: { stage: "snapshot", startedAt: Date.now(), elapsedMs: null, errorCode: null } }, true));
    await expect(view.locator("#phase")).toContainText("准备云端源码");
    if (width === 720) {
      await page.getByRole("tab", { name: "Gear Zero Sync", exact: true }).getByRole("button", { name: /^Close/ }).click();
      await expect(iframe).toHaveCount(0);
    }
    await page.evaluate(() => window.__gearZeroSyncFixture!({ phase: "ready", sourceRequest: null, head: "a6de7ee2ca8b3dd6a21824a6c90aa0e5ee271d61",
      localSyncResult: { operationId: "pull-complete", action: "pull", path: "/games/graveyard-shift", head: "a6de7ee2ca8b3dd6a21824a6c90aa0e5ee271d61", completedAt: Date.now(),
        changes: { added: Array.from({ length: 13 }, (_, i) => `assets/new-${i}.png`), modified: Array.from({ length: 11 }, (_, i) => `scripts/main-${i}.gd`), deleted: [] } } }, false));
    const notice = page.getByTestId("gear-zero-sync-toast");
    await expect(notice).toContainText("拉取完成：新增 13、修改 11、删除 0", { timeout: 10000 });
    if (width === 1280) await page.screenshot({ path: `screenshots/gear-zero-pull-toast-${width}.png` });
    if (width === 720) await notice.getByRole("button", { name: "查看结果" }).click();
    else await expect(notice).toHaveCount(0, { timeout: 10000 });
    await expect(iframe).toBeVisible();

    await iframe.evaluate((el, width) => { el.style.setProperty("width", `${width}px`, "important"); }, width);
    await expect(view.locator("#local-result-summary")).toHaveText("拉取完成：新增 13、修改 11、删除 0");
    if (width === 1280) await expect(view.locator("#changes")).toContainText("当前未同步改动：本地 0");
    await view.getByText("查看变更文件", { exact: true }).click();
    await expect(view.locator("#local-result-files li")).toHaveCount(24);
    await view.locator("#local-sync-result").scrollIntoViewIfNeeded();
    expect(await view.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await iframe.screenshot({ path: `screenshots/gear-zero-pull-result-${width}.png` });
    await expect(notice).toHaveCount(0);
  });
}
