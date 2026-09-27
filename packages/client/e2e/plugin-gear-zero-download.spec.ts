import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test.use({ locale: "zh-CN" });

for (const [locale, width] of [["en", 1280], ["zh-CN", 720]] as const) test.describe(`download progress ${locale}`, () => {
  test.use({ locale });
  test(`shows received bytes and finishes only after local apply at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width: width + 440, height: 1050 });
    await gotoScenario(page, "buddy-gear-zero-sync");
    const iframe = page.locator('iframe[title="Gear Zero Sync"]');
    const view = iframe.contentFrame();
    await iframe.evaluate((el, width) => el.style.setProperty("width", `${width}px`, "important"), width);
    await view.locator("#cloud-open").click();
    await view.locator("#cloud-games").selectOption("game_cloud_pond");
    await view.locator("#cloud-name").fill("cloud-pond");
    await page.evaluate(() => window.__gearZeroSyncFixture!({ operation: "download-progress" }, false));
    await view.locator("#cloud-download").click();
    await expect(view.locator("#local-sync-result")).toBeVisible();
    await page.evaluate(() => window.__gearZeroSyncFixture!({ action: "download", operation: "download-progress", phase: "downloading", head: undefined,
      phaseStartedAt: Date.now() - 65000, downloadUpdatedAt: Date.now(),
      downloadProgress: { completedFiles: 42, totalFiles: 126, completedBytes: 8388608, totalBytes: 16777216 } }, true));
    await expect(view.locator("#cloud-picker")).toBeHidden();
    await expect(view.locator("#progress-card")).toBeVisible();
    await expect(view.locator("#progress-detail")).toContainText("42/126");
    await expect(view.locator("#sync-progress")).toHaveAttribute("value", "8388608");
    await expect(view.locator("#upload-summary")).toContainText("8.00 MiB / 16.00 MiB · 50%");
    await expect(view.locator(".sync-steps")).toBeHidden();
    await expect(view.locator("#version")).toHaveText("");
    await view.locator("#progress-card").scrollIntoViewIfNeeded();
    expect(await view.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await iframe.screenshot({ path: `screenshots/gear-zero-download-progress-${locale}-${width}.png` });
    await page.evaluate(() => window.__gearZeroSyncFixture!({ phase: "applying" }, true));
    await expect(view.locator("#progress-detail")).toContainText(locale === "en" ? "Finishing local sync" : "正在完成本地同步");
    await expect(view.locator("#sync-progress")).not.toHaveAttribute("value");
    await expect(view.locator("#local-sync-result")).toBeHidden();
    await page.evaluate(() => window.__gearZeroSyncFixture!({ phase: "ready", head: "a".repeat(40), localSyncResult: {
      operationId: "download-progress", action: "download", path: "/games/cloud-pond", completedAt: Date.now(),
      changes: { added: ["index.html", "assets/game.png"], modified: [], deleted: [] } } }, false));
    await expect(view.locator("#phase")).toHaveText(locale === "en" ? "Download complete" : "下载完成");
    await expect(view.locator("#progress-card")).toBeHidden();
    await expect(view.locator("#local-result-summary")).toContainText(locale === "en" ? "Download complete: 2 added" : "下载完成：新增 2");
    await expect(view.locator("#local-result-target")).toContainText("/games/cloud-pond");
    await expect(view.locator("#cancel")).toBeHidden();
    await iframe.screenshot({ path: `screenshots/gear-zero-download-complete-${locale}-${width}.png` });
  });
});

for (const width of [1280, 720]) {
  test(`cloud game selection and linked download at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width: Math.max(1100, width + 440), height: 1000 });
    await gotoScenario(page, "buddy-gear-zero-sync");
    const iframe = page.locator('iframe[title="Gear Zero Sync"]');
    const view = iframe.contentFrame();
    await iframe.evaluate((el, width) => { el.style.setProperty("width", `${width}px`, "important"); }, width);
    await view.getByRole("button", { name: /下载到本地/ }).click();
    await expect(view.getByText("3 个游戏 · 请选择要下载的游戏")).toBeVisible();
    await expect(view.locator("#cloud-parent, #cloud-browse")).toHaveCount(0);
    await view.getByLabel("搜索游戏").fill("鱼塘");
    await view.getByLabel("云端游戏", { exact: true }).selectOption("game_cloud_pond");
    await expect(view.getByRole("button", { name: "下载游戏源码" })).toBeEnabled();
    await expect(view.getByLabel("在此目录新建子目录", { exact: false })).toBeChecked();
    await view.locator("#cloud-current").check();
    await expect(view.locator("#cloud-name-wrap")).toBeHidden();
    await expect(view.locator("#cloud-target")).toContainText("C:/work/cadre");
    await view.locator("#cloud-target").scrollIntoViewIfNeeded();
    await iframe.screenshot({ path: `screenshots/gear-zero-direct-picker-${width}.png` });
    await view.locator("#cloud-new").check();
    await expect(view.getByLabel("子目录名称")).toHaveValue("鱼塘小馆-云端原作-oud_pond");
    expect(await view.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await iframe.screenshot({ path: `screenshots/gear-zero-cloud-picker-${width}.png` });
    await view.getByLabel("子目录名称").fill("cloud-pond");
    await view.getByRole("button", { name: "下载游戏源码" }).click();
    await expect(view.locator("#binding-name")).toHaveText("鱼塘小馆 · 云端原作");
    await expect(view.locator("#upload")).toBeDisabled();
    await expect(view.locator("#pull")).toBeEnabled();
    await expect(view.locator("#project")).toHaveValue("cloud-pond");
    await expect(view.locator("#title")).toHaveValue("鱼塘小馆 · 云端原作");
    await expect(view.locator("#title")).toHaveAttribute("readonly", "");
    await expect(view.locator("#side-project-name")).toHaveText("鱼塘小馆 · 云端原作");
    await expect(view.locator("#kind, #output")).toHaveCount(0);
    await expect(view.locator("#kind-label")).toContainText("Godot");
    await iframe.screenshot({ path: `screenshots/gear-zero-cloud-downloaded-${width}.png` });
  });
}

test("direct download uses the current folder and shows its linked cloud name", async ({ page }) => {
  await gotoScenario(page, "buddy-gear-zero-sync");
  const view = page.locator('iframe[title="Gear Zero Sync"]').contentFrame();
  await view.locator("#cloud-open").click();
  await view.locator("#cloud-games").selectOption("game_cloud_pond");
  await view.locator("#cloud-current").check();
  await expect(view.locator("#cloud-target")).toContainText("C:/work/cadre");
  await view.locator("#cloud-download").click();
  await expect(view.locator("#project")).toHaveValue(".");
  await expect(view.getByLabel("云端游戏名称", { exact: true })).toHaveValue("鱼塘小馆 · 云端原作");
});
