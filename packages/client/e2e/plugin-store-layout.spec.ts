import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";
import { BUNDLED_PLUGIN_ROSTER } from "../src/scenarios/pluginRoster.js";

/**
 * The bundled packages the scenario seeds, read from the roster itself.
 *
 * **Not a literal list, and that is the fix rather than a tidy-up.** This file carried nine names
 * written out by hand, and the click below asked the page for `Installed · 9` — a button the page
 * had stopped drawing. `plugins/` gained `cadre.core` and `cadre.git-panel` in #1169, so the store
 * drew eleven, and every case here then failed on every commit: three minutes of timeout apiece, at
 * each width, for a page that was correct. `plugin-store-installed` seeds `BUNDLED_PLUGIN_ROSTER`
 * (`registry.tsx`), so the roster is what is on the page by construction; a copy of its length can
 * only ever describe the roster of the day it was typed.
 */
const names = BUNDLED_PLUGIN_ROSTER.map((plugin) => plugin.manifest.name);

for (const width of [320, 720, 1280]) {
  test(`store names and actions remain readable at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    await gotoScenario(page, "plugin-store-installed");
    const catalog = page.getByRole("list", { name: "Plugin Store", exact: true });
    // A wide app can contain a narrow store beside the sidebar or another editor group.
    if (width === 1280) await catalog.evaluate((el) => { el.parentElement!.parentElement!.style.maxWidth = "640px"; });
    for (const name of names) {
      const details = catalog.getByRole("button", { name: `View details for ${name}`, exact: true });
      const title = details.getByText(name, { exact: true });
      await expect(title).toBeVisible();
      expect(await title.evaluate((el) => {
        const range = document.createRange(); range.selectNodeContents(el);
        const box = el.getBoundingClientRect();
        return [...range.getClientRects()].every((r) => r.left >= box.left - 1 && r.right <= box.right + 1 && r.bottom <= box.bottom + 1);
      }), `${name} must paint its entire name within its available space`).toBe(true);
      const card = catalog.getByRole("listitem").filter({ has: page.getByRole("button", { name: `View details for ${name}`, exact: true }) });
      const cardDetails = card.getByRole("button").first();
      const action = card.getByRole("button").last();
      const detailBox = (await cardDetails.boundingBox())!;
      const actionBox = (await action.boundingBox())!;
      expect(actionBox.y).toBeGreaterThanOrEqual(detailBox.y + detailBox.height);
      expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
    await page.getByRole("button", { name: `Installed · ${names.length}` }).click();
    for (const name of names) {
      const details = catalog.getByRole("button", { name: `View details for ${name}`, exact: true });
      await expect(details.getByText(name, { exact: true })).toBeVisible();
    }
    // Every roster entry here is a bundled package, and each card says so.
    await expect(catalog.getByText("Bundled", { exact: true })).toHaveCount(names.length);
    const glyphs = await catalog.locator('button:first-of-type > span[aria-hidden] > svg').evaluateAll((els) => els.map((el) => el.innerHTML));
    expect(glyphs).toHaveLength(names.length);
    /*
      **The art each *glyph name* draws, which is the invariant `icon.glyph` actually carries** — a
      manifest names a glyph, it does not carry one, so "name -> art" is a lookup in `PluginIcon`'s
      table and the property to hold is that the lookup is a **function** (one art per name) and
      **injective** (two names never collide on one).

      What stood here was `new Set(glyphs).size === names.length`, i.e. "every card draws different
      art". That held only while the roster was nine packages naming nine different glyphs, and it is
      false by design the moment two reuse one: `PluginIcon`'s table is keyed by name, so
      `cadre.core` and `cadre.ui-studio` both draw `interface`, and `cadre.gear-zero-assets` and
      `cadre.git-panel` both draw `library` (#1169) — eleven packages drawing nine pieces of art.

      **Counting distinct drawings is not enough once sharing is allowed**, and that is the subtle
      half. Eleven cards drawing nine pictures passes whether or not each card draws the *right* one,
      so a card that silently fell back to the wrong glyph would keep the count at nine and go green,
      for exactly the reason the old form was wrong. Grouping by the name the manifest declares is
      what makes the assertion about the mapping rather than about its cardinality: a name drawn
      as some *other* name's art fails the first check, and two names resolving to one picture fails
      the second. Both were exercised: the old form fails at `Expected: 11 / Received: 9` on today's
      roster, and rendering `cadre.core` as Godot Play's art — a swap that keeps nine distinct
      drawings — fails this one and passes the count.
    */
    const drawingByGlyph = new Map<string, string>();
    for (const plugin of BUNDLED_PLUGIN_ROSTER) {
      const glyph = plugin.manifest.icon?.glyph;
      if (glyph === undefined) continue;
      const card = catalog.getByRole("listitem").filter({ has: page.getByRole("button", { name: `View details for ${plugin.manifest.name}`, exact: true }) });
      const drawing = await card.locator('button:first-of-type > span[aria-hidden] > svg').evaluate((el) => el.innerHTML);
      const seen = drawingByGlyph.get(glyph);
      if (seen === undefined) drawingByGlyph.set(glyph, drawing);
      else expect(drawing, `${plugin.manifest.name} names the "${glyph}" glyph, so it must draw what every other "${glyph}" plugin draws`).toBe(seen);
    }
    expect(new Set(drawingByGlyph.values()).size, "two glyph names resolving to one drawing means the table collided").toBe(drawingByGlyph.size);
  });
}

// A contribution title is plugin-authored and can be long. `flex-wrap` only moves whole buttons,
// so a button that cannot wrap its own label runs past the indented card at a narrow width.
test("a long action label wraps inside its card at 320px", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 1000 });
  await gotoScenario(page, "plugin-store-installed");
  const catalog = page.getByRole("list", { name: "Plugin Store", exact: true });
  const card = catalog.getByRole("listitem").filter({ has: page.getByRole("button", { name: `View details for ${names[0]!}`, exact: true }) });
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
  const card = catalog.getByRole("listitem").filter({ has: page.getByRole("button", { name: "View details for UI Studio", exact: true }) });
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

/*
  A package that *arrived* and could not be read, which is not the same list as a directory the
  daemon refused -- and used to be no list at all.

  It renders through the real tolerant reader path: the scenario seeds the store's `pluginsUnreadable`
  exactly as `MachinePluginsResult.unreadable` fills it, and the client that refused a contribution
  kind is the client that says so. The two producers share one section because to a person they are
  one fact, and the reader-side rows carry **no Delete**: this page never learned a directory for
  them, so a button could only refuse.
*/
test("a package the client could not read is named, with no directory to delete", async ({ page }) => {
  await gotoScenario(page, "plugin-store-not-loaded");
  const section = page.getByRole("region", { name: "Not loaded" });
  await expect(section).toBeVisible();
  // The daemon's two directories and the reader's three entries, in one list.
  const rows = section.getByRole("listitem");
  await expect(rows).toHaveCount(5);
  // The category in the reader's own language, not a raw enum member -- per row, because the daemon's
  // rows below carry categories of their own and the same sentence can appear on both sides.
  await expect(rows.nth(0).getByText("Made for a newer version of CADRE — update to read this package.")).toBeVisible();
  await expect(rows.nth(1).getByText("This package's manifest could not be read.")).toBeVisible();
  await expect(rows.nth(2).getByText("This package is missing a file its manifest names.")).toBeVisible();
  // The daemon's own rows lead with their category, then keep the daemon's sentence verbatim.
  await expect(rows.nth(4).getByText("This package needs a different version of CADRE.")).toBeVisible();
  await expect(rows.nth(4).getByText(/does not admit this CADRE/)).toBeVisible();
  // Named by what the failed document gave up, down to the last resort.
  await expect(section.getByText("Timeline", { exact: true })).toBeVisible();
  await expect(section.getByText("cadre.timeline", { exact: true })).toBeVisible();
  await expect(section.getByText("A plugin", { exact: true })).toBeVisible();
  // Only the daemon's rows offer Delete -- two of them, and nothing on the reader's three.
  await expect(rows.nth(0).getByRole("button")).toHaveCount(0);
  await expect(section.getByRole("button", { name: /Delete/ })).toHaveCount(2);
});
