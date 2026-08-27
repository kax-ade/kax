import { expect, type Locator, type Page } from "@playwright/test";

/**
 * Starting a chat on a named machine, from a spec's point of view.
 *
 * A one-line helper for what used to be a one-line click. The `+` sat on each machine's row until the
 * row was reduced to one line (design 2026-08-28); the per-machine way in is now an item inside that
 * machine's `...`, so every spec that wanted "a draft on Studio" grew a second click. Shared rather
 * than repeated eight times, because the next change to the menu should be one edit and not eight.
 *
 * Deliberately **not** routed through the `+` on the CHATS row, even though that is fewer clicks.
 * That button infers its target, so a spec using it would assert "a draft appeared" without pinning
 * *where* -- and it does not exist in the real workbench frame at all, where the pane's title bar is
 * VS Code's and the button is a contributed action. The machine menu works in both frames and names
 * the machine, which is what these specs are actually about.
 */

/** The `...` on one machine's header row. */
export function machineMenu(page: Page, machine: string): Locator {
  return page.getByLabel(`more actions for ${machine}`).first();
}

/** Open one machine's `...` and wait for it to actually be on screen. */
export async function openMachineMenu(page: Page, machine: string): Promise<void> {
  await machineMenu(page, machine).click();
  await expect(page.getByRole("menu").first()).toBeVisible();
}

/**
 * Open a draft on one machine, by name.
 *
 * Waits for the menu to take itself away before returning: the rest of the document is `aria-hidden`
 * while a Radix menu is open, so a caller that went straight to asserting on the draft row would be
 * querying a hidden subtree and failing for a reason that has nothing to do with the draft.
 */
export async function newChatOnMachine(page: Page, machine: string): Promise<void> {
  await openMachineMenu(page, machine);
  await page.getByRole("menuitem", { name: `new chat on ${machine}` }).click();
  await expect(page.getByRole("menu")).toHaveCount(0);
}

/**
 * Open a draft on **whichever** machine the sidebar picks, for a spec that only needs *a* draft.
 *
 * Used where the fixture has one machine whose name the spec does not care about, and where naming it
 * would be a second thing to keep in sync with the seed for no gain.
 */
export async function newChatOnAnyMachine(page: Page): Promise<void> {
  const menu = page.getByLabel(/^more actions for /).first();
  await menu.click();
  await expect(page.getByRole("menu").first()).toBeVisible();
  await page.getByRole("menuitem", { name: /^new chat on / }).first().click();
  await expect(page.getByRole("menu")).toHaveCount(0);
}
