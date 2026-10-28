import type { Page } from "@playwright/test";
import { expect, test } from "./_fixtures.js";
import { gotoScenario, reloadWorkbenchForRestore } from "./_ready";
import { chooseGroupMenuItem, groupMenuItem, openGroupMenu } from "./_groupMenu.js";

/**
 * #975 in a real browser: an open chat can be closed, and closing it only closes the view.
 *
 * After #944 the empty editor is a start page, but a chat once opened had no way back to it - the
 * default buddy layout hides the session's tab, and closing a tab in the workbench layout left the
 * selection behind, so the start page's "no session open" condition could never hold again.
 *
 * Its own small file because CI shards `e2e/` by file. Each case boots its own scenario, and the
 * reload case reads storage its own boot wrote, so the file stays parallel.
 */

const home = (page: Page) => page.locator("[data-cadre-workspace-page='home']");
const pane = (page: Page, sessionId: string) =>
  page.locator(`[data-cadre-session-pane][data-session-id='${sessionId}']`);
const chats = (page: Page) => page.getByRole("region", { name: "chats" });
/**
 * Close the chat from its header. These scenarios are buddy mode, where the header is the window's
 * top strip and Close is an item in the group's "…" menu rather than an `x` beside the window's own
 * close.
 */
async function closeChat(page: Page): Promise<void> {
  await openGroupMenu(page);
  await chooseGroupMenuItem(page, "Close chat");
}

/**
 * Commands that would stop, end or delete a conversation. Closing must send none of them.
 *
 * `session.detach` is deliberately not one: it is this viewer no longer following the stream, which
 * is what switching to another chat has always sent too, and the agent does not hear it.
 */
async function destructiveCommands(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    (window.__cadreScenario?.sent ?? [])
      .map((command) => command.type)
      .filter((type) => /^session\.(kill|end|stop|delete|remove|archive|interrupt|setDone|abort)/.test(type)),
  );
}

test("closing a local chat returns to the machine's home page, and the chat keeps running", async ({ page }) => {
  await gotoScenario(page, "session-close-local");
  await expect(pane(page, "session-editor")).toBeVisible();
  await expect(home(page)).toHaveCount(0);
  const rows = chats(page).getByRole("button", { name: /^open session / });
  const listed = await rows.count();
  await expect(chats(page).locator("[aria-current='page']")).toHaveCount(1);

  // No second `x` in the strip: the window's close is the only one up there.
  await expect(page.locator(".cadre-session-titlebar").getByRole("button", { name: "Close" })).toHaveCount(0);
  // One "…" in the strip, the group's own, right of Split Editor; the chat's items are in it.
  await expect(page.getByTestId("session-header-more")).toHaveCount(0);
  await openGroupMenu(page);
  const close = groupMenuItem(page, "Close chat");
  await expect(close).toBeVisible();
  await chooseGroupMenuItem(page, "Close chat");

  // The machine's home page, not the shared workspaces' Start page.
  await expect(home(page)).toBeVisible();
  await expect(home(page).getByRole("heading", { level: 1, name: "This machine" })).toBeVisible();
  await expect(home(page).getByRole("heading", { level: 2, name: "Start" })).toHaveCount(0);
  await expect(pane(page, "session-editor")).toHaveCount(0);
  // Deselected: the sidebar highlights nothing, and the store agrees.
  await expect(chats(page).locator("[aria-current='page']")).toHaveCount(0);
  expect(await page.evaluate(() => window.__cadreWorkbench!.activeSessionId())).toBeUndefined();
  // Never stopped, ended or deleted: still listed, still running, and no command asked otherwise.
  await expect(rows).toHaveCount(listed);
  expect(await page.evaluate(() => window.__cadreWorkbench!.session("session-editor")?.state)).toBe("alive");
  expect(await destructiveCommands(page)).toEqual([]);

  // Clicking the row reopens it.
  const name = await page.evaluate(() => window.__cadreWorkbench!.session("session-editor")?.name ?? "");
  await chats(page).getByRole("button", { name: new RegExp(`^open session ${name}`) }).click();
  await expect(pane(page, "session-editor")).toBeVisible();
  await expect(home(page)).toHaveCount(0);
});

test("closing a chat in a shared workspace returns to the Start page", async ({ page }) => {
  await gotoScenario(page, "session-close-relay");
  await expect(pane(page, "session-editor")).toBeVisible();
  await closeChat(page);
  await expect(home(page).getByRole("heading", { level: 2, name: "Start" })).toBeVisible();
  await expect(home(page).getByTestId("home-import-projects")).toHaveCount(0);
  await expect(chats(page).locator("[aria-current='page']")).toHaveCount(0);
  expect(await destructiveCommands(page)).toEqual([]);
});

test("closing one of two chat tabs shows the other, not the start page", async ({ page }) => {
  await gotoScenario(page, "session-close-tabs");
  await expect(page.locator(".tabs-container .tab")).toHaveCount(2);
  const active = await page.evaluate(() => window.__cadreWorkbench!.activeSessionId());
  expect(active).toBeDefined();
  const other = active === "session-editor" ? "session-second" : "session-editor";

  // The workbench layout shows the tabs, so the header offers no second close: the tab's is it.
  await expect(page.getByTestId("session-close")).toHaveCount(0);
  const tab = page.locator(".tabs-container .tab.active");
  await tab.hover();
  await tab.locator(".tab-actions .codicon-close, .tab-actions [aria-label^='Close']").first().click();

  await expect(pane(page, other)).toBeVisible();
  await expect(page.locator(".tabs-container .tab")).toHaveCount(1);
  await expect(home(page)).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.__cadreWorkbench!.activeSessionId())).toBe(other);
});

test("the workbench's own tab close deselects too, and the last one brings the start page back", async ({ page }) => {
  await gotoScenario(page, "session-close-tabs");
  await expect(page.locator(".tabs-container .tab")).toHaveCount(2);
  for (let open = 2; open > 0; open -= 1) {
    await page.evaluate(() => window.__cadreWorkbench!.closeActiveEditor());
    await expect(page.locator(".tabs-container .tab")).toHaveCount(open - 1);
  }
  await expect(home(page)).toBeVisible();
  await expect(chats(page).locator("[aria-current='page']")).toHaveCount(0);
  expect(await page.evaluate(() => window.__cadreWorkbench!.activeSessionId())).toBeUndefined();
});

test("the close chord closes the chat, but not while the reader is typing", async ({ page }) => {
  await gotoScenario(page, "session-close-local");
  await expect(pane(page, "session-editor")).toBeVisible();

  // From the composer: the chord is the reader's, not ours, and the chat stays.
  const composer = page.getByPlaceholder("Type a message...");
  await composer.click();
  await composer.press("ControlOrMeta+w");
  await expect(pane(page, "session-editor")).toBeVisible();
  await expect(home(page)).toHaveCount(0);

  // From the transcript, which is not a text field: the chat closes to the home page.
  await pane(page, "session-editor").getByRole("log").first().click();
  await page.keyboard.press("ControlOrMeta+w");
  await expect(home(page)).toBeVisible();
  await expect(pane(page, "session-editor")).toHaveCount(0);
  expect(await destructiveCommands(page)).toEqual([]);
});

test("a closed chat is forgotten by both stores a reload restores from", async ({ page }) => {
  await gotoScenario(page, "session-close-local");
  await expect(pane(page, "session-editor")).toBeVisible();
  const remembered = () => page.evaluate(() => localStorage.getItem("cadre.settings") ?? "");
  const memento = async () => {
    await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
    await page.evaluate(() => window.__cadreWorkbench!.flush());
    return page.evaluate(() => window.__cadreWorkbench!.editorMemento());
  };
  // The positive halves, so the negatives below are not vacuous: an open chat is in both.
  await expect.poll(async () => (await remembered()).includes("session-editor")).toBe(true);
  expect(await memento()).toContain("session-editor");

  await closeChat(page);
  await expect(home(page)).toBeVisible();

  // The selection memory `useRememberedSession` restores from no longer names it...
  await expect.poll(async () => (await remembered()).includes("session-editor")).toBe(false);
  // ...and the editor part's persisted layout, which restores tabs, holds no chat tab. An empty
  // layout may be dropped altogether, which restores nothing either.
  expect((await memento()) ?? "").not.toContain("session-editor");
});

test("a rebound close chord closes exactly one of two chat tabs", async ({ page }) => {
  await gotoScenario(page, "session-close-tabs");
  await expect(page.locator(".tabs-container .tab")).toHaveCount(2);

  // Rebind through the real settings pane, so the chord is one only CADRE answers.
  await page.getByRole("button", { name: "open settings" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Keybindings" }).click();
  await dialog.getByRole("button", { name: /^rebind Close the open chat/ }).click();
  await page.keyboard.press("Alt+q");
  await expect(dialog.getByRole("button", { name: /^rebind Close the open chat, currently Alt\+q/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  const active = await page.evaluate(() => window.__cadreWorkbench!.activeSessionId());
  await pane(page, active!).getByRole("log").first().click();
  await page.keyboard.press("Alt+q");
  await expect(page.locator(".tabs-container .tab")).toHaveCount(1);
  await expect(pane(page, active!)).toHaveCount(0);
  // One close, not two: the other chat is still open and selected.
  await page.waitForTimeout(500);
  await expect(page.locator(".tabs-container .tab")).toHaveCount(1);
  await expect(home(page)).toHaveCount(0);
});

test("closing one copy of a chat restored into two groups keeps it selected", async ({ page }) => {
  // The workbench layout: buddy mode holds a chat to one group, so a split is not a state it has.
  await gotoScenario(page, "session-close-tabs");
  // One chat only, so the group that loses its copy has nothing else to show in its place.
  await page.evaluate(() => window.__cadreWorkbench!.panes.closeSession("session-second"));
  await expect(page.locator(".tabs-container .tab")).toHaveCount(1);
  // Two groups showing it, then a reload: the restore gives each group its own input.
  await page.evaluate(() => window.__cadreWorkbench!.runCommand("workbench.action.splitEditor"));
  await reloadWorkbenchForRestore(page);
  const id = (await page.evaluate(() => window.__cadreWorkbench!.activeSessionId()))!;
  expect(id).toBeDefined();
  const tabsOf = page.locator(".tabs-container .tab", { hasText: new RegExp(`^${id}$`) });
  await expect(tabsOf).toHaveCount(2);
  expect(await page.evaluate(() => window.__cadreWorkbench!.panes.activeSessionId())).toBe(id);

  await page.evaluate(() => window.__cadreWorkbench!.closeActiveEditor());
  await expect(tabsOf).toHaveCount(1);
  await page.waitForTimeout(500);
  // The other group's copy still shows it, so it is still the selected chat.
  expect(await page.evaluate(() => window.__cadreWorkbench!.activeSessionId())).toBe(id);
  await expect(chats(page).locator("[aria-current='page']")).toHaveCount(1);
  await expect(home(page)).toHaveCount(0);
});
