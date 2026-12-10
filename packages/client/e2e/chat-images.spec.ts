/**
 * Images in the chat (#1026), in a real browser.
 *
 * The unit tests prove what is read and from where; what only this can prove is that the bytes the
 * seam returned actually paint (`naturalWidth > 0`) from a `blob:` URL, that the lightbox is a
 * modal over the app rather than a tab, and that "Open in new tab" makes a real workbench tab in
 * buddy mode's right group.
 *
 * `serial`: the buddy case restores a persisted editor layout, like `mcp-column.spec.ts`.
 */
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

test.describe.serial("chat images", () => {
  test("a Codex clipboard path paints beside the user prompt", async ({ page }) => {
    await gotoScenario(page, "chat-images", { query: { codexClipboard: "1" } });
    const preview = page.getByRole("button", { name: /codex-clipboard\.svg/i }).first();
    await expect(preview).toBeVisible();
    await expect(preview.locator("img")).toHaveJSProperty("complete", true);
    expect(await preview.locator("img").evaluate((node: HTMLImageElement) => node.naturalWidth)).toBeGreaterThan(0);
    await page.screenshot({ path: "screenshots/codex-clipboard-preview.png" });
  });
  test("every image paints from a blob: URL, and a refused read is an error tile", async ({ page }) => {
    await gotoScenario(page, "chat-images");

    // Attachment + markdown chart + three turn images, and the refused one.
    await expect(page.locator("[data-chat-image=ready]")).toHaveCount(5);
    await expect(page.locator("[data-chat-image=error]")).toHaveCount(1);
    await expect(page.locator("[data-chat-image=error]")).toContainText("No permission to read this image");

    const sources = await page.locator("[data-chat-image-img]").evaluateAll((imgs) =>
      imgs.map((img) => ({ src: (img as HTMLImageElement).src, width: (img as HTMLImageElement).naturalWidth })),
    );
    expect(sources).toHaveLength(5);
    for (const { src, width } of sources) {
      expect(src.startsWith("blob:")).toBe(true);
      expect(width).toBeGreaterThan(0);
    }

    const strip = page.locator("[data-turn-summary-section=images]");
    await expect(strip).toContainText("3 images");
    await expect(strip.locator("[data-chat-image=ready]")).toHaveCount(3);

    // Reserved space: an inline tile is its fixed height whatever the image's shape.
    const box = await page.locator("[data-chat-image-size=inline][data-chat-image=ready]").first().boundingBox();
    expect(box?.height).toBe(240);

    // Image tiles do not attach a native browser `title` hover popup.
    await expect(page.locator("[data-chat-image=ready] button[data-chat-image-open]").first()).not.toHaveAttribute("title");

    // Ready thumbnails hug their image tightly without extra vertical letterbox bars.
    const thumb = strip.locator("[data-chat-image-size=thumb][data-chat-image=ready]").first();
    const [thumbBox, imgBox] = await Promise.all([
      thumb.boundingBox(),
      thumb.locator("[data-chat-image-img]").boundingBox(),
    ]);
    expect(thumbBox).not.toBeNull();
    expect(imgBox).not.toBeNull();
    expect(Math.abs((thumbBox!.height - 2) - imgBox!.height)).toBeLessThanOrEqual(2);
  });

  test("the lightbox opens over the app, walks the turn's images and closes", async ({ page }) => {
    await gotoScenario(page, "chat-images");
    const strip = page.locator("[data-turn-summary-section=images]");
    await expect(strip.locator("[data-chat-image=ready]")).toHaveCount(3);

    await strip.locator("[data-chat-image=ready] button:not([data-chat-image-panel])").first().click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("1 of 3");
    const image = dialog.locator("[data-lightbox-image]");
    await expect(image).toBeVisible();
    // Fit to the window.
    const viewport = page.viewportSize()!;
    const fitted = await image.boundingBox();
    expect(fitted!.width).toBeLessThanOrEqual(viewport.width);
    expect(fitted!.height).toBeLessThanOrEqual(viewport.height);

    await page.keyboard.press("ArrowRight");
    await expect(dialog).toContainText("2 of 3");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowLeft");
    await expect(dialog).toContainText("3 of 3");

    await page.getByRole("button", { name: "Actual size" }).click();
    await expect(image).toHaveAttribute("data-lightbox-zoom", "actual");

    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    // Focus goes back to the tile that opened it without painting an inset button outline.
    const trigger = strip.locator("[data-chat-image=ready] button[data-chat-image-open]").first();
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveCSS("outline-style", "none");
  });

  test("Open in new tab makes an image tab in the right group", async ({ page }) => {
    await gotoScenario(page, "buddy-chat-images");
    await expect(page.locator(".editor-group-container")).toHaveCount(1);
    const tile = page.locator("[data-turn-summary-section=images] [data-chat-image=ready]").nth(1);
    await expect(tile).toBeVisible();
    await tile.hover();
    await tile.getByRole("button", { name: "Open in new tab" }).click();

    await expect(page.locator(".editor-group-container")).toHaveCount(2);
    const pane = page.locator("[data-cadre-image-pane]");
    await expect(pane).toHaveCount(1);
    const img = pane.locator("[data-image-pane-img]");
    await expect(img).toBeVisible();
    expect(await img.evaluate((el) => (el as HTMLImageElement).src.startsWith("blob:"))).toBe(true);
    await expect(page.locator(".tabs-container .tab", { hasText: "frames.svg" })).toHaveCount(1);
    // The tab says which file it is, as a file tab does: its whole path on hover (owner, 2026-10-22).
    await page.locator(".tabs-container .tab", { hasText: "frames.svg" }).hover();
    await expect(page.locator(".workbench-hover, .monaco-hover").filter({ hasText: /\/frames\.svg/ }).first()).toBeVisible();

    // A second press is a focus, not a second tab.
    await tile.hover();
    await tile.getByRole("button", { name: "Open in new tab" }).click();
    await expect(page.locator("[data-cadre-image-pane]")).toHaveCount(1);
  });
});
