import type { Page } from "@playwright/test";

/**
 * Open a plugin's editor the way a reader does: the session header's plugins menu, then the item
 * carrying that editor contribution's title. A scenario that never enabled the plugin has a menu
 * with no such item and this times out -- which is the right failure.
 */
export async function openPluginEditor(page: Page, title: string): Promise<void> {
  await page.getByRole("button", { name: "Plugins", exact: true }).click();
  await page.getByRole("menuitem", { name: title, exact: true }).click();
}

/** Asset Studio, by name. */
export async function openAssetStudio(page: Page): Promise<void> {
  await openPluginEditor(page, "Asset Studio");
}

/** Open Godot Design the same way: the plugins menu, then its editor contribution's title. */
export async function openGodotDesign(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Plugins", exact: true }).click();
  await page.getByRole("menuitem", { name: "Godot Design", exact: true }).click();
}
