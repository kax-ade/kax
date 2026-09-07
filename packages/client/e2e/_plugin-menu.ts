import type { Page } from "@playwright/test";

/**
 * Open Asset Studio the way a reader does: the session header's plugins menu, then its item. The
 * item is an enabled editor contribution's title, so a scenario that never enabled the plugin has
 * a menu with no such item and this times out -- which is the right failure.
 */
export async function openPluginEditor(page: Page, title: string): Promise<void> {
  await page.getByRole("button", { name: "Plugins", exact: true }).click();
  await page.getByRole("menuitem", { name: title, exact: true }).click();
}

export async function openAssetStudio(page: Page): Promise<void> {
  await openPluginEditor(page, "2D Asset Studio");
}

/** Open UI Studio the same way: the plugins menu, then its editor contribution's title. */
export async function openUiStudio(page: Page): Promise<void> {
  await openPluginEditor(page, "UI Studio");
}
