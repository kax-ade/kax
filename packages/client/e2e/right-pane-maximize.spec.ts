import type { Page } from "@playwright/test";
import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

// Wide enough that buddy mode splits the two groups side by side, which is what these cases assert:
// below a 1448px editor area the right group stacks above the chat (`BUDDY_STACK_BELOW_PX`).
test.use({ viewport: { width: 1920, height: 800 } });

const groups = (page: Page) => page.locator(".monaco-workbench .part.editor .editor-group-container");
const maximize = (page: Page) => page.getByRole("button", { name: /^Maximize Right Pane/ });
const restore = (page: Page) => page.getByRole("button", { name: /^Unmaximize Group/ });
const sidebar = (page: Page) => page.locator('[data-workbench-part="sidebar"]');

async function open(page: Page, scenario = "buddy-split") {
  await gotoScenario(page, scenario);
  await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
}

async function expectMaximized(page: Page) {
  await expect(groups(page)).toHaveCount(2);
  await expect(groups(page).first()).toBeHidden();
  await expect(groups(page).nth(1)).toBeVisible();
  await expect(sidebar(page)).toBeVisible();
  await expect(restore(page)).toHaveCount(1);
  await expect(maximize(page)).toHaveCount(0);
  const editor = (await page.locator(".monaco-workbench .part.editor").boundingBox())!;
  const right = (await groups(page).nth(1).boundingBox())!;
  expect(Math.abs(right.width - editor.width)).toBeLessThanOrEqual(1);
}

test("right pane maximizes and restores the dragged split without closing editors", async ({ page }, info) => {
  await open(page);
  await expect(maximize(page)).toHaveCount(1);
  await expect(groups(page).first().getByRole("button", { name: /^Maximize Right Pane/ })).toHaveCount(0);
  const layout = await page.evaluate(() => window.__cadreWorkbench!.editorLayout());
  const sidebarBefore = await sidebar(page).boundingBox();
  const sash = page.locator(".monaco-workbench .part.editor .monaco-sash.vertical").first();
  const grip = (await sash.boundingBox())!;
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip.x + grip.width / 2 - 100, grip.y + grip.height / 2, { steps: 10 });
  await page.mouse.up();
  const widths = await groups(page).evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().width));
  await page.screenshot({ path: info.outputPath("split.png") });

  // A title action must target its own group even while the chat has keyboard focus.
  await page.evaluate(() => window.__cadreWorkbench!.runCommand("workbench.action.focusFirstEditorGroup"));
  await maximize(page).click();
  await expectMaximized(page);
  expect(await sidebar(page).boundingBox()).toEqual(sidebarBefore);
  expect(await page.evaluate(() => window.__cadreWorkbench!.editorLayout())).toEqual(layout);
  await page.screenshot({ path: info.outputPath("maximized.png") });

  await restore(page).click();
  await expect(groups(page).first()).toBeVisible();
  const restored = await groups(page).evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().width));
  restored.forEach((width, i) => expect(Math.abs(width - widths[i]!)).toBeLessThanOrEqual(1));
  await page.screenshot({ path: info.outputPath("restored.png") });
  for (let i = 0; i < 2; i++) {
    await maximize(page).click();
    await expectMaximized(page);
    await restore(page).click();
    await expect(groups(page).first()).toBeVisible();
  }
  await expect(page.locator("[data-workbench-problem]")).toHaveCount(0);
});

test("dirty file survives maximize, another right tab and restore", async ({ page }) => {
  await open(page);
  await page.evaluate(async () => {
    await window.__cadreWorkbench!.setSetting("files.autoSave", "off");
    await window.__cadreWorkbench!.runCommand("type", { text: "// unsaved maximize check" });
  });
  await expect.poll(() => page.evaluate(async () => (await window.__cadreWorkbench!.activeEditor())?.dirty)).toBe(true);
  await maximize(page).click();
  await expectMaximized(page);
  await page.evaluate(() => window.__cadreWorkbench!.openFile("C:/work/cadre/docs/BUDGETS.md"));
  await expectMaximized(page);
  await groups(page).nth(1).getByRole("tab", { name: /sample.ts/ }).click();
  await expectMaximized(page);
  await restore(page).click();
  await expect(groups(page).nth(1).locator(".view-lines")).toContainText("unsaved maximize check");
  expect((await page.evaluate(() => window.__cadreWorkbench!.activeEditor()))?.dirty).toBe(true);
});

test("preview supports maximize, window resizing and closing the last reference", async ({ page }) => {
  await open(page, "buddy-preview-empty");
  await maximize(page).click();
  await expectMaximized(page);
  await page.setViewportSize({ width: 1000, height: 700 });
  await expectMaximized(page);
  await page.evaluate(() => window.__cadreWorkbench!.closeActiveEditor());
  await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
  await expect(groups(page)).toHaveCount(1);
  await expect(groups(page).first()).toBeVisible();
  await expect(maximize(page)).toHaveCount(0);
  await expect(restore(page)).toHaveCount(0);
});

test("opening a session restores the conversation and removes the entry outside buddy mode", async ({ page }) => {
  await open(page);
  await maximize(page).click();
  await expectMaximized(page);
  await sidebar(page).getByRole("button", { name: /^open session session-editor,/ }).click();
  await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
  await expect(groups(page).first()).toBeVisible();
  await expect(page.locator('[data-cadre-session-pane][data-session-id="session-editor"]')).toBeVisible();
  await expect(restore(page)).toHaveCount(0);
  await page.evaluate(() => window.__cadreWorkbench!.setLayoutMode("workbench"));
  await expect(maximize(page)).toHaveCount(0);
});

test("plugin iframe and its live state survive maximize and restore", async ({ page }) => {
  await open(page, "buddy-plugin-pane-open");
  const iframe = page.locator("[data-cadre-plugin-pane] iframe");
  await expect(iframe).toBeVisible();
  const held = await iframe.elementHandle();
  const frame = await held!.contentFrame();
  await frame!.evaluate(() => { (window as unknown as { maximizeMarker: string }).maximizeMarker = "alive"; });
  await maximize(page).click();
  await expectMaximized(page);
  await restore(page).click();
  expect(await held!.evaluate((node) => node.isConnected)).toBe(true);
  expect(await frame!.evaluate(() => (window as unknown as { maximizeMarker: string }).maximizeMarker)).toBe("alive");
  await expect(iframe).toBeVisible();
});

test("markdown scroll position survives maximize and restore", async ({ page }) => {
  await open(page, "buddy-markdown-no-side-by-side");
  const scroll = page.locator("[data-markdown-scroll]");
  await scroll.evaluate((node) => { node.scrollTop = 200; });
  await expect.poll(() => scroll.evaluate((node) => node.scrollTop)).toBe(200);
  await maximize(page).click();
  await expectMaximized(page);
  await restore(page).click();
  await expect.poll(() => scroll.evaluate((node) => node.scrollTop)).toBe(200);
});

test("a single editor group has no maximize entry", async ({ page }) => {
  await open(page, "buddy-session-only");
  await expect(maximize(page)).toHaveCount(0);
  await page.evaluate(async () => {
    await window.__cadreWorkbench!.openFile("C:/work/cadre/packages/client/src/sample.ts");
    await window.__cadreWorkbench!.panes.closeSession("session-editor");
    await window.__cadreWorkbench!.buddySettled();
  });
  await expect(groups(page)).toHaveCount(1);
  await expect(maximize(page)).toHaveCount(0);
});
