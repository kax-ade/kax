import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const layout of ["right", "mac"] as const) {
  test(`image preview clears the ${layout === "right" ? "Windows" : "macOS"} window controls`, async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 700 });
    await gotoScenario(page, "buddy-chat-images", { query: { windowChrome: layout } });
    const caption = page.locator(layout === "right" ? "[data-window-controls=right]" : "[data-traffic-lights]");
    await expect(caption).toHaveCount(1);
    const original = await caption.boundingBox();
    if (!original) throw new Error("No main window controls");

    await page.locator("[data-turn-summary-section=images] [data-chat-image-img]").nth(1).click();
    const preview = page.locator("[data-image-lightbox]");
    const toolbar = preview.locator("[data-lightbox-toolbar]");
    const row = await toolbar.boundingBox();
    if (!row) throw new Error("No image toolbar");
    expect(row.y).toBeGreaterThanOrEqual(original.y + original.height);
    await expect(toolbar.getByRole("button", { name: "Open in new tab" })).toBeVisible();
    if (layout === "right") {
      const close = preview.locator("[data-window-controls=right] [data-window-button=close]");
      const bounds = await close.boundingBox();
      if (!bounds) throw new Error("No preview window controls");
      expect(bounds.x + bounds.width).toBe(page.viewportSize()?.width);
      expect(await close.evaluate((button) => {
        const rect = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      })).toBe(true);
    } else {
      await expect(preview.locator("[data-window-button]")).toHaveCount(0);
      expect(original.x).toBe(0);
    }
    await page.screenshot({ path: `screenshots/image-preview-chrome-${layout}.png` });
    await page.keyboard.press("Escape");
    await expect(preview).toHaveCount(0);
  });
}
