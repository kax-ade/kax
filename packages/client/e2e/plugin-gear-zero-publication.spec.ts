import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const locale of ["zh-CN", "en"]) test.describe(`publication in ${locale}`, () => {
  test.use({ locale });
for (const width of [1280, 390]) test(`publication choices and result ${locale} at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width: Math.max(1100, width + 440), height: 1100 });
  await gotoScenario(page, "buddy-gear-zero-sync");
  const iframe = page.locator('iframe[title="Gear Zero Sync"]'), view = iframe.contentFrame();
  await iframe.evaluate((el, width) => el.style.setProperty("width", `${width}px`, "important"), width);
  await expect(view.locator("#upload-open")).toBeVisible();
  await expect(view.locator("#upload-open")).toContainText(locale === "en" ? "Upload" : "上传");
  await expect(view.locator("#cloud-open")).toBeVisible();
  await expect(view.locator("#configuration")).toBeHidden();
  await iframe.screenshot({ path: `screenshots/sync-home-${locale}-${width}.png` });
  await view.locator("#upload-open").click();
  await page.evaluate(() => {
    const canvas = document.createElement("canvas"); canvas.width = 512; canvas.height = 288;
    const context = canvas.getContext("2d")!; context.fillStyle = "#164b3c"; context.fillRect(0, 0, 512, 288);
    context.fillStyle = "#e2efbf"; context.font = "bold 36px sans-serif"; context.fillText("Pond & Plate", 48, 150);
    const cover = { assetId: "cover-original", url: "/cover", dataUrl: canvas.toDataURL("image/jpeg"), language: "en", title: "Pond & Plate" };
    window.__gearZeroSyncFixture!({ projectId: "publication-fixture", phase: "ready", action: "push", operation: "completed", content: { language: "en", supportedLanguages: ["en", "zh", "ja"], englishEntry: "auto" },
      publication: { uploadedVersion: { id: "v2", number: 2 }, publishedVersion: { id: "v1", number: 1 }, cover, publicCover: cover,
        previewUrl: "/preview/v2", pageUrl: "/play/share", english: { contentLanguage: "en", entry: "index.html", rendition: false } } }, false);
  });
  await view.locator("#inspect").click();
  await view.locator("#publication-options summary").click();
  await expect(view.locator("#cover-mode")).toHaveValue("preserve");
  await expect(view.locator("#content-language")).toHaveValue("en");
  await expect(view.locator("#cover-preview")).toBeVisible();
  await expect.poll(() => view.locator("#cover-preview").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  await view.locator("#publication-options").scrollIntoViewIfNeeded();
  await iframe.screenshot({ path: `screenshots/sync-options-${locale}-${width}.png` });
  await view.locator("#cover-mode").selectOption("generate");
  await expect(view.locator("#cover-language-wrap")).toBeVisible();
  await view.locator("#cover-mode").selectOption("preserve");
  await expect(view.locator("#publication-versions")).toContainText("Version 2");
  await expect(view.locator("#publication-versions")).toContainText("Version 1");
  await view.locator("#publication-result").scrollIntoViewIfNeeded();
  await iframe.screenshot({ path: `screenshots/sync-publication-${locale}-${width}.png` });
  expect(await view.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});
});
