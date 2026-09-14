import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test.use({ locale: "zh-CN" });

for (const width of [1280, 900, 720, 390]) test(`personal source sync and settings at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width: Math.max(1100, width + 440), height: 1000 });
  await gotoScenario(page, "buddy-gear-zero-sync");
  const iframe = page.locator('iframe[title="Gear Zero Sync"]'), view = iframe.contentFrame();
  await iframe.evaluate((el, width) => { el.style.setProperty("width", `${width}px`, "important"); }, width);
  await view.locator("#upload-open").click();
  await expect(view.locator("#account")).toHaveText("已连接：Staging Tester");
  await expect(view.locator("#binding-name")).toHaveText("鱼塘小馆 · 云端游戏");
  await expect(view.locator("#upload")).toBeEnabled();
  await expect(view.locator("#upload")).toHaveText("确认并上传");
  await page.evaluate(() => window.__gearZeroSyncFixture?.({ action: "push", operation: "lang-fixture", languageCheck: { operationId: "lang-fixture", read: true, error: null } }, false));
  await view.locator("#inspect").click();
  await expect(view.locator("#lang-check")).toHaveText("lang 参数：启动入口已读取（不验证翻译内容）。");
  await expect(view.locator("#publish, #localize, #play, #kind, #output")).toHaveCount(0);
  await iframe.screenshot({ path: `screenshots/gear-zero-sync-${width}.png` });
  await view.locator("#lang-check").scrollIntoViewIfNeeded();
  await iframe.screenshot({ path: `screenshots/gear-zero-sync-lang-${width}.png` });
  await expect(view.locator("#title")).toBeHidden();
  await expect(view.locator("#menu-open")).toHaveAttribute("aria-expanded", "false");
  await expect(view.locator("#title")).toHaveAttribute("readonly", "");
  await expect(view.locator("#title")).toHaveValue("鱼塘小馆 · 云端游戏");

  await expect(view.locator("#title")).toHaveValue("鱼塘小馆 · 云端游戏");
  await expect(view.locator("#side-project-name")).toHaveText("鱼塘小馆 · 云端游戏");
  await view.locator("#unbind").click();
  await expect(view.locator("#title")).toBeEditable();
  await view.locator("#title").fill("我的代码项目");
  await view.locator("#upload").click();
  await expect(view.locator("#overwrite-review")).toBeVisible();
  await view.locator("#overwrite-cancel").click();
  await view.locator("#browse").click();
  await view.locator("#directory-list").getByRole("button", { name: /games/ }).click();
  await view.locator("#directory-list").getByRole("button", { name: /鱼塘 小馆/ }).click();
  await view.locator("#directory-select").click();
  await expect(view.locator("#project")).toHaveValue("games/鱼塘 小馆");
  expect(await view.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await iframe.screenshot({ path: `screenshots/gear-zero-sync-settings-${width}.png` });
});

for (const width of [1280, 900, 720, 390]) test(`standalone help delivery at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width: Math.max(1100, width + 440), height: 1000 });
  await gotoScenario(page, "buddy-gear-zero-delivery");
  const iframe = page.locator('iframe[title="Gear Zero Assistant · Delivery"]'), view = iframe.contentFrame();
  await iframe.evaluate((el, width) => { el.style.setProperty("width", `${width}px`, "important"); }, width);
  await expect(view.locator("#upload")).toBeEnabled();
  await expect(view.locator("#upload")).toHaveText("回传源码与试玩");
  await expect(view.locator("#kind")).toBeVisible();
  await expect(view.locator("#output")).toBeVisible();
  await view.locator("#browse").click();
  await expect(view.locator("#directory-picker")).toBeVisible();
  await view.locator("#directory-cancel").click();
  expect(await view.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await iframe.screenshot({ path: `screenshots/gear-zero-help-delivery-${width}.png` });
});
