import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";
import type { Locator, Page } from "@playwright/test";

/**
 * **The workspace nav, and what it opens**, in a real workbench.
 *
 * `WorkspaceNav.test.tsx` and `WorkspaceDialogHost.test.tsx` already pin the slot: which row opens
 * which dialog, `aria-current`, Escape. What they cannot see is the claim the dialogs were chosen
 * for (owner, 2026-10-28): **the Plugin Store and Search open over what is on screen, and
 * leave it there** - the conversation under them stays mounted, and a page under them (workspace
 * settings) is still that page when they close.
 *
 * Its own small file because CI shards by file. Nothing here shares state, so no `describe.serial`
 * - and `buddy-session-only` is a local (direct-daemon) shell, so the Members section below says the
 * local workspace has no members rather than listing anybody. That is the honest answer here and
 * the roster itself is `MembersPage.test.tsx`'s and the `workspace-members` screenshots' business.
 */

const anyPage = (page: Page): Locator => page.locator("[data-cadre-workspace-page]");
const anyDialog = (page: Page): Locator => page.locator("[data-cadre-workspace-dialog]");
/** `exact`, because the workspace *rail* beside it is `aria-label="workspaces"` and would match. */
const nav = (page: Page): Locator => page.getByRole("navigation", { name: "workspace", exact: true });

/** Presses a dialog trigger (Search icon or Switch machine → Plugin Store) and waits for the dialog. */
async function openDialog(page: Page, label: string, id: string): Promise<void> {
  if (label === "Search") {
    await page.locator("[data-sidebar-search]").click();
  } else if (label === "Plugin Store") {
    await page.getByLabel("Switch machine").click();
    await page.getByRole("menuitem", { name: "Plugin Store" }).click();
  } else {
    await nav(page).getByRole("button", { name: label }).click();
  }
  await expect(anyDialog(page)).toHaveAttribute("data-cadre-workspace-dialog", id);
}

test("Search and the Plugin Store open as dialogs over the conversation", async ({ page }) => {
  await gotoScenario(page, "buddy-session-only");
  for (const [label, id] of [
    ["Search", "search"],
    ["Plugin Store", "plugins"],
  ] as const) {
    await openDialog(page, label, id);
    await expect(page.getByRole("dialog")).toHaveCount(1);
    await expect(anyPage(page)).toHaveCount(0);
    // The conversation was never unmounted underneath, which is why coming back costs nothing.
    await expect(page.locator("[data-cadre-session-pane]")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(anyDialog(page)).toHaveCount(0);
  }
});

test("Archived replaces the current main page and leaves the sidebar usable", async ({ page }) => {
  await gotoScenario(page, "buddy-session-only");
  await page.getByRole("button", { name: "Projects menu", exact: true }).click();
  await page.getByRole("menuitem", { name: "Open projects list" }).click();
  await expect(anyPage(page)).toHaveAttribute("data-cadre-workspace-page", "projects");

  const archived = nav(page).getByRole("button", { name: "Archived", exact: true });
  await archived.click();
  await expect(anyPage(page)).toHaveAttribute("data-cadre-workspace-page", "archived", { timeout: 3000 });
  await expect(page.getByRole("heading", { name: "Archived", exact: true })).toHaveCount(1);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(archived).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("heading", { name: "Projects", exact: true })).toBeVisible();
  await page.mouse.move(850, 22);
  await page.screenshot({ path: test.info().outputPath("archived-main-panel.png"), animations: "disabled" });
  await archived.click();
  await expect(anyPage(page)).toHaveCount(0);
  await expect(page.locator("[data-cadre-session-pane]")).toBeVisible();
});

test("a dialog over a page closes back to that page", async ({ page }) => {
  await gotoScenario(page, "buddy-session-only");
  await nav(page).getByRole("button", { name: "Archived", exact: true }).click();
  await expect(anyPage(page)).toHaveAttribute("data-cadre-workspace-page", "archived");

  await openDialog(page, "Search", "search");
  await page.getByTestId("workspace-dialog-close").click();
  await expect(anyDialog(page)).toHaveCount(0);
  await expect(anyPage(page)).toHaveAttribute("data-cadre-workspace-page", "archived");

  // Escape too: one press closes the dialog, not the page under it as well (the page host listens
  // for Escape on the window).
  await openDialog(page, "Search", "search");
  await page.keyboard.press("Escape");
  await expect(anyDialog(page)).toHaveCount(0);
  await expect(anyPage(page)).toHaveAttribute("data-cadre-workspace-page", "archived");
});

/**
 * **The sidebar's settings row is Machine settings.** It opens the selected machine's dialog; workspace
 * settings is reached from the machine switcher's menu alone, so the sidebar has no second door to it.
 */
test("the Machine settings row opens the selected machine's dialog", async ({ page }) => {
  await gotoScenario(page, "buddy-session-only");
  await nav(page).getByRole("button", { name: "Machine settings" }).click();
  const dialog = page.locator("[data-cadre-machine-settings]");
  await expect(dialog).toBeVisible();
  await expect(nav(page).getByRole("button", { name: "Settings", exact: true })).toHaveCount(0);
  await expect(nav(page).getByRole("button", { name: "Members" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

/**
 * **Workspace settings is reached from the switcher's menu**, now that the sidebar row opens machine
 * settings. What this pins is that the door still works and lands on the whole page - Members and
 * Connection one rail click away - and that the Machine settings row does not claim it.
 */
test("the switcher's menu opens workspace settings, Chat list and Connection a rail click away", async ({ page }) => {
  await gotoScenario(page, "buddy-session-only");
  await page.getByLabel("Switch machine").click();
  await page.getByRole("menuitem", { name: /workspace settings/i }).click();
  await expect(anyDialog(page)).toHaveAttribute("data-cadre-workspace-dialog", "settings");

  const rail = page.getByRole("navigation", { name: "workspace settings sections" });
  await expect(rail.getByRole("button", { name: "Chat list", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(anyDialog(page).locator("[data-workspace-section='view']")).toBeVisible();
  await rail.getByRole("button", { name: "Connection", exact: true }).click();
  await expect(anyDialog(page).locator("[data-workspace-section='connection']")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(anyDialog(page)).toHaveCount(0);
  await expect(nav(page).getByRole("button", { name: "Machine settings" })).not.toHaveAttribute("aria-current", "page");
});
