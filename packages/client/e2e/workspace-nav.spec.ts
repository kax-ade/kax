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
    ["Settings", "settings"],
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
  await openRow(page, "Settings", "settings");

  await page.getByRole("button", { name: /^open session /i }).first().click();

  await expect(anyPage(page)).toHaveCount(0);
  await expect(page.locator("[data-cadre-session-pane]")).toBeVisible();
  // Playwright's role filters have no `current`, so the attribute is queried directly - it is the
  // statement a screen reader makes about where you are, and nothing should be making it now.
  await expect(page.locator('nav[aria-label="workspace"] button[aria-current="page"]')).toHaveCount(0);
});

/**
 * **Settings and Members are one page**, reached by one nav row.
 *
 * Members was a second row for a second page; both are inside the settings page now, so the row is
 * Settings and the roster is the rail's last entry. What this pins is the mark: the row says Settings
 * while the rail sits on any section, including Members - a reader who opened the page and clicked
 * down to the roster has not left it.
 */
test("the Settings row marks the whole settings page, rail on Members or anywhere else", async ({ page }) => {
  await gotoScenario(page, "buddy-session-only");
  await openRow(page, "Settings", "settings");

  // Settings is the only row for this page, and it is the one marked.
  await expect(nav(page).getByRole("button", { name: "Settings" })).toHaveAttribute("aria-current", "page");
  await expect(nav(page).getByRole("button", { name: "Members" })).toHaveCount(0);

  const rail = page.getByRole("navigation", { name: "workspace settings sections" });
  await rail.getByRole("button", { name: "Members" }).click();
  await expect(anyPage(page).locator("[data-workspace-section='members']")).toBeVisible();
  // The row is the page, so it stays marked - the roster is a section of it, not another place.
  await expect(nav(page).getByRole("button", { name: "Settings" })).toHaveAttribute("aria-current", "page");

  // And a rail click to another section does not move the mark either; there is nowhere else to move it.
  await rail.getByRole("button", { name: "Connection", exact: true }).click();
  await expect(anyPage(page).locator("[data-workspace-section='connection']")).toBeVisible();
  await expect(nav(page).getByRole("button", { name: "Settings" })).toHaveAttribute("aria-current", "page");
});
