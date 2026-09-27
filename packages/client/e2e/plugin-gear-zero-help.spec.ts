import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

test.use({ locale: "zh-CN" });

for (const width of [1280, 900, 720, 390]) test(`room assistance from machine lobby through return at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width: Math.max(1100, width + 440), height: 1000 });
  await gotoScenario(page, "buddy-gear-zero-help");
  const iframe = page.locator('iframe[title="Gear Zero Assistant"]');
  const view = iframe.contentFrame();
  await iframe.evaluate((el, width) => { el.style.setProperty("width", `${width}px`, "important"); }, width);
  const card = view.getByRole("button", { name: /鱼塘小馆/ });
  await expect(card.locator("img")).toBeVisible();
  await expect.poll(() => card.locator("img").evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await card.click();
  await expect(view.getByRole("button", { name: "查看公开个人信息" })).toBeVisible();
  await view.getByRole("button", { name: "接管房间", exact: true }).click();
  await expect(view.locator("#messages")).toContainText("保留现在的角色造型");
  await expect(view.locator("#complete")).toBeDisabled();
  await iframe.screenshot({ path: `screenshots/gear-zero-help-${width}.png` });
  await view.getByRole("button", { name: "下载并在 Cadre 打开", exact: true }).click();
  await expect(view.locator("#project-path")).toHaveText("/games/zero-help");
  await expect(view.locator("#complete")).toBeDisabled();
  await page.evaluate(() => window.__gearZeroSyncFixture?.({ helpImportId: "delivered", phase: "ready" }, false));
  await expect(view.locator("#complete")).toBeEnabled();
  await view.locator("#summary").fill("修复烹饪流程，已验证源码与试玩。");
  await view.locator("#complete").click();
  await expect(view.locator("#status")).toContainText("已完成并归还");
  await expect(view.locator("#work")).toBeHidden();
  expect(await view.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});
