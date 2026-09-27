import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test.use({ locale: "zh-CN" });

for (const width of [1280, 720]) {
  test(`source scope review preserves files and remains readable at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width: Math.max(1100, width + 440), height: 1050 });
    await gotoScenario(page, "buddy-gear-zero-sync");
    const iframe = page.locator('iframe[title="Gear Zero Sync"]');
    const view = iframe.contentFrame();
    await iframe.evaluate((el, width) => { el.style.setProperty("width", `${width}px`, "important"); }, width);
  await view.locator("#upload-open").click();
    await expect(view.locator("#phase")).toContainText("私有试玩已就绪");
    await page.evaluate(() => window.__gearZeroSyncFixture!({ phase: "scope", action: "push", operation: "scope-review", serverStatus: undefined,
      scope: { revision: "scope-one", rules: { files: { ".gitignore": "# 本地验收记录\nartifacts/\n" } }, local: { files: { ".gitignore": "artifacts/\n" } }, cloud: { files: {} }, conflict: false, ruleConflicts: [], confirmed: false,
        excludedPaths: ["artifacts/primary-skills/after.avi", "artifacts/balance/agent-playtest/recording.webm"], addedPaths: [] } }, false));
    await expect(view.getByRole("region", { name: "确认源码同步范围" })).toBeVisible();
    await expect(view.locator("#scope-summary")).toContainText("2 个文件退出同步");
    await expect(view.locator("#upload")).toBeDisabled();
    await expect(view.locator("#cancel")).toBeEnabled();
    await view.getByText("查看退出与重新纳入同步的文件").click();
    await expect(view.locator("#scope-paths")).toContainText("after.avi");
    await view.locator("#scope-review").scrollIntoViewIfNeeded();
    expect(await view.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await iframe.screenshot({ path: `screenshots/gear-zero-ignore-${width}.png` });
    await page.evaluate(() => window.__gearZeroSyncFixture!({ scope: { revision: "scope-conflict", rules: { files: { ".gitignore": "artifacts/\n" } }, local: { files: { ".gitignore": "artifacts/\n" } }, cloud: { files: { ".gitignore": "captures/\n" } }, conflict: true, ruleConflicts: [".gitignore"], confirmed: false, excludedPaths: [], addedPaths: [] } }, false));
    await expect(view.locator("#scope-confirm")).toBeHidden();
    await expect(view.locator("#scope-diff")).toContainText("captures/");
    await view.locator("#scope-editor").fill("artifacts/\ncaptures/\n");
    await page.waitForTimeout(1700); // Cross a polling cycle: pending editor input must survive.
    await expect(view.locator("#scope-editor")).toHaveValue("artifacts/\ncaptures/\n");
    await iframe.screenshot({ path: `screenshots/gear-zero-ignore-conflict-${width}.png` });
  });
}
