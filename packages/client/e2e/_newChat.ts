import { expect, type Locator, type Page } from "@playwright/test";

/**
 * Starting a chat on a named machine, and opening that machine's menu, from a spec's point of view.
 *
 * Both are one line here because both moved twice. The `+` sat on each machine's row, went up to the
 * CHATS heading when the row was cut to one line, and is back on the row for good -- the heading
 * version had to *infer* which machine it meant, and a chat only ever runs somewhere (design
 * 2026-08-28). The machine's own menu made the opposite trip: it was a `...` on the row, and is now
 * the row's **context menu**, which is what gave the `+` its slot back.
 *
 * Shared rather than repeated eight times, because the next change to either should be one edit.
 *
 * There is no CHATS-row `+` to route around any more: it is deleted, along with the view-title action
 * that carried it in the real workbench frame. Naming the machine was always what these specs were
 * about, and now it is the only way in.
 */

/** One machine's header row, found by the one control on it that carries the machine's name. */
export function machineRow(page: Page, machine: string): Locator {
  return page.locator(`h3:has([aria-label="new chat on ${machine}"])`).first();
}

/** The `+` on one machine's header row: start a chat here. */
export function machineNewChat(page: Page, machine: string): Locator {
  return page.getByLabel(`new chat on ${machine}`).first();
}

/**
 * Open one machine's menu by **right-clicking its row**, and wait for it to be on screen.
 *
 * `click({button: "right"})` rather than a dispatched event, because the point of driving this in a
 * browser is that the real `contextmenu` path works -- including the `preventDefault` that keeps the
 * webview's own Reload/Inspect menu from appearing beside ours.
 */
export async function openMachineMenu(page: Page, machine: string): Promise<void> {
  await machineRow(page, machine).click({ button: "right" });
  await expect(page.getByRole("menu").first()).toBeVisible();
}

/**
 * Open a draft on one machine, by name.
 *
 * One click now: the `+` is on the row. Kept as a helper anyway -- it is the seam that absorbed the
 * last two moves without touching a caller, which is the whole argument for it.
 */
export async function newChatOnMachine(page: Page, machine: string): Promise<void> {
  await machineNewChat(page, machine).click();
}

/**
 * Open a draft on **whichever** machine the sidebar picks, for a spec that only needs *a* draft.
 *
 * Used where the fixture has one machine whose name the spec does not care about, and where naming it
 * would be a second thing to keep in sync with the seed for no gain.
 */
export async function newChatOnAnyMachine(page: Page): Promise<void> {
  await page.getByLabel(/^new chat on /).first().click();
}
