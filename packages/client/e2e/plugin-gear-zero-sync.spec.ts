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
    await expect(view.getByText("已关联 Gear Zero 游戏", { exact: true })).toBeVisible();
    await expect(view.locator("#binding-name")).toHaveText("鱼塘小馆 · 云端游戏");
    await expect(view.locator("#binding-detail")).toContainText("fixture_game");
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
    await view.getByText("已知本地化名称", { exact: true }).click();
    expect(await view.locator("#localize").evaluate(el => el.getBoundingClientRect().width <= el.parentElement!.getBoundingClientRect().width)).toBe(true);
    await view.getByRole("button", { name: "根据中文名生成其他语言", exact: true }).click();
    await expect(view.locator("#localize-status")).toContainText("已生成五种语言名称");
    await expect(view.locator('[data-language="zh"]')).toHaveValue("鱼塘小馆");
    await expect(view.locator('[data-language="en"]')).toHaveValue("Pond Kitchen");
    await expect(view.locator('[data-language="ja"]')).toHaveValue("池の食堂");
    await view.locator('[data-language="en"]').fill("My Pond Kitchen");
    await view.locator("#localized").evaluate(el => el.parentElement!.scrollIntoView({ block: "start" }));
    await iframe.screenshot({ path: `screenshots/gear-zero-sync-localized-${width}.png` });
    await view.getByRole("button", { name: "确认清单和配置", exact: true }).click();
    await expect(view.locator("#notice")).toContainText("配置已保存");
    await expect(view.locator("#binding-name")).toHaveText("鱼塘小馆 · 云端游戏");
    expect(await view.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await view.getByRole("button", { name: "浏览目录…", exact: true }).click();
    await view.locator("#directory-list").getByRole("button", { name: "games", exact: false }).click();
    await view.locator("#directory-list").getByRole("button", { name: "鱼塘 小馆", exact: false }).click();
    await expect(view.locator("#directory-path")).toHaveText("games/鱼塘 小馆");
    await expect(view.locator("#directory-status")).toContainText("没有子目录");
    expect(await view.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await iframe.screenshot({ path: `screenshots/gear-zero-sync-directory-${width}.png` });
    await view.getByRole("button", { name: "选择此目录", exact: true }).click();
    await expect(view.locator("#project")).toHaveValue("games/鱼塘 小馆");
    await expect(view.locator("#directory-picker")).toBeHidden();
    await view.getByRole("button", { name: "浏览目录…", exact: true }).click();
    await view.getByRole("button", { name: "工作区根目录", exact: true }).click();
    await expect(view.locator("#directory-up")).toBeDisabled();
    await view.getByRole("button", { name: "取消", exact: true }).click();
    await expect(view.locator("#project")).toHaveValue("games/鱼塘 小馆");
    expect(errors).toEqual([]);
    await view.getByRole("button", { name: "解除本地绑定", exact: true }).click();
    await expect(view.getByText("未关联 Gear Zero 游戏", { exact: true })).toBeVisible();
    await expect(view.locator("#binding-name")).toBeHidden();
    await expect(view.getByRole("button", { name: "打开云端游戏", exact: true })).toBeDisabled();
    await view.locator(".binding").scrollIntoViewIfNeeded();
    await iframe.screenshot({ path: `screenshots/gear-zero-sync-unbound-${width}.png` });
  });
}

for (const width of [1280, 720]) {
  test(`Gear Zero Sync switches staging/prod bindings independently at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto("/scenarios.html?scenario=buddy-gear-zero-sync");
    const iframe = page.locator('iframe[title="Gear Zero Sync"]');
    const view = iframe.contentFrame();
    const environment = view.getByLabel("同步环境", { exact: true });
    await expect(environment).toBeEnabled();
    await environment.selectOption("https://zero.alayalab.ai");
    await expect(view.locator("#account")).toHaveText("已连接：Prod Tester");
    await expect(view.locator("#binding-detail")).toContainText("prod_game");
    await expect(view.getByRole("button", { name: "发布到 Prod Arcade", exact: true })).toBeEnabled();
    expect(await view.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await iframe.screenshot({ path: `screenshots/gear-zero-sync-prod-${width}.png` });
    await environment.selectOption("https://zero-staging.alayalab.ai");
    await expect(view.locator("#account")).toHaveText("已连接：Staging Tester");
    await expect(view.locator("#binding-detail")).toContainText("fixture_game");
    await expect(view.getByRole("button", { name: "发布到 Staging Arcade", exact: true })).toBeEnabled();
  });
}

test("a completed Prod task reopens its environment after the panel was closed", async ({ page }) => {
  await gotoScenario(page, "buddy-gear-zero-sync");
  const iframe = page.locator('iframe[title="Gear Zero Sync"]');
  const view = iframe.contentFrame();
  await view.getByLabel("同步环境", { exact: true }).selectOption("https://zero.alayalab.ai");
  await expect(view.locator("#account")).toHaveText("已连接：Prod Tester");
  await page.evaluate(() => window.__gearZeroSyncFixture!({ phase: "finalizing", operation: "prod-notice", action: "upload", serverJob: "prod-job", serverStatus: "committing" }, true, "https://zero.alayalab.ai"));
  await expect(view.locator("#phase")).toContainText("云端");
  await page.getByRole("tab", { name: /Gear Zero Sync, Editor Group/ }).getByRole("button", { name: /^Close/ }).click();
  await expect(iframe).toHaveCount(0);
  await page.evaluate(() => window.__gearZeroSyncFixture!({ phase: "ready", serverJob: undefined, serverStatus: "ready", localApplyStatus: "applied" }, false, "https://zero.alayalab.ai"));
  await page.getByRole("button", { name: "查看同步", exact: true }).click({ timeout: 10000 });
  await expect(view.locator("#environment-select")).toHaveValue("https://zero.alayalab.ai");
  await expect(view.locator("#binding-detail")).toContainText("prod_game");
});
