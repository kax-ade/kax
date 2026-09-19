import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const locale of ["en-US", "zh-CN"]) test.describe(locale, () => {
  test.use({ locale });
  for (const width of [960, 390]) test(`custom cover preview and explicit save at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1050 });
    await gotoScenario(page, "buddy-gear-zero-sync");
    const iframe = page.locator('iframe[title="Gear Zero Sync"]'), view = iframe.contentFrame();
    await iframe.evaluate((el, width) => { el.style.setProperty("width", `${width}px`, "important"); }, width);
    await page.evaluate(() => window.__gearZeroSyncFixture!({ publication: {
      uploadedVersion: { id: "private_v2", number: 2 }, publishedVersion: null,
      cover: { assetId: "previous", url: "/old.png", language: "en" }, previewUrl: "/preview/v2",
    } }, false));
    await view.locator("#upload-open").click();
    await expect(view.locator("#custom-cover-file")).toBeEnabled();
    await expect(view.locator("#custom-cover-save")).toBeDisabled();
    await view.locator("#custom-cover-file").setInputFiles({ name: "my-cover.png", mimeType: "image/png",
      buffer: Buffer.concat([Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==", "base64"), Buffer.alloc(width === 960 ? 8 * 1024 * 1024 - 70 : 100_000)]) });
    await expect(view.locator("#custom-cover-preview")).toBeVisible();
    await expect(view.locator("#custom-cover-save")).toBeEnabled();
    await expect(view.locator("#custom-cover-name")).toHaveText("my-cover.png");
    await expect(view.locator("#public-play")).toBeHidden();
    expect(await view.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await view.locator("#custom-cover").scrollIntoViewIfNeeded();
    await iframe.screenshot({ path: `screenshots/gear-zero-custom-cover-${locale}-${width}.png` });
    await view.locator("#custom-cover-save").click();
    await expect(view.locator("#custom-cover-preview")).toBeHidden();
    await expect(view.locator("#notice")).toContainText(locale === "en-US" ? "Cover saved" : "封面已保存");
    await expect(view.locator("#public-play")).toBeHidden();
  });
});
