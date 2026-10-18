import type { Page } from "@playwright/test";
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

/**
 * The session column in the real workbench: the edge that drags it, and the two ways to hide it.
 *
 * Asserted against the VS Code parts rather than the frame, because the parts are what has to follow:
 * a column that resized while the sidebar part kept its old width, or came back from `display: none`
 * laid out at zero, would pass every check made on the frame alone.
 */

async function width(page: Page, selector: string): Promise<number> {
  return Math.round((await page.locator(selector).boundingBox())?.width ?? 0);
}

const SIDEBAR_PART = "[data-workbench-part='sidebar'] .part";
const EDITOR_PART = "[data-workbench-part='editor'] .part";
const FRAME = "[data-session-sidebar-frame]";

async function dragEdge(page: Page, dx: number): Promise<void> {
  const grip = (await page.locator("[data-session-sidebar-resize]").boundingBox())!;
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip.x + grip.width / 2 + dx, grip.y + grip.height / 2, { steps: 10 });
  await page.mouse.up();
}

test("dragging the edge widens the column, and the sidebar part follows it", async ({ page }) => {
  await gotoScenario(page, "workbench-shell");
  const frameBefore = await width(page, FRAME);
  const sidebarBefore = await width(page, SIDEBAR_PART);
  const editorBefore = await width(page, EDITOR_PART);

  await dragEdge(page, 120);

  await expect.poll(() => width(page, FRAME)).toBe(frameBefore + 120);
  await expect.poll(() => width(page, SIDEBAR_PART)).toBe(sidebarBefore + 120);
  await expect.poll(() => width(page, EDITOR_PART)).toBe(editorBefore - 120);
});

// The press cancels its pointerdown to keep the drag from selecting text; WebKit and Chromium must
// still deliver the dblclick, which only a real pointer sequence can show.
test("double-clicking the edge puts the column back at its default width", async ({ page }) => {
  await gotoScenario(page, "workbench-shell");
  const frameBefore = await width(page, FRAME);
  const sidebarBefore = await width(page, SIDEBAR_PART);

  await dragEdge(page, 120);
  await expect.poll(() => width(page, FRAME)).toBe(frameBefore + 120);

  await page.locator("[data-session-sidebar-resize]").dblclick();
  await expect.poll(() => width(page, FRAME)).toBe(frameBefore);
  await expect.poll(() => width(page, SIDEBAR_PART)).toBe(sidebarBefore);
});

test("Cmd/Ctrl+B from the composer hides the column and brings it back, laid out", async ({ page }) => {
  await gotoScenario(page, "workbench-shell");
  const sidebarBefore = await width(page, SIDEBAR_PART);
  const editorBefore = await width(page, EDITOR_PART);

  await page.locator("[data-cadre-session-pane] textarea").first().click();
  await page.keyboard.press("ControlOrMeta+b");
  await expect(page.locator(FRAME)).toBeHidden();
  await expect.poll(() => width(page, EDITOR_PART)).toBeGreaterThan(editorBefore + 300);
  await expect(page.getByRole("button", { name: "show sidebar" })).toBeVisible();

  await page.keyboard.press("ControlOrMeta+b");
  await expect(page.locator(FRAME)).toBeVisible();
  // Back at its old width, not at zero, and with VS Code's own toggle never having hidden the part inside.
  await expect.poll(() => width(page, SIDEBAR_PART)).toBe(sidebarBefore);
  await expect.poll(() => width(page, EDITOR_PART)).toBe(editorBefore);
});

test("the rail's button hides and shows the column", async ({ page }) => {
  await gotoScenario(page, "workbench-shell");
  const sidebarBefore = await width(page, SIDEBAR_PART);

  await page.getByRole("button", { name: "hide sidebar" }).click();
  await expect(page.locator(FRAME)).toBeHidden();
  await page.getByRole("button", { name: "show sidebar" }).click();
  await expect(page.locator(FRAME)).toBeVisible();
  await expect.poll(() => width(page, SIDEBAR_PART)).toBe(sidebarBefore);
});
