import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const width of [1280, 720]) {
  test(`cloud game selection and linked download at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    await gotoScenario(page, "buddy-gear-zero-sync");
    const iframe = page.locator('iframe[title="Gear Zero Sync"]');
    const view = iframe.contentFrame();
    await view.getByRole("button", { name: "从 Gear Zero 下载", exact: true }).click();
    await expect(view.getByText("3 个游戏 · 请选择要下载的游戏")).toBeVisible();
    await view.getByLabel("搜索游戏").fill("鱼塘");
    await view.getByLabel("云端游戏", { exact: true }).selectOption("game_cloud_pond");
    await expect(view.getByRole("button", { name: "下载并关联" })).toBeEnabled();
    await expect(view.getByLabel("新目录名称")).toHaveValue("鱼塘小馆-云端原作-oud_pond");
    expect(await view.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await iframe.screenshot({ path: `screenshots/gear-zero-cloud-picker-${width}.png` });
    await view.getByLabel("新目录名称").fill("cloud-pond");
    await view.getByRole("button", { name: "下载并关联" }).click();
    await expect(view.getByLabel("项目目录", {exact:true})).toHaveValue("cloud-pond");
    await expect(view.getByLabel("正式游戏名称")).toHaveValue("鱼塘小馆 · 云端原作");
    await expect(view.locator("#kind, #output")).toHaveCount(0);
    await expect(view.getByRole("button", { name: "② 推送到云端", exact: true })).toBeDisabled();
    await expect(view.getByRole("button", { name: "① 同步云端修改", exact: true })).toBeEnabled();
    await iframe.screenshot({ path: `screenshots/gear-zero-cloud-downloaded-${width}.png` });
  });
}
