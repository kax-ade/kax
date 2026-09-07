import { test, expect } from "./_fixtures.js";
import { openPixelStudio, pixelStudio, canvasPixels, downloadedBytes, decodePng } from "./_aseprite.js";
import { gotoScenario } from "./_ready.js";

test.describe("Pixel Studio integration and layout", () => {
  test("opens the installed editor from the real plugins menu with scripts-only sandbox", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
    await gotoScenario(page, "buddy-aseprite-pane");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await page.getByRole("button", { name: "Plugins", exact: true }).click();
    await expect(page.getByRole("menuitem", { name: "2D Asset Studio", exact: true })).toBeVisible();
    await page.getByRole("menuitem", { name: "Pixel Studio", exact: true }).click();
    const frame = page.locator('iframe[title="Pixel Studio"]');
    await expect(frame).toHaveCount(1);
    await expect(frame).toHaveAttribute("title", "Pixel Studio");
    await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
    const studio = pixelStudio(page);
    await expect(studio.getByRole("heading", { name: "Pixel Studio", exact: true })).toBeVisible();
    await expect(studio.getByLabel("Pixel canvas", { exact: true })).toBeVisible();
    const pixels = await canvasPixels(studio.getByLabel("Pixel canvas", { exact: true }));
    const colors = new Set(Array.from({ length: pixels.length / 4 }, (_, i) => pixels.slice(i * 4, i * 4 + 4).join(",")));
    expect(colors.size).toBeGreaterThan(16);
    await expect(page.locator("[data-workbench-problem]")).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  for (const viewport of [
    { width: 1280, height: 800, scenario: "buddy-aseprite-open" },
    { width: 720, height: 800, scenario: "buddy-aseprite-open" },
    { width: 1600, height: 1000, scenario: "buddy-aseprite-dark" },
  ]) {
    test(`editor fits ${viewport.width}×${viewport.height} ${viewport.scenario.endsWith("dark") ? "dark" : "light"}`, async ({ page }, testInfo) => {
      await page.setViewportSize(viewport);
      const studio = await openPixelStudio(page, viewport.scenario);
      // A narrow window must open the plugin in the host's maximized group automatically.
      const frame = await page.locator('iframe[title="Pixel Studio"]').boundingBox();
      expect(frame).not.toBeNull();
      expect(frame!.x + frame!.width).toBeLessThanOrEqual(viewport.width);
      const studioFits = await studio.locator(".px-studio").evaluate((element) => element.getBoundingClientRect().right <= innerWidth + 1);
      expect(studioFits).toBe(true);
      const bounds = await studio.locator("html").evaluate((element) => ({
        width: element.clientWidth, scrollWidth: element.scrollWidth,
        height: element.clientHeight, scrollHeight: element.scrollHeight,
      }));
      expect(bounds.scrollWidth).toBeLessThanOrEqual(bounds.width + 1);
      expect(bounds.scrollHeight).toBeLessThanOrEqual(bounds.height + 1);
      const canvas = studio.getByLabel("Pixel canvas", { exact: true });
      const canvasFits = await canvas.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth + 1 && rect.bottom <= innerHeight + 1;
      });
      expect(canvasFits).toBe(true);
      await expect(studio.getByRole("button", { name: "PNG frame ↗", exact: true })).toBeVisible();
      await expect(studio.getByRole("button", { name: "Play animation", exact: true })).toBeVisible();
      await testInfo.attach(`pixel-studio-${viewport.width}`, { body: await page.screenshot(), contentType: "image/png" });
      // Playwright must really reach and click this control, including in the narrow stacked layout.
      const download = page.waitForEvent("download");
      await studio.getByRole("button", { name: "PNG frame ↗", exact: true }).click();
      const exported = await decodePng(page, await downloadedBytes(await download));
      expect([exported.width, exported.height]).toEqual([128, 96]);
    });
  }
});
