import { openPluginEditor } from "./_plugin-menu.js";
import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";
import { canvasPixels, drawPixel } from "./_pixels.js";

/**
 * Put the window in a project, the only way a reader now can: open a conversation in it.
 *
 * There is no project selector. The scope chain is machine-then-project and the active project is
 * derived from the focused session tab, so "switch project" is a consequence of opening a chat
 * somewhere else rather than a control you press. The group carries the project's name, so this
 * addresses the rows under one heading rather than guessing at DOM adjacency.
 */
async function enterProject(page: import("@playwright/test").Page, project: string): Promise<void> {
  await page.getByRole("group", { name: project, exact: true })
    .getByRole("button", { name: /^open session / }).first().click();
}


test("chat and project switches preserve the tab and keep each project's saved pixels separate", async ({ page }) => {
  await gotoScenario(page, "plugin-sidebar-isolation");
  const open = () => openPluginEditor(page, "2D Asset Studio");
  await open();
  const studio = page.locator('iframe[title="2D Asset Studio"]').contentFrame();
  const canvas = studio.getByLabel("Pixel canvas", { exact: true });
  const original = await canvasPixels(canvas);
  await studio.getByLabel("Brush color", { exact: true }).fill("#ff007f");
  await drawPixel(canvas, 4, 4);
  await expect(studio.locator(".studio2d-footer")).toContainText("Draft saved");
  const edited = await canvasPixels(canvas);
  expect(edited).not.toEqual(original);
  await page.evaluate(() => window.__cadreWorkbench!.panes.openSession("session-editor"));
  await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
  const count = async () => (await page.evaluate(() => window.__cadreWorkbench!.editorLayout())).flatMap((g) => g.typeIds).filter((id) => id === "cadre.pluginEditor").length;
  expect(await count()).toBe(1);
  await enterProject(page, "Other Game");
  await open();
  await expect.poll(() => canvasPixels(canvas)).toEqual(original);
  expect(await count()).toBe(2);
  await enterProject(page, "cadre");
  await open();
  await expect.poll(() => canvasPixels(canvas)).toEqual(edited);
  expect(await count()).toBe(2);
});

test("an old session draft is migrated once, without leaking into a second connection", async ({ page }) => {
  await gotoScenario(page, "plugin-sidebar-standalone");
  const result = await page.evaluate(async () => {
    const modulePath = "/src/plugins/asepriteDrafts.ts";
    const drafts = await import(/* @vite-ignore */ modulePath);
    const old = { machineId: "legacy-machine", sessionId: "legacy-session" };
    await drafts.writeAsepriteDraft(old, { name: "Legacy hero", bytes: new Uint8Array([1, 2, 3]) });
    const automatic = await drafts.readAsepriteDraft({ ...old, contextId: "connection-a" });
    const canceled = await drafts.readAsepriteDraft({ ...old, contextId: "connection-b" }, async () => false);
    const first = await drafts.readAsepriteDraft({ ...old, contextId: "connection-a" }, async () => true);
    const second = await drafts.readAsepriteDraft({ ...old, contextId: "connection-b" });
    const restored = await drafts.readAsepriteDraft({ ...old, contextId: "connection-a" });
    return { automatic: automatic?.name, canceled: canceled?.name, first: first?.name, second: second?.name, restored: restored?.name };
  });
  expect(result).toEqual({ automatic: undefined, canceled: undefined, first: "Legacy hero", second: undefined, restored: "Legacy hero" });
});

test("another connection's disabled roster cannot close the original project's tab", async ({ page }) => {
  await gotoScenario(page, "plugin-sidebar-standalone");
  await openPluginEditor(page, "2D Asset Studio");
  const frame = page.locator('iframe[title="2D Asset Studio"]');
  await expect(frame.contentFrame().getByLabel("Pixel canvas", { exact: true })).toBeVisible();
  await page.evaluate(async () => {
    const modulePath = "/src/plugins/hostRuntime.ts";
    const host = await import(/* @vite-ignore */ modulePath);
    host.setPluginHostRuntime({ ...host.pluginHostRuntime(), currentContextId: () => "another-connection" });
    window.__cadreWorkbench!.setMachinePluginEnabled("cadre.asset-studio", false);
    await window.__cadreWorkbench!.buddySettled();
  });
  await expect(frame).toHaveCount(0);
  const layout = await page.evaluate(() => window.__cadreWorkbench!.editorLayout());
  expect(layout.flatMap((group) => group.typeIds).filter((id) => id === "cadre.pluginEditor")).toHaveLength(1);
  await page.evaluate(async () => {
    const modulePath = "/src/plugins/hostRuntime.ts";
    const host = await import(/* @vite-ignore */ modulePath);
    host.setPluginHostRuntime({ ...host.pluginHostRuntime(), currentContextId: () => "local" });
    window.__cadreWorkbench!.setMachinePluginEnabled("cadre.asset-studio", true);
  });
  await expect(frame.contentFrame().getByLabel("Pixel canvas", { exact: true })).toBeVisible();
});
