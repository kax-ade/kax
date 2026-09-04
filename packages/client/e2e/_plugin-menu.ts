import type { Page } from "@playwright/test";

/**
 * Open Asset Studio the way a reader does: the session header's plugins menu, then its item. The
 * item is an enabled editor contribution's title, so a scenario that never enabled the plugin has
 * a menu with no such item and this times out -- which is the right failure.
 */
export async function openAssetStudio(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Plugins", exact: true }).click();
  await page.getByRole("menuitem", { name: "Asset Studio", exact: true }).click();
}

/** Open UI Studio the same way: the plugins menu, then its editor contribution's title. */
export async function openGodotDesign(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Plugins", exact: true }).click();
  await page.getByRole("menuitem", { name: "UI Studio", exact: true }).click();
}
