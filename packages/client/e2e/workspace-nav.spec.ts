import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";
import type { Locator, Page } from "@playwright/test";

/**
 * **The workspace nav, and the four pages it opens**, in a real workbench.
 *
 * `WorkspaceNav.test.tsx` and `WorkspacePageHost.test.tsx` already pin the route: which row opens
 * which page, `aria-current`, the second press that closes, Escape. What they cannot see is the
 * claim the layout was chosen for, because it is a claim about two real columns beside each other:
 * **the page takes the editor area and the chat list keeps its own**. In jsdom a page that covered
 * the whole window, or squeezed the conversations into a sliver, would render perfectly.
 *
 * That is also the difference from the modal this replaced. A 560x820 dialog over the middle of the
 * app is a mode you are in; a page beside a list you can still read and still click is a place you
 * went.
 *
 * Its own small file because CI shards by file. Nothing here shares state, so no `describe.serial`
 * - and `buddy-session-only` is a local (direct-daemon) shell, so the Members section below says the
 * local workspace has no members rather than listing anybody. That is the honest answer here and
 * the roster itself is `MembersPage.test.tsx`'s and the `workspace-members` screenshots' business.
 */

const anyPage = (page: Page): Locator => page.locator("[data-cadre-workspace-page]");
/** `exact`, because the workspace *rail* beside it is `aria-label="workspaces"` and would match. */
const nav = (page: Page): Locator => page.getByRole("navigation", { name: "workspace", exact: true });
const chats = (page: Page): Locator => page.getByLabel("chats", { exact: true });

/** Presses a nav row and waits for the page it names to frame itself. */
async function openRow(page: Page, label: string, id: string): Promise<void> {
  await nav(page).getByRole("button", { name: label }).click();
  await expect(anyPage(page)).toHaveAttribute("data-cadre-workspace-page", id);
}

test("each row opens its page in the editor area, beside a chat list that keeps its column", async ({ page }) => {
  await gotoScenario(page, "buddy-session-only");
  const list = chats(page);
  await expect(list).toBeVisible();
  const before = (await list.boundingBox())!;

  for (const [label, id] of [
    ["Search", "search"],
    ["Plugin Store", "plugins"],
    // Machine settings is a dialog, not a page (owner, 2026-10-20); its own case is below.
  ] as const) {
    await openRow(page, label, id);
    // One page at a time: the rows move between pages rather than stacking them.
    await expect(anyPage(page)).toHaveCount(1);
    await expect(nav(page).getByRole("button", { name: label })).toHaveAttribute(
      "aria-current",
      "page",
    );

    /*
     * To the right of the chat list, not over it. Measured rather than asserted with
     * `toBeVisible`, which is the only reading that can fail: an overlay covering the window has a
     * non-empty box and no `display: none`, so it would satisfy every part of visibility while
     * hiding the list underneath it.
     */
    const pageBox = (await anyPage(page).boundingBox())!;
    const listBox = (await list.boundingBox())!;
    expect(pageBox.x).toBeGreaterThanOrEqual(listBox.x + listBox.width - 1);
    /*
     * And the same box it had before any of this: the page cost the list nothing. Height *and*
     * position, because the two regressions are different - a nav that pushed the list down would
     * keep its height, and a panel sharing its column would keep its top.
     */
    expect(Math.abs(listBox.height - before.height)).toBeLessThan(2);
    expect(Math.abs(listBox.y - before.y)).toBeLessThan(2);
    // Nothing clipped, either: the whole box is inside the viewport.
    const viewport = page.viewportSize()!;
    expect(listBox.y + listBox.height).toBeLessThanOrEqual(viewport.height + 1);
  }

  // The conversation was never unmounted underneath, which is why coming back costs nothing.
  await expect(page.locator("[data-cadre-session-pane]")).toHaveCount(1);
});

/**
 * The way back, and the case the host's own rule does not cover.
 *
 * `WorkspacePageHost` closes on an active-session *change*, which handles every route into a chat
 * except pressing the row you are already in - there is no change to notice. So the row press says
 * it itself (`workbench/views.tsx`), and this is the assertion: without it the highlighted chat is
 * the one conversation in the list you cannot get back to.
 */
test("clicking the conversation you are already in puts it back", async ({ page }) => {
  await gotoScenario(page, "buddy-session-only");
  await openRow(page, "Search", "search");

  await page.getByRole("button", { name: /^open session /i }).first().click();

  await expect(anyPage(page)).toHaveCount(0);
  await expect(page.locator("[data-cadre-session-pane]")).toBeVisible();
  // Playwright's role filters have no `current`, so the attribute is queried directly - it is the
  // statement a screen reader makes about where you are, and nothing should be making it now.
  await expect(page.locator('nav[aria-label="workspace"] button[aria-current="page"]')).toHaveCount(0);
});

/**
 * **The sidebar's settings row is Machine settings.** It opens the selected machine's page and marks
 * itself while that page is open; workspace settings is reached from the machine switcher's menu
 * alone, so the sidebar has no second door to it.
 */
test("the Machine settings row opens the selected machine's dialog over the page", async ({ page }) => {
  await gotoScenario(page, "buddy-session-only");
  await openRow(page, "Search", "search");
  await nav(page).getByRole("button", { name: "Machine settings" }).click();
  // A dialog (owner, 2026-10-20): the page underneath stays where it was.
  const dialog = page.locator("[data-cadre-machine-settings]");
  await expect(dialog).toBeVisible();
  await expect(anyPage(page)).toHaveAttribute("data-cadre-workspace-page", "search");
  await expect(nav(page).getByRole("button", { name: "Settings", exact: true })).toHaveCount(0);
  await expect(nav(page).getByRole("button", { name: "Members" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(anyPage(page)).toHaveAttribute("data-cadre-workspace-page", "search");
});

/**
 * **Workspace settings is reached from the switcher's menu**, now that the sidebar row opens machine
 * settings. What this pins is that the door still works and lands on the whole page - Members and
 * Connection one rail click away - and that the Machine settings row does not claim it.
 */
test("the switcher's menu opens workspace settings, Members and Connection a rail click away", async ({ page }) => {
  await gotoScenario(page, "buddy-session-only");
  await page.getByLabel("Switch machine").click();
  await page.getByRole("menuitem", { name: /workspace settings/i }).click();
  await expect(anyPage(page)).toHaveAttribute("data-cadre-workspace-page", "settings");
  await expect(nav(page).getByRole("button", { name: "Machine settings" })).not.toHaveAttribute("aria-current", "page");

  const rail = page.getByRole("navigation", { name: "workspace settings sections" });
  await rail.getByRole("button", { name: "Members" }).click();
  await expect(anyPage(page).locator("[data-workspace-section='members']")).toBeVisible();
  await rail.getByRole("button", { name: "Connection", exact: true }).click();
  await expect(anyPage(page).locator("[data-workspace-section='connection']")).toBeVisible();
});
