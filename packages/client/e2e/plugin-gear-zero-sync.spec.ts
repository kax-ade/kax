import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const width of [1280, 720]) {
  test(`sync iframe shows private upload and separate staging publication at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await gotoScenario(page, "buddy-gear-zero-sync");
    const iframe = page.locator('iframe[title="Gear Zero Sync"]');
    const view = iframe.contentFrame();
    await expect(view.getByText("已连接：Staging Tester", { exact: true })).toBeVisible();
    await expect(view.getByRole("button", { name: "一键打包上传", exact: true })).toBeEnabled();
    await expect(view.getByRole("button", { name: "发布到 Staging Arcade", exact: true })).toBeEnabled();
    await expect(view.getByText("本地 0 个文件有变化 · 云端与共同版本一致")).toBeVisible();
    await expect(view.locator("#configuration")).not.toHaveAttribute("open", "");
    expect(await view.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await iframe.screenshot({ path: `screenshots/gear-zero-sync-${width}.png` });
    await view.locator("#configuration > summary").click();
    await expect(view.locator("#title")).toHaveValue("鱼塘小馆");
    await expect(view.locator('#localized input[data-language="en"]')).toHaveValue("Pond & Plate");
    await expect(view.locator("#description")).toHaveValue(/蘑菇屋/);
    await iframe.screenshot({ path: `screenshots/gear-zero-sync-presentation-${width}.png` });
    expect(errors).toEqual([]);
  });
}
