import type { Locator, Page } from "@playwright/test";

/**
 * Open the editor group's "More Actions…" menu, which in buddy mode is also the conversation's: the
 * hoisted header contributes its items there rather than drawing a "…" of its own
 * (`workbench/sessionTitleMenu.ts`). `scope` narrows it to one group's strip.
 */
export async function openGroupMenu(page: Page, scope: Locator = page.locator("body")): Promise<void> {
  await scope.locator(".editor-actions").getByRole("button", { name: "More Actions..." }).first().click();
}

/** An item in the open group menu, by its exact label. */
export function groupMenuItem(page: Page, name: string): Locator {
  return page.getByRole("menuitem", { name, exact: true });
}

/**
 * Choose an item in the open group menu. Hover and Enter rather than a click: VS Code's context menu
 * acts on keyboard selection reliably, and a synthetic click can land before the menu is armed and
 * leave it open (`tab-long-title.spec.ts` met the same thing).
 */
export async function chooseGroupMenuItem(page: Page, name: string): Promise<void> {
  await groupMenuItem(page, name).hover();
  await page.keyboard.press("Enter");
}
