import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const locale of ["zh-CN", "en-US"]) for (const width of [1280, 720, 390]) {
  test(`independent upload and download flows in ${locale} at ${width}px`, async ({ browser }) => {
    const context = await browser.newContext({ locale, viewport: { width: Math.max(1100, width + 440), height: 1100 } });
    const page = await context.newPage();
    try {
      await gotoScenario(page, "buddy-gear-zero-sync");
      const iframe = page.locator('iframe[title="Gear Zero Sync"]'), view = iframe.contentFrame();
      await iframe.evaluate((el, width) => el.style.setProperty("width", `${width}px`, "important"), width);
      await expect(view.locator("#upload-open")).toBeEnabled();
      await expect(view.locator("#configuration")).toBeHidden();
      await expect(view.locator("#cloud-picker")).toBeHidden();
      await expect(view.locator(".sidebar")).toBeHidden();
      await iframe.screenshot({ path: `screenshots/gear-zero-home-${locale}-${width}.png` });
      await view.locator("#cloud-open").click();
      await expect(view.locator("#cloud-games option")).toHaveCount(3);
      await expect(view.locator("#configuration")).toBeHidden();
      await expect(view.locator("#sync-operations")).toBeHidden();
      await view.locator("#cloud-games").selectOption("game_cloud_pond");
      await expect(view.locator("#cloud-download")).toBeEnabled();
      await iframe.screenshot({ path: `screenshots/gear-zero-download-${locale}-${width}.png` });
      await view.locator("#upload-open").click();
      await expect(view.locator("#cloud-picker")).toBeHidden();
      await expect(view.locator("#configuration")).toBeVisible();
      await expect(view.locator("#configure")).toBeHidden();
      await expect(view.locator("#upload")).toBeEnabled();
      await iframe.screenshot({ path: `screenshots/gear-zero-upload-${locale}-${width}.png` });
      await view.locator("#cloud-open").click();
      await view.locator("#download-update summary").click();
      await view.locator("#pull").click();
      await expect(view.locator("#overwrite-review")).toBeVisible();
      await expect(view.locator("#configuration")).toBeHidden();
      await view.locator("#overwrite-cancel").click();
      expect(await view.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    } finally { await context.close(); }
  });
}
