/**
 * **The registry, as the Plugin Store draws it** — the catalog, *Get*, *Update*, and the failure
 * that must not take the page down.
 *
 * The scenarios behind this file stub the **`fetch`**, not the client: `createRegistryClient` runs
 * for real, so every row here has been through the zod parse, the deadline and the URL joining that
 * stand between a remote service and this page. A stubbed client would prove that this file can
 * build objects.
 *
 * # Why the assertions are about outcomes and not about calls
 *
 * A contribution is offerable **iff** its plugin is in the app-wide `installedPlugins` set *and*
 * enabled on the machine (`workbench/pluginScope.ts`). The daemon's install writes only the machine
 * bit; the Store's success path is what records the app layer. So "the install command was sent" is
 * not the property worth checking — a *Get* that sent it and skipped the app record leaves the
 * package installed, enabled, and offered by nothing, which reads exactly like an install that
 * silently failed. The assertion is therefore that the package joins the **Installed** strip, which
 * `isPluginInstalled` gates. (Falsified by deleting `setPluginInstalled` from `addPackage`: the tile
 * never appears and this file goes red while the wire record stays identical.)
 */
import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";
import { BUNDLED_PLUGIN_ROSTER } from "../src/scenarios/pluginRoster.js";

/** Every source the page put on the wire, as the scenario's stub recorded it. */
async function sent(page: import("@playwright/test").Page): Promise<string[]> {
  return page.evaluate(() => window.__cadrePluginInstalls ?? []);
}

test.describe("the plugin registry's catalog", () => {
  test("lists published packages with their publisher and version, and offers Get", async ({ page }) => {
    await gotoScenario(page, "plugin-store-catalog");
    const catalog = page.getByRole("list", { name: "Plugin Store", exact: true });
    await expect(catalog.getByRole("listitem")).toHaveCount(BUNDLED_PLUGIN_ROSTER.length + 3);

    const sprite = catalog.getByRole("listitem").filter({ hasText: "Sprite Tools" });
    await expect(sprite.getByText("by acme")).toBeVisible();
    await expect(sprite.getByText("v1.2.0")).toBeVisible();
    await expect(sprite.getByText("Slice, pack and re-index sprite sheets without leaving the editor.")).toBeVisible();

    /*
      **Get, never Install.** The Store already spends Install/Uninstall on the app-wide layer, and a
      catalog row that borrowed the word would make the two indistinguishable on one page. Asserted
      as an absence as well as a presence, because a regression here is a rename.
    */
    await expect(sprite.getByRole("button", { name: "Get Sprite Tools 1.2.0 from the registry" })).toBeEnabled();
    await expect(sprite.getByRole("button", { name: /^Install / })).toHaveCount(0);

    // A release this daemon could not load says so instead of offering a button whose only outcome
    // would be the daemon's refusal.
    const shader = catalog.getByRole("listitem").filter({ hasText: "Shader Lab" });
    await expect(shader.getByRole("note", { name: "Shader Lab 3.0.0 needs a newer version of CADRE" })).toBeVisible();
    await expect(shader.getByRole("button", { name: /^Get Shader Lab/ })).toBeDisabled();
  });

  test("Get confirms the package by name and digest, then records it as installed", async ({ page }) => {
    await gotoScenario(page, "plugin-store-catalog");
    const catalog = page.getByRole("list", { name: "Plugin Store", exact: true });
    await catalog.getByRole("button", { name: "Get Sprite Tools 1.2.0 from the registry" }).click();

    /*
      The confirmation a registry install can finally fill in. A file or a URL has none of this --
      nobody in this window has opened the archive -- but a registry answered a version document
      before this opened, so there is a name, a publisher, a version and the digest the daemon will
      verify. The registry itself is still named beside them: a display name a stranger's registry
      chose is not evidence of anything.
    */
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("Add this plugin package?")).toBeVisible();
    const details = dialog.getByTestId("plugin-install-details");
    await expect(details).toContainText("Sprite Tools");
    await expect(details).toContainText("acme");
    await expect(details).toContainText("1.2.0");
    await expect(details).toContainText("9f2c4e1b7a5d8036c1e4b9a27f0d3c68e5a1b4d79c0e2f8a36b5d1c7e9048af2");
    // And what its manifest declares, by the Store's own labels, before anything is fetched (#1103).
    await expect(details.getByTestId("plugin-install-permissions").getByRole("listitem"))
      .toHaveText(["Storage", "Network", "Session data"]);
    await expect(dialog.getByText("https://registry.example", { exact: true })).toBeVisible();

    await dialog.getByRole("button", { name: "Add", exact: true }).click();
    // Radix aria-hides the page behind an open dialog, so its closure is asserted before anything
    // else is looked for -- otherwise "no such element" would read as the Store having broken.
    await expect(dialog).toHaveCount(0);

    // What went on the wire: the `registry` source, with the base the setting names.
    expect(await sent(page)).toEqual([
      JSON.stringify({ kind: "registry", registry: "https://registry.example", pluginId: "acme.sprite-tools", version: "1.2.0" }),
    ]);

    /*
      **The assertion this file is for.** A card's Uninstall is `isPluginInstalled`, which is the
      app-wide record; a Get that installed on the machine and skipped it leaves the package offered
      by nothing at all, with no visible difference from a failed install.
    */
    const machineCatalog = page.getByRole("list", { name: "Plugin Store", exact: true });
    await expect(machineCatalog.getByRole("button", { name: "Uninstall Sprite Tools" })).toBeVisible();
  });

  test("an unreachable registry costs one quiet line and nothing else", async ({ page }) => {
    await gotoScenario(page, "plugin-store-catalog-offline");
    await expect(page.getByTestId("plugin-catalog-unreachable")).toHaveText("The registry could not be reached.");
    await expect(page.getByRole("heading", { name: "From the registry" })).toHaveCount(0);

    /*
      And everything above it still works. Not "the page rendered": a thrown error inside an effect
      unmounts the tree, so the check is that the machine's own lists are there *and that their
      buttons still act* -- the Store is fully usable while the registry is not.
    */
    await expect(page.getByRole("alert")).toHaveCount(0);
    const machineCatalog = page.getByRole("list", { name: "Plugin Store", exact: true });
    await expect(machineCatalog.getByText("2D Asset Studio", { exact: true })).toBeVisible();
    /*
      One row per bundled package, **read from the roster rather than written down**. The literal it
      replaced was 9, and it stayed 9 when `plugins/` gained `cadre.core` and `cadre.git-panel`
      (#1169): the store drew eleven and this went red on every commit, for a page that was right.
      The scenario seeds exactly `BUNDLED_PLUGIN_ROSTER` (see `plugin-store-catalog-offline`), so the
      roster *is* the expected count — and a hard-coded copy can only ever say what the roster said
      on the day somebody typed it.
    */
    await expect(machineCatalog.getByRole("listitem")).toHaveCount(BUNDLED_PLUGIN_ROSTER.length);
    await machineCatalog.getByRole("button", { name: "Disable 2D Asset Studio" }).click();
    await expect(machineCatalog.getByRole("button", { name: "Enable 2D Asset Studio" })).toBeVisible();
  });

  test("an outdated registry package offers Update, through the same confirmation", async ({ page }) => {
    await gotoScenario(page, "plugin-store-update");
    const machineCatalog = page.getByRole("list", { name: "Plugin Store", exact: true });
    const row = machineCatalog.getByRole("listitem").filter({ hasText: "Sprite Tools" });
    await expect(row).toHaveCount(1);
    await expect(page.getByRole("button", { name: /^Get Sprite Tools/ })).toHaveCount(0);
    await row.getByRole("button", { name: "Update Sprite Tools to 1.2.0 from the registry" }).click();

    // Replacing running software is not a quieter operation than adding it, so it is the same dialog.
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("Add this plugin package?")).toBeVisible();
    await expect(dialog.getByTestId("plugin-install-details")).toContainText("1.2.0");
    await dialog.getByRole("button", { name: "Add", exact: true }).click();
    await expect(dialog).toHaveCount(0);

    expect(await sent(page)).toEqual([
      JSON.stringify({ kind: "registry", registry: "https://registry.example", pluginId: "acme.sprite-tools", version: "1.2.0" }),
    ]);
    // The row now carries the new version and no longer offers an update.
    await expect(row.getByRole("button", { name: /^Update Sprite Tools/ })).toHaveCount(0);
  });

  /** Nothing installs on its own: opening the Store reads the catalog and stops there. */
  test("opening the Store installs nothing by itself", async ({ page }) => {
    await gotoScenario(page, "plugin-store-update");
    await expect(page.getByRole("list", { name: "Plugin Store", exact: true })).toBeVisible();
    expect(await sent(page)).toEqual([]);
  });

  for (const width of [390, 1280]) {
    test(`combines Installed and Official with an exclusive type filter at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await gotoScenario(page, "plugin-store-catalog");
      const list = page.getByRole("list", { name: "Plugin Store", exact: true });
      await expect(list.getByText("Sprite Tools", { exact: true })).toBeVisible();
      const filters = page.getByRole("group", { name: "Filter by contribution type" });
      const official = filters.getByRole("button", { name: /^Official/ });
      const installed = filters.getByRole("button", { name: /^Installed/ });
      const editor = filters.getByRole("button", { name: "Editor", exact: true });
      await official.click();
      await installed.click();
      await editor.click();
      await expect(official).toHaveAttribute("aria-pressed", "true");
      await expect(installed).toHaveAttribute("aria-pressed", "true");
      await expect(editor).toHaveAttribute("aria-pressed", "true");
      await expect(list.getByText("Sprite Tools", { exact: true })).toHaveCount(0);
      await expect(list.getByText("2D Asset Studio", { exact: true })).toBeVisible();
      await page.screenshot({ path: `screenshots/plugin-store-combined-filters-${width}.png`, fullPage: true });
      await official.click();
      await installed.click();
      await expect(editor).toHaveAttribute("aria-pressed", "true");
      await filters.getByRole("button", { name: "All", exact: true }).click();
      await expect(list.getByText("Sprite Tools", { exact: true })).toBeVisible();
      await expect(page.getByRole("heading", { name: "Official plugins" })).toHaveCount(0);
      await page.screenshot({ path: `screenshots/plugin-store-unified-${width}.png`, fullPage: true });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    });
  }
});
