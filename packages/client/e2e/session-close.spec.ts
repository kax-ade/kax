import type { Page } from "@playwright/test";
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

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
const closeButton = (page: Page) => page.getByTestId("session-close");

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

  const close = closeButton(page);
  await expect(close).toHaveAccessibleName("Close");
  await expect(close).toHaveAttribute("title", /keeps running/);
  const box = await close.boundingBox();
  expect(box?.width).toBeGreaterThanOrEqual(24);
  expect(box?.height).toBeGreaterThanOrEqual(24);
  await close.click();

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
  await closeButton(page).click();
  await expect(home(page).getByRole("heading", { level: 2, name: "Start" })).toBeVisible();
  await expect(home(page).getByTestId("start-import-local")).toHaveCount(0);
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
  await expect(closeButton(page)).toHaveCount(0);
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
  // The positive half, so the negative below is not vacuous: an open chat is remembered.
  await expect.poll(async () => (await remembered()).includes("session-editor")).toBe(true);

  await closeButton(page).click();
  await expect(home(page)).toBeVisible();

  // The selection memory `useRememberedSession` restores from no longer names it...
  await expect.poll(async () => (await remembered()).includes("session-editor")).toBe(false);
  // ...and the editor part's persisted layout, which restores tabs, holds no chat tab.
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await page.evaluate(() => window.__cadreWorkbench!.flush());
  const memento = await page.evaluate(() => window.__cadreWorkbench!.editorMemento());
  expect(memento ?? "").not.toContain("session-editor");
});
