import { expect, type Locator, type Page } from "@playwright/test";

/**
 * Starting a chat on a named machine, and putting a named machine in scope, from a spec's point of
 * view.
 *
 * The control has moved four times. A `+` sat on each machine's row, went up to the CHATS heading
 * when the row was cut to one line, came back to the row because the heading version had to *infer*
 * which machine it meant (design 2026-08-28), and then sat beside the machine switcher -- because the
 * machine is the switcher, and there are no machine rows left (design 2026-09-12). It is now the
 * nav's **New chat** row, above PROJECTS, still named after the machine in scope
 * ("new chat on <machine>"), which is what these helpers find it by.
 *
 * What these helpers can promise follows from that. There is exactly **one** such control on screen
 * at a time: the one for the machine in scope. So a spec that wants to compare two machines
 * has to switch between them rather than reach for two rows, which is what {@link selectMachine} is
 * for and why {@link machineNewChat} scopes itself to the switcher's own cluster.
 *
 * `machineRow` and `openMachineMenu` are gone with the row and the context menu they addressed. The
 * sort and horizon they reached live in the switcher's menu now; `machine-session-horizon.spec.ts`
 * drives them there.
 */

/**
 * Put a machine in scope, and wait until the switcher says so.
 *
 * The wait is not politeness: the menu closes asynchronously and the list re-renders behind it, so a
 * spec that switched and immediately asserted could read the previous machine's rows.
 */
export async function selectMachine(page: Page, machine: string): Promise<void> {
  await expect(page.locator("[role='menu']")).toHaveCount(0);
  await page.getByLabel("Switch machine").click();
  await page.getByRole("menuitemradio", { name: `show ${machine}`, exact: true }).click();
  await expect(page.getByLabel("Switch machine")).toContainText(machine);
}

/**
 * The nav's New chat row: start a chat on the machine in scope.
 *
 * Named after the machine because its `aria-label` still is -- which is what keeps a spec honest
 * about *which* box it thinks it is starting on, and makes a missed {@link selectMachine} fail as a
 * missing locator rather than as a chat quietly started somewhere else.
 */
export function machineNewChat(page: Page, machine: string): Locator {
  return page.getByLabel(`new chat on ${machine}`).first();
}

/**
 * Open a draft on one machine, by name.
 *
 * Two steps now rather than one: the machine has to be in scope before the row names it. Kept as a
 * helper for the reason it has always been one -- it is the seam that has absorbed three moves of
 * this control without touching a caller.
 */
export async function newChatOnMachine(page: Page, machine: string): Promise<void> {
  await selectMachine(page, machine);
  await machineNewChat(page, machine).click();
}

/**
 * Open a draft on **whichever** machine the sidebar is scoped to, for a spec that only needs *a*
 * draft.
 *
 * Used where the fixture has one machine whose name the spec does not care about, and where naming
 * it would be a second thing to keep in sync with the seed for no gain. Unchanged by the inversion:
 * there is exactly one New chat row on screen, which is precisely what this always meant.
 */
export async function newChatOnAnyMachine(page: Page): Promise<void> {
  await page.getByLabel(/^new chat on /).first().click();
}

/** Open the shared draft composer picker and advance from effort to models when needed. */
export async function openDraftModels(page: Page): Promise<void> {
  await page.getByTestId("composer-model").click();
  const models = page.locator(".effort-panel button[title]");
  if (await models.isVisible()) await models.click();
}
