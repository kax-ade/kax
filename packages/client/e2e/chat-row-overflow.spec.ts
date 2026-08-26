/**
 * A chat title wider than the sidebar.
 *
 * Its own file, small on purpose: CI shards `e2e/` by file, and this suite boots the whole
 * workbench, which is the one thing the assertion cannot do without. `ChatList` is portaled into
 * VS Code's `.view-pane-content`, a **row**-direction flex container, so the list is a flex item
 * whose default `min-width: auto` refused to shrink below the widest unbreakable title. The
 * scenario frames render the same component inside a fixed-width column, where the width is decided
 * for it and every `truncate` inside already worked - so a jsdom test or a `sidebarFrame()`
 * screenshot cannot see this at all, and both passed throughout the bug.
 *
 * Two measurements rather than a screenshot, because "the pencil is off the pane" is a number:
 * nothing in the list is wider than the pane, and the row's own right-hand controls are inside it.
 */
import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

test("a chat title wider than the pane truncates instead of pushing the row's controls out of it", async ({
  page,
}) => {
  await gotoScenario(page, "workbench-long-chat-title");

  const pane = page.locator(".view-pane-content");
  const list = pane.locator('section[aria-label="chats"]');
  const paneBox = await pane.boundingBox();
  const listBox = await list.boundingBox();
  expect(paneBox).not.toBeNull();
  expect(listBox).not.toBeNull();
  if (paneBox === null || listBox === null) return;

  // The section itself. Before the fix it measured 799px inside a 287px pane, so this is the
  // assertion that fails without the change rather than a restatement of the ones below.
  expect(listBox.width).toBeLessThanOrEqual(paneBox.width);
  // And nothing inside it scrolls sideways: an overflowing row gave the list a horizontal
  // scrollbar, which is the same defect wearing a different symptom.
  expect(await list.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);

  const row = page.getByRole("button", { name: /^open session Investigate why the relay/ });
  const rowBox = await row.boundingBox();
  expect(rowBox).not.toBeNull();
  if (rowBox === null) return;
  expect(rowBox.x + rowBox.width).toBeLessThanOrEqual(paneBox.x + paneBox.width + 1);

  // The title is the cell that gave way, so it is genuinely clipped - `truncate` with no width to
  // work against would leave `scrollWidth === clientWidth` and simply overflow instead.
  // A *direct* child span, not any descendant: `locator("span").first()` would silently start
  // measuring something else the day the title gains a wrapper. It is the button's only child now -
  // the age and the status dot moved out to the row's own right edge, past the rename pencil - which
  // makes the row button and the title cell the same width and this assertion the load-bearing one.
  const title = row.locator("> span").filter({ hasText: "Investigate why the relay" });
  expect(await title.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);

  // The rename pencil is what the user reaches for and what was pushed off the end. It appears on
  // hover, so hover the row before measuring it.
  await row.hover();
  const pencil = page.getByRole("button", { name: /^rename session Investigate why the relay/ });
  // `boundingBox()` does not wait for anything, so the wait is stated here rather than left to the
  // hover having already landed.
  await expect(pencil).toBeVisible();
  const pencilBox = await pencil.boundingBox();
  expect(pencilBox).not.toBeNull();
  if (pencilBox === null) return;
  expect(pencilBox.x + pencilBox.width).toBeLessThanOrEqual(paneBox.x + paneBox.width);

  // And the two cells *past* the pencil, which are the ones that go off the end first now that
  // the pencil is no longer the row's last child. Neither can truncate its way out of trouble -
  // the dot has no text at all and the age is three unbreakable words - so if the title cell ever
  // stops giving way these are what leaves the pane, and the pencil measured above would not
  // notice. `xpath=..` for the row's own list item: CSS cannot climb, and re-finding the item by
  // its title would restate the long string this test already matched once.
  const item = row.locator("xpath=..");
  const dotBox = await item.locator("> span[title]").boundingBox();
  const ageBox = await item.locator("> span:not([title])").boundingBox();
  expect(dotBox).not.toBeNull();
  expect(ageBox).not.toBeNull();
  if (dotBox === null || ageBox === null) return;
  expect(ageBox.x + ageBox.width).toBeLessThanOrEqual(paneBox.x + paneBox.width);
  expect(dotBox.x + dotBox.width).toBeLessThanOrEqual(paneBox.x + paneBox.width);
});
