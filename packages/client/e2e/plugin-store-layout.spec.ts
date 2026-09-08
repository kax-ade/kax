import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

const names = ["2D Asset Studio", "3D Asset Studio", "UI Studio", "Godot Play", "Gear Zero Sync", "Desktop Pet", "Gear Zero Theme"];

for (const width of [320, 720, 1280]) {
  test(`store names and actions remain readable at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    await gotoScenario(page, "plugin-store-installed");
    const catalog = page.getByRole("list", { name: "Plugin Store", exact: true });
    // A wide app can contain a narrow store beside the sidebar or another editor group.
    if (width === 1280) await catalog.evaluate((el) => { el.parentElement!.parentElement!.style.maxWidth = "640px"; });
    for (const name of names) {
      const title = catalog.getByText(name, { exact: true });
      await expect(title).toBeVisible();
      expect(await title.evaluate((el) => {
        const range = document.createRange(); range.selectNodeContents(el);
        const box = el.getBoundingClientRect();
        return [...range.getClientRects()].every((r) => r.left >= box.left - 1 && r.right <= box.right + 1 && r.bottom <= box.bottom + 1);
      }), `${name} must paint its entire name within its available space`).toBe(true);
      const card = catalog.getByRole("listitem").filter({ has: page.getByText(name, { exact: true }) });
      const details = card.getByRole("button").first();
      const action = card.getByRole("button").last();
      const detailBox = (await details.boundingBox())!;
      const actionBox = (await action.boundingBox())!;
      expect(actionBox.y).toBeGreaterThanOrEqual(detailBox.y + detailBox.height);
      expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
    const installed = page.getByRole("region", { name: "Installed on Studio Workstation" });
    for (const name of names) await expect(installed.getByText(name, { exact: true })).toBeVisible();
    // Every roster entry here is a bundled package, and the tile and the card each say so.
    await expect(installed.getByText("Bundled", { exact: true })).toHaveCount(names.length);
    await expect(catalog.getByText("Bundled", { exact: true })).toHaveCount(names.length);
    /*
      One piece of artwork per card, and no two alike. Six packages ship an `icon.svg`, which the
      scenario's asset source serves from `plugins/<dir>/dist/` and `PluginIcon` draws as an `<img>`
      on a `blob:` URL it minted; gear-zero-sync names no icon and wears the Lucide glyph for its
      first contribution's kind instead. Waited for rather than sampled: the images arrive after a
      fetch, and a count taken before it lands would pass on fallbacks alone.
    */
    const artwork = catalog.locator('button:first-of-type > span[aria-hidden]');
    await expect(artwork).toHaveCount(names.length);
    const images = artwork.locator('img[data-testid="plugin-icon-image"]');
    await expect(images).toHaveCount(names.length - 1);
    await expect(artwork.locator('svg[data-testid="plugin-icon-fallback"]')).toHaveCount(1);
    for (const src of await images.evaluateAll((els) => els.map((el) => (el as HTMLImageElement).src))) expect(src).toMatch(/^blob:/);
    // The bytes behind each URL are a distinct SVG document -- `PluginIcon` swaps a picture that
    // fails to decode for the glyph, so six `<img>`s that stayed put are six that drew.
    const pictures = await images.evaluateAll(async (els) => Promise.all(els.map(async (el) => {
      const response = await fetch((el as HTMLImageElement).src);
      return response.text();
    })));
    for (const picture of pictures) expect(picture).toContain("<svg");
    expect(new Set(pictures).size).toBe(names.length - 1);
  });
}
