import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const delivery of [false, true]) for (const width of [720, 390]) test(`gitignore upload guard ${delivery ? "help" : "sync"} at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await gotoScenario(page, delivery ? "buddy-gear-zero-delivery" : "buddy-gear-zero-sync");
  const iframe = page.locator(`iframe[title="${delivery ? "接单交付" : "代码同步"}"]`), view = iframe.contentFrame();
  await iframe.evaluate((el, width) => { el.style.setProperty("width", `${width}px`, "important"); }, width);
  await expect(view.locator("#upload")).toBeEnabled();
  await page.evaluate(() => window.__gearZeroUploadBlockerFixture!({ code: "GITIGNORE_REQUIRED", message: "项目根目录缺少 .gitignore，请补齐排除规则后重新检查。" }));
  if (await view.locator("#menu-open").isVisible()) await view.locator("#menu-open").click();
  await view.locator("#nav-settings").click();
  await view.locator("#inspect").click();
  await expect(view.locator("#upload-blocker")).toContainText("缺少 .gitignore");
  await expect(view.locator("#files li")).toHaveCount(0);
  if (await view.locator("#menu-open").isVisible()) await view.locator("#menu-open").click();
  await view.locator("#nav-sync").click();
  await expect(view.locator("#upload")).toBeDisabled();
  await expect(view.locator("#pull")).toBeEnabled();
  expect(await view.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await iframe.screenshot({ path: `screenshots/gear-zero-gitignore-${delivery ? "help" : "sync"}-${width}.png` });

  await page.evaluate(() => window.__gearZeroUploadBlockerFixture!(null));
  if (await view.locator("#menu-open").isVisible()) await view.locator("#menu-open").click();
  await view.locator("#nav-settings").click();
  await view.locator("#inspect").click();
  await expect(view.locator("#upload-blocker")).toBeHidden();
  await expect(view.locator("#files li")).not.toHaveCount(0);
  if (await view.locator("#menu-open").isVisible()) await view.locator("#menu-open").click();
  await view.locator("#nav-sync").click();
  await expect(view.locator("#upload")).toBeEnabled();
});
