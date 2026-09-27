import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

const names = ["2D Asset Studio", "3D Asset Studio", "UI Studio", "Godot Play", "Gear Zero Sync", "Gear Zero Assets", "Gear Zero Assistant", "Desktop Pet", "Gear Zero Theme"];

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
    await page.getByRole("button", { name: `Installed · ${names.length}` }).click();
    for (const name of names) await expect(catalog.getByText(name, { exact: true })).toBeVisible();
    // Every roster entry here is a bundled package, and each card says so.
    await expect(catalog.getByText("Bundled", { exact: true })).toHaveCount(names.length);
    const glyphs = await catalog.locator('button:first-of-type > span[aria-hidden] > svg').evaluateAll((els) => els.map((el) => el.innerHTML));
    expect(glyphs).toHaveLength(names.length);
    expect(new Set(glyphs).size).toBe(names.length);
  });
}

// A contribution title is plugin-authored and can be long. `flex-wrap` only moves whole buttons,
// so a button that cannot wrap its own label runs past the indented card at a narrow width.
test("a long action label wraps inside its card at 320px", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 1000 });
  await gotoScenario(page, "plugin-store-installed");
  const catalog = page.getByRole("list", { name: "Plugin Store", exact: true });
  const card = catalog.getByRole("listitem").filter({ has: page.getByText(names[0]!, { exact: true }) });
  const action = card.getByRole("button").last();
  await action.evaluate((el) => { el.textContent = "Open theextremelylongcontributiontitlewithnospacesorhyphensatall"; });
  const cardBox = (await card.boundingBox())!;
  const actionBox = (await action.boundingBox())!;
  expect(actionBox.x + actionBox.width).toBeLessThanOrEqual(cardBox.x + cardBox.width + 1);
  expect(await action.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
});

/*
  The other icon path, which no bundled manifest exercises: a package whose manifest names no glyph
  this build ships. The daemon reports the `icon.svg` it found at the package *root* -- discovered,
  never declared -- and `PluginIcon` draws those bytes as an `<img>` on a `blob:` URL it minted from
  what the machine streamed. The scenario's sideloaded UI Studio is that package.

  Waited for rather than sampled: the image arrives after a read, and a count taken before it lands
  would pass on the fallback glyph alone.
*/
test("a package with no glyph of its own draws the icon file its machine holds", async ({ page }) => {
  await gotoScenario(page, "plugin-store-not-loaded");
  const catalog = page.getByRole("list", { name: "Plugin Store", exact: true });
  const card = catalog.getByRole("listitem").filter({ has: page.getByText("UI Studio", { exact: true }) });
  const image = card.locator('img[data-testid="plugin-icon-image"]');
  await expect(image).toHaveCount(1);
  expect(await image.getAttribute("src")).toMatch(/^blob:/);
  // The bytes behind the URL are the package's own SVG document -- `PluginIcon` swaps a picture that
  // fails to decode for the glyph, so an `<img>` that stayed put is one that drew.
  const picture = await image.evaluate(async (el) => (await fetch((el as HTMLImageElement).src)).text());
  expect(picture).toContain("<svg");
  // And every other card, whose manifest does name a glyph, still draws it rather than a file.
  await expect(catalog.locator('img[data-testid="plugin-icon-image"]')).toHaveCount(1);
});
