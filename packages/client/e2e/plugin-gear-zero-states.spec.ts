import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test.use({ locale: "zh-CN" });

test("helper loading, empty, errors, long requirements and compact keyboard navigation", async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 1000 });
  await gotoScenario(page, "buddy-gear-zero-help");
  const iframe = page.locator('iframe[title="Gear Zero Assistant"]'), view = iframe.contentFrame();
  await iframe.evaluate(el => { el.style.setProperty("width", "720px", "important"); });
  await expect(view.locator("#requests button")).toHaveCount(1);
  await page.evaluate(() => window.__gearZeroHelpFixture?.("empty"));
  await view.locator("#refresh").click();
  await expect(view.locator("#requests button")).toHaveCount(0);
  await iframe.screenshot({ path: "screenshots/gear-zero-help-empty.png" });
  await page.evaluate(() => window.__gearZeroHelpFixture?.("error"));
  await view.locator("#refresh").click();
  await expect(view.locator("#connection")).toContainText("连接中断");
  await iframe.screenshot({ path: "screenshots/gear-zero-help-error.png" });
  await page.evaluate(() => window.__gearZeroHelpFixture?.("loading"));
  await view.locator("#refresh").click();
  await expect(view.locator("#refresh")).toHaveText("刷新中…");
  await iframe.screenshot({ path: "screenshots/gear-zero-help-loading.png" });
  await expect(view.locator("#requests button")).toHaveCount(1);
  await page.evaluate(() => window.__gearZeroHelpFixture?.("long"));
  await view.locator("#refresh").click();
  await expect(view.locator("#requests button")).toContainText("很长的游戏名称");
  await view.locator("#requests button").focus(); await page.keyboard.press("Enter");
  await expect(view.locator("#detail")).toBeVisible();
  await expect(view.locator("#detail-back")).toBeFocused();
  expect(await view.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await iframe.screenshot({ path: "screenshots/gear-zero-help-long.png" });
  await view.locator("#detail-back").click();
  await expect(view.locator("#requests button")).toBeVisible();
  await expect(view.locator("#search")).toBeFocused();
  await view.locator("#menu-open").focus(); await page.keyboard.press("Enter");
  await expect(view.locator("#open-list")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(view.locator("#menu-open")).toBeFocused();
});


for (const [scenario, title] of [["buddy-gear-zero-sync", "Gear Zero Sync"], ["buddy-gear-zero-help", "Gear Zero Assistant"]] as const) test(`compact ${title} menu releases the main panel when widened`, async ({ page }) => {
  await page.setViewportSize({ width: 1720, height: 1000 });
  await gotoScenario(page, scenario);
  const iframe = page.locator(`iframe[title="${title}"]`), view = iframe.contentFrame();
  await iframe.evaluate(el => el.style.setProperty("width", "720px", "important"));
  await view.locator("#menu-open").click();
  await expect(view.locator("main")).toHaveJSProperty("inert", true);
  await iframe.evaluate(el => el.style.setProperty("width", "1280px", "important"));
  await expect(view.locator("main")).toHaveJSProperty("inert", false);
  await expect(view.locator("#menu-open")).toHaveAttribute("aria-expanded", "false");
});
