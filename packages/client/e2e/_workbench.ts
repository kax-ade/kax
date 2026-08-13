/**
 * Helpers shared by the workbench-shaped suites (`workbench.spec.ts`,
 * `layout-switch.spec.ts`) - the same pattern as `_ready.ts`: an
 * underscore-prefixed module Playwright never collects as a spec.
 */
import { expect, type Page } from "@playwright/test";

/** The fixture file every editor-area assertion opens. */
export const SAMPLE = "C:/work/cadre/packages/client/src/sample.ts";

/**
 * A session tab that **only the persisted layout** can bring back.
 *
 * Every restore assertion aimed at `session-editor` is vacuous, and measurably so:
 * `AppShell` re-opens the *active* session from its own effect on every boot, so
 * that tab is a live open rather than a restore. Replace the editor serializer's
 * `canSerialize()` with `return false` - session tabs then never persist at all -
 * and every such assertion stays green, including the `[data-cadre-session-pane]`
 * count, which the same live open satisfies.
 *
 * This id is nobody's active session and no scenario seeds it, so nothing on the
 * boot path can recreate it. After a reload it is on screen if and only if the
 * serializer wrote it and `deserializeSessionEditor` read it back. It does not
 * exist in the store either, which is deliberate: an unknown session cannot move
 * the file tree, so it can be opened in the middle of a roots assertion without
 * changing what that assertion measures - and under the layout switcher it is
 * also the tab that must go *latent* rather than restore (spec §7).
 */
export const RESTORE_ONLY_SESSION = "session-restore-only";

/** Open {@link RESTORE_ONLY_SESSION} as an extra tab and wait for its pane. */
export async function openRestoreOnlySession(page: Page): Promise<void> {
  await page.evaluate((id) => window.__cadreWorkbench!.panes.openSession(id), RESTORE_ONLY_SESSION);
  await expect(page.locator(`[data-cadre-session-pane][data-session-id='${RESTORE_ONLY_SESSION}']`)).toHaveCount(1);
}

/**
 * Change the window's project through the switcher, the way a user does.
 *
 * Driven through the real control rather than `setActiveProjectKey`, because the
 * claim under test is that the *user gesture* re-scopes the window - and the
 * switcher, the chat list, the Explorer and the layout switcher reading one
 * selection is the whole design. Radix opens its menu on `pointerdown`, which
 * Playwright's `click` dispatches.
 */
export async function selectProject(page: Page, name: string): Promise<void> {
  // Only once the previous menu has actually gone. Radix closes on `onSelect` and restores focus
  // to the trigger asynchronously, and its dismiss layer swallows a `pointerdown` that lands
  // during that window - so a second switch in one test silently opens nothing and the item wait
  // times out with the menu closed.
  await expect(page.locator("[role='menu']")).toHaveCount(0);
  await page.getByLabel("active project").click();
  await page.getByLabel(`select project ${name}`).click();
}
