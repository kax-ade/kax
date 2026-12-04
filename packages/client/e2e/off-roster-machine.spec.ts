import type { Page } from "@playwright/test";
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/** The switcher's trigger, which is where the roster lives now. */
const SWITCHER = "Switch machine";

async function openMenu(page: Page): Promise<void> {
  await page.getByLabel(SWITCHER).click();
  await expect(page.getByRole("menu").first()).toBeVisible();
}

/**
 * **A machine only a session names is still a machine you can name.**
 *
 * The reported symptom is a row in a project reading "Unknown machine". That label was invented in
 * `machine-overview` one line away from the `machineId` it stood in for, and #404 rescued only the
 * *checkout* half of it -- through the active project's candidate paths, which a session on a machine
 * no checkout mentions never reaches. So this fixture has no checkout on the box at all.
 *
 * Where the row is has changed (design 2026-09-12): the chat list's headings are projects now, and
 * the roster is the machine switcher's menu. So the id has to survive into a menu entry and onto the
 * switcher's trigger, and the machine's one session has to be there once it is selected. The bug is
 * the same bug -- a machine the client can name perfectly well being shown as nothing at all -- and
 * this is where naming it now happens.
 *
 * A browser rather than a component test because the switcher is a real Radix popover with real focus
 * management, and because the `+`'s refusal is a *platform* claim: `aria-disabled` without the native
 * `disabled`, so the button stays in the focus order and the sentence explaining it can be read.
 *
 * Its own file because CI shards by file. Nothing here writes stored state beyond the machine
 * selection each case makes for itself, so it stays `fullyParallel`.
 */
test.describe("a machine only a session names", () => {
  test("is not synthesized into a selectable machine entry and never shows a placeholder", async ({ page }) => {
    await gotoScenario(page, "machine-off-roster-session");

    await openMenu(page);
    await expect(page.getByRole("menuitemradio", { name: "show DESKTOP-2ULEA0L", exact: true })).toHaveCount(0);
    await expect(page.getByRole("menuitemradio", { name: "show Studio Workstation", exact: true })).toBeVisible();
    await expect(page.getByText("Unknown machine")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(page.getByLabel(SWITCHER)).toContainText("Studio Workstation");
  });

  test("keeps liveness indicators accurate for registered machines without inventing off-roster errors", async ({ page }) => {
    await gotoScenario(page, "machine-off-roster-session");

    await openMenu(page);
    await expect(page.getByRole("menuitemradio", { name: "show Studio Workstation", exact: true })).toContainText("online");
    await expect(page.getByRole("menuitemradio", { name: "show DESKTOP-2ULEA0L", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);

    // No liveness dots in the chat list and no invented refusal badges.
    const chats = page.getByLabel("chats", { exact: true });
    for (const name of ["liveness unknown", "machine online", "machine offline"]) {
      await expect(chats.getByRole("img", { name, exact: true })).toHaveCount(0);
    }
    await expect(page.getByText("no access")).toHaveCount(0);
    await expect(page.getByRole("img", { name: "You have no access to this machine", exact: true })).toHaveCount(0);
  });
});
