import type { Page } from "@playwright/test";

/** Open plugins from the store, the shared entry point for sessions and projects. */
export async function openPluginStore(page: Page): Promise<void> {
  if (await page.getByRole("dialog", { name: "Plugin Store", exact: true }).isVisible()) return;
  await page.getByRole("button", { name: "Switch machine" }).click();
  await page.getByRole("menuitem", { name: "Plugin Store", exact: true }).click();
}

export async function openPluginEditor(page: Page, title: string): Promise<void> {
  await openPluginStore(page);
  await page.getByRole("button", { name: `Open ${title}`, exact: true }).click();
}

export async function openAssetStudio(page: Page): Promise<void> {
  await openPluginEditor(page, "2D Asset Studio");
}

/** Open UI Studio the same way: the store, then its Open action. */
export async function openUiStudio(page: Page): Promise<void> {
  await openPluginEditor(page, "UI Studio");
}
