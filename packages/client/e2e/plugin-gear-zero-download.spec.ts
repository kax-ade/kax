import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const width of [1280, 720]) {
  test(`cloud game selection and linked download at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width: Math.max(1100, width + 440), height: 1000 });
    await gotoScenario(page, "buddy-gear-zero-sync");
    const iframe = page.locator('iframe[title="代码同步"]');
    const view = iframe.contentFrame();
    await iframe.evaluate((el, width) => { el.style.setProperty("width", `${width}px`, "important"); }, width);
    await view.getByRole("button", { name: /从 Gear Zero 下载/ }).click();
    await expect(view.getByText("3 个游戏 · 请选择要下载的游戏")).toBeVisible();
    await view.getByLabel("搜索游戏").fill("鱼塘");
    await view.getByLabel("云端游戏", { exact: true }).selectOption("game_cloud_pond");
    await expect(view.getByRole("button", { name: "下载并关联" })).toBeEnabled();
    await expect(view.getByLabel("新目录名称")).toHaveValue("鱼塘小馆-云端原作-oud_pond");
    expect(await view.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await iframe.screenshot({ path: `screenshots/gear-zero-cloud-picker-${width}.png` });
    await view.getByLabel("新目录名称").fill("cloud-pond");
    await view.getByRole("button", { name: "下载并关联" }).click();
    await expect(view.locator("#binding-name")).toHaveText("鱼塘小馆 · 云端原作");
    await expect(view.locator("#upload")).toBeDisabled();
    await expect(view.locator("#pull")).toBeEnabled();
    if (await view.locator("#menu-open").isVisible()) await view.locator("#menu-open").click();
    await view.locator("#nav-settings").click();
    await expect(view.locator("#project")).toHaveValue("cloud-pond");
    await expect(view.locator("#title")).toHaveValue("鱼塘小馆 · 云端原作");
    await expect(view.locator("#kind, #output")).toHaveCount(0);
    await expect(view.locator("#kind-label")).toContainText("Godot");
    await iframe.screenshot({ path: `screenshots/gear-zero-cloud-downloaded-${width}.png` });
  });
}
