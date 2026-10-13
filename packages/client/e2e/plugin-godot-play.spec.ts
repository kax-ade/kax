import { openPluginEditor } from "./_plugin-menu.js";
import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";
import { EDITOR_FILE_PATH } from "../src/scenarios/seed.js";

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


test("Godot Play runs and restarts through the real sandboxed frame and clips native bounds", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await gotoScenario(page, "buddy-godot-play");
  const iframe = page.locator('[data-cadre-plugin-pane] iframe[title="Godot Play"]');
  const frame = iframe.contentFrame();
  await expect(iframe).toHaveAttribute("sandbox", "allow-scripts");
  await expect(frame.getByRole("combobox", { name: "Godot 项目" })).toHaveValue(".");
  await expect(frame.locator(".play-directory-path")).toHaveText("C:/work/cadre");
  await frame.getByRole("combobox", { name: "运行场景" }).selectOption("Scenes/Forest.tscn");
  await frame.getByRole("button", { name: "▶ 运行", exact: true }).click();
  await expect(frame.locator("main")).toHaveAttribute("data-state", "running");
  await expect.poll(async () => page.evaluate(() => window.__cadreGodotPlayFixture!.nativeCalls.filter(call => call.method === "viewport").at(-1)?.rect?.visible)).toBe(true);
  const native = await page.evaluate(() => window.__cadreGodotPlayFixture!.nativeCalls.filter(call => call.method === "viewport").at(-1)!.rect!);
  const bounds = (await iframe.boundingBox())!;
  expect(native.x).toBeGreaterThanOrEqual(bounds.x);
  expect(native.y).toBeGreaterThan(bounds.y);
  expect(native.x + native.width).toBeLessThanOrEqual(bounds.x + bounds.width + 1);
  expect(native.y + native.height).toBeLessThanOrEqual(bounds.y + bounds.height + 1);
  await frame.getByRole("button", { name: "↻ 重启", exact: true }).click();
  await expect.poll(async () => page.evaluate(() => window.__cadreGodotPlayFixture!.calls.filter(call => call.method === "run.start").length)).toBe(2);
  const starts = await page.evaluate(() => window.__cadreGodotPlayFixture!.calls.filter(call => call.method === "run.start"));
  expect(starts.map(call => call.params)).toEqual([{ projectId: ".", scenePath: "Scenes/Forest.tscn" }, { projectId: ".", scenePath: "Scenes/Forest.tscn" }]);
  expect(new Set(starts.map(call => call.instanceId)).size).toBe(1);
  await frame.getByRole("button", { name: "■ 停止", exact: true }).click();
  await expect(frame.locator("main")).toHaveAttribute("data-state", "stopped");
  await expect.poll(async () => page.evaluate(() => window.__cadreGodotPlayFixture!.nativeCalls.some(call => call.method === "detach" && call.runId === "godot-run-2"))).toBe(true);
  expect(errors).toEqual([]);
});

test("Godot's native layer hides behind host menus and a closing frame stops its own game", async ({ page }) => {
  await gotoScenario(page, "buddy-godot-play");
  const iframe = page.locator('[data-cadre-plugin-pane] iframe[title="Godot Play"]');
  const frame = iframe.contentFrame();
  await frame.getByRole("button", { name: "▶ 运行", exact: true }).click();
  await expect.poll(async () => page.evaluate(() => window.__cadreGodotPlayFixture!.nativeCalls.filter(call => call.method === "viewport").at(-1)?.rect?.visible)).toBe(true);
  // Any menu will do: the subject is the native layer going behind host chrome, not which menu.
  await page.getByRole("button", { name: "Switch machine", exact: true }).click();
  await expect(page.getByRole("menu")).toBeVisible();
  await expect.poll(async () => page.evaluate(() => window.__cadreGodotPlayFixture!.nativeCalls.filter(call => call.method === "viewport").at(-1)?.rect?.visible)).toBe(false);
  await page.keyboard.press("Escape");
  await expect.poll(async () => page.evaluate(() => window.__cadreGodotPlayFixture!.nativeCalls.filter(call => call.method === "viewport").at(-1)?.rect?.visible)).toBe(true);
  await page.evaluate(() => window.__cadreGodotPlayFixture!.failNative("godot-run-1", "Native view disconnected during testing"));
  await expect(frame.getByRole("alert")).toContainText("Native view disconnected during testing");
  await expect(frame.locator("main")).toHaveAttribute("data-state", "failed");
  await expect.poll(async () => page.evaluate(() => window.__cadreGodotPlayFixture!.calls.some(call => call.method === "run.stop"))).toBe(true);
  await frame.getByRole("button", { name: "▶ 运行", exact: true }).click();
  await expect.poll(async () => page.evaluate(() => window.__cadreGodotPlayFixture!.nativeCalls.some(call => call.method === "attach" && call.runId === "godot-run-2"))).toBe(true);
  await page.getByRole("tab", { name: /^Godot Play(?:,|$)/ }).getByRole("button", { name: /^Close/ }).click();
  await expect(iframe).toHaveCount(0);
  await expect.poll(async () => page.evaluate(() => window.__cadreGodotPlayFixture!.calls.some(call => call.method === "run.stop" && (call.params as { runId?: string }).runId === "godot-run-2"))).toBe(true);
});

test("a browser or remote connection gets a clear unsupported state", async ({ page }) => {
  await gotoScenario(page, "buddy-godot-play-unsupported");
  const frame = page.locator('[data-cadre-plugin-pane] iframe[title="Godot Play"]').contentFrame();
  await expect(frame.getByRole("button", { name: "▶ 运行", exact: true })).toBeDisabled();
  await expect(frame.getByRole("button", { name: "选择目录…", exact: true })).toBeDisabled();
  await expect(frame.locator(".play-placeholder strong")).toHaveText("需要本机桌面端");
  await expect(frame.locator(".play-placeholder p")).toContainText("本机 Mac");
  await expect(frame.getByRole("combobox", { name: "Godot 项目" })).toContainText("本机桌面端可选择项目");
  expect(await page.evaluate(() => window.__cadreGodotPlayFixture!.calls.some(call => call.method === "run.start"))).toBe(false);
});

test("choosing a local directory opens its own Godot tab and cancel preserves the original", async ({ page }) => {
  await gotoScenario(page, "buddy-godot-play-project");
  await openPluginEditor(page, "Godot Play");
  const original = page.locator('iframe[title="Godot Play"]').first();
  await expect(original.contentFrame().locator(".play-directory-path")).toHaveText("C:/work/cadre");
  await expect(original.contentFrame().locator(".play-directory-path")).toHaveAttribute("title", "C:/work/cadre");
  await original.evaluate(element => element.style.setProperty("width", "280px", "important"));
  await expect.poll(() => original.contentFrame().locator("main").evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await original.screenshot({ path: test.info().outputPath("godot-directory-narrow.png") });
  await original.contentFrame().getByRole("button", { name: "选择目录…", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByTestId("path-input")).toBeVisible();
  await expect.poll(() => dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(original.contentFrame().getByRole("button", { name: "▶ 运行", exact: true })).toBeEnabled();
  await original.contentFrame().getByRole("button", { name: "选择目录…", exact: true }).click();
  await dialog.getByTestId("path-input").fill("C:/work/other-game");
  await dialog.getByTestId("path-input").press("Enter");
  await expect(dialog.getByTestId("path-selection")).toContainText("C:/work/other-game");
  await page.screenshot({ path: test.info().outputPath("godot-directory-picker.png") });
  await dialog.getByRole("button", { name: "Select", exact: true }).click();
  await expect(page.locator('iframe[title="Godot Play"]')).toHaveCount(2);
  const selected = page.locator('iframe[title="Godot Play"]').nth(1);
  await expect(page.locator("[data-cadre-plugin-context]:visible")).toHaveText("Studio Workstation · C:/work/other-game");
  await expect(selected.contentFrame().locator(".play-directory-path")).toHaveText("C:/work/other-game");
  await expect(original.contentFrame().locator(".play-directory-path")).toHaveText("C:/work/cadre");
  await selected.contentFrame().getByRole("button", { name: "▶ 运行", exact: true }).click();
  await expect(selected.contentFrame().locator("main")).toHaveAttribute("data-state", "running");
  await expect(selected.contentFrame().getByRole("button", { name: "选择目录…", exact: true })).toBeDisabled();
  const start = await page.evaluate(() => window.__cadreGodotPlayFixture!.calls.find(call => call.method === "run.start"));
  expect(start).toMatchObject({ workspacePath: "C:/work/other-game", sessionId: undefined });
  await page.screenshot({ path: test.info().outputPath("godot-chosen-directory.png") });
});

for (const scope of ["session", "project"] as const) test(`${scope}: switching through plugin and file tabs keeps the same game and lease alive until the tab closes`, async ({ page }) => {
  await gotoScenario(page, scope === "project" ? "buddy-godot-play-project" : "buddy-godot-play");
  if (scope === "project") await openPluginEditor(page, "Godot Play");
  const iframe = page.locator('[data-cadre-plugin-pane] iframe[title="Godot Play"]');
  await iframe.contentFrame().getByRole("button", { name: "▶ 运行", exact: true }).click();
  await expect.poll(async () => page.evaluate(() => window.__cadreGodotPlayFixture!.nativeCalls.some(call => call.method === "attach"))).toBe(true);
  await iframe.evaluate(element => { element.dataset.keptFrame = "original"; });
  await openPluginEditor(page, "2D Asset Studio");
  await expect(iframe).toBeHidden();
  await expect(iframe).toHaveCount(1);
  await expect.poll(async () => page.evaluate(() => window.__cadreGodotPlayFixture!.nativeCalls.filter(call => call.method === "viewport").at(-1)?.rect?.visible)).toBe(false);
  const polls = await page.evaluate(() => window.__cadreGodotPlayFixture!.calls.filter(call => call.method === "run.poll").length);
  await expect.poll(async () => page.evaluate(() => window.__cadreGodotPlayFixture!.calls.filter(call => call.method === "run.poll").length)).toBeGreaterThan(polls);
  await page.getByRole("tab", { name: /^Godot Play(?:,|$)/ }).click();
  await expect(iframe).toHaveAttribute("data-kept-frame", "original");
  await expect(iframe.contentFrame().locator("main")).toHaveAttribute("data-state", "running");
  await page.evaluate(path => window.__cadreWorkbench!.openFile(path), EDITOR_FILE_PATH);
  await expect(page.getByRole("tab", { name: /^sample.ts(?:,|$)/ })).toBeVisible();
  await expect(iframe).toBeHidden();
  await expect(iframe).toHaveCount(1);
  const filePolls = await page.evaluate(() => window.__cadreGodotPlayFixture!.calls.filter(call => call.method === "run.poll").length);
  await expect.poll(async () => page.evaluate(() => window.__cadreGodotPlayFixture!.calls.filter(call => call.method === "run.poll").length)).toBeGreaterThan(filePolls);
  await page.getByRole("tab", { name: /^Godot Play(?:,|$)/ }).click();
  await expect(iframe).toHaveAttribute("data-kept-frame", "original");
  await expect(iframe.contentFrame().locator("main")).toHaveAttribute("data-state", "running");
  await expect.poll(async () => page.evaluate(() => window.__cadreGodotPlayFixture!.nativeCalls.filter(call => call.method === "viewport").at(-1)?.rect?.visible)).toBe(true);
  const state = await page.evaluate(() => ({ calls: window.__cadreGodotPlayFixture!.calls, native: window.__cadreGodotPlayFixture!.nativeCalls }));
  expect(state.calls.filter(call => call.method === "run.start")).toHaveLength(1);
  expect(new Set(state.calls.map(call => call.instanceId)).size).toBe(1);
  expect(state.calls.filter(call => call.method === "run.stop")).toHaveLength(0);
  expect(state.native.filter(call => call.method === "attach")).toHaveLength(1);
  expect(state.native.filter(call => call.method === "detach")).toHaveLength(0);
  if (scope === "project") {
    await expect(page.locator("[data-cadre-plugin-context]:visible")).toHaveText("Studio Workstation · C:/work/cadre");
    const label = (await page.locator("[data-cadre-plugin-context]:visible").boundingBox())!;
    expect((await iframe.boundingBox())!.y).toBeGreaterThanOrEqual(label.y + label.height);
    expect(state.calls.every(call => call.sessionId === undefined && call.workspacePath === "C:/work/cadre" && call.contextId === "local")).toBe(true);
    expect(state.native.find(call => call.method === "attach")!.identity).toMatchObject({ workspacePath: "C:/work/cadre" });
    expect(state.native.find(call => call.method === "attach")!.identity).not.toHaveProperty("sessionId");
  }
  await page.getByRole("tab", { name: /^sample.ts(?:,|$)/ }).click();
  await expect(iframe).toBeHidden();
  await page.getByRole("tab", { name: /^Godot Play(?:,|$)/ }).getByRole("button", { name: /^Close/ }).click();
  await expect(iframe).toHaveCount(0);
  await expect.poll(async () => page.evaluate(() => window.__cadreGodotPlayFixture!.calls.some(call => call.method === "run.stop" && (call.params as { runId?: string }).runId === "godot-run-1"))).toBe(true);
});


test("project sidebar keeps different checkouts and their native runs isolated, then revokes on connection change", async ({ page }) => {
  await gotoScenario(page, "buddy-godot-play-project");

  /*
    No conversation in the project the plugin opens in, which is what "without a chat" means here.

    It used to be no conversation *anywhere*. The second project has one now, and must: the window's
    project is derived from the focused conversation, so a project holding none can never be the one
    the window is in -- and the switch this test makes below would have nothing to make it with.
    Scoped to `cadre` rather than relaxed, so the premise is still asserted where it applies.
  */
  await expect(
    page.getByRole("group", { name: "cadre", exact: true }).getByRole("button", { name: /^open session / }),
  ).toHaveCount(0);
  const open = () => openPluginEditor(page, "Godot Play");
  await open();
  const original = page.locator('iframe[title="Godot Play"]').first();
  await original.contentFrame().getByRole("button", { name: "▶ 运行", exact: true }).click();
  await expect(original.contentFrame().locator("main")).toHaveAttribute("data-state", "running");
  await enterProject(page, "Other Game");
  await open();
  await expect(page.locator('iframe[title="Godot Play"]')).toHaveCount(2);
  const other = page.locator('iframe[title="Godot Play"]').nth(1);
  await other.contentFrame().getByRole("button", { name: "▶ 运行", exact: true }).click();
  await expect(other.contentFrame().locator("main")).toHaveAttribute("data-state", "running");
  await expect(original).toBeHidden();
  await expect(page.locator("[data-cadre-plugin-context]:visible")).toHaveText("Studio Workstation · C:/work/other-game");
  const identities = await page.evaluate(() => window.__cadreGodotPlayFixture!.nativeCalls.filter(call => call.method === "attach").map(call => call.identity!));
  expect(identities.map(identity => identity.workspacePath)).toEqual(["C:/work/cadre", "C:/work/other-game"]);
  expect(new Set(identities.map(identity => identity.instanceId)).size).toBe(2);
  await page.screenshot({ path: test.info().outputPath("godot-project.png") });

  await page.evaluate(async () => {
    const modulePath = "/src/plugins/hostRuntime.ts";
    const host = await import(/* @vite-ignore */ modulePath);
    host.setPluginHostRuntime({ ...host.pluginHostRuntime(), currentContextId: () => "another-connection", canWrite: () => false });
    window.__cadreWorkbench!.setMachinePluginEnabled("cadre.godot-play", false);
  });
  await expect(page.locator('iframe[title="Godot Play"]')).toHaveCount(0);
  const stopped = await page.evaluate(() => window.__cadreGodotPlayFixture!.calls.filter(call => call.method === "run.stop"));
  expect(stopped.map(call => call.workspacePath).sort()).toEqual(["C:/work/cadre", "C:/work/other-game"]);
  expect(stopped.every(call => call.contextId === "local")).toBe(true);
});


test("inline approval beside Godot preserves its surface while overlapping and modal prompts hide it", async ({ page }) => {
  await gotoScenario(page, "buddy-godot-play");
  const iframe = page.locator('[data-cadre-plugin-pane] iframe[title="Godot Play"]');
  const bounds = (await iframe.boundingBox())!;
  await page.evaluate(bounds => {
    const prompt = document.createElement("div");
    prompt.id = "inline-approval-regression";
    prompt.setAttribute("role", "alertdialog");
    prompt.textContent = "Agent permission requested";
    prompt.style.cssText = `position:fixed;left:${bounds.x - 180}px;top:${bounds.y + 220}px;width:160px;height:50px;background:#533;color:white;z-index:10000`;
    document.body.append(prompt);
  }, bounds);
  await iframe.contentFrame().getByRole("button", { name: "▶ 运行", exact: true }).click();
  const visible = (value: boolean) => expect.poll(async () => page.evaluate(() => window.__cadreGodotPlayFixture!.nativeCalls.filter(call => call.method === "viewport").at(-1)?.rect?.visible)).toBe(value);
  await visible(true);
  await page.screenshot({ path: test.info().outputPath("godot-inline-approval.png") });
  const prompt = page.locator("#inline-approval-regression");
  await prompt.evaluate((element, x) => { element.style.left = `${x}px`; }, bounds.x + 20);
  await visible(false);
  await prompt.evaluate(element => element.setAttribute("role", "status"));
  await visible(true);
  await prompt.evaluate((element, x) => {
    element.style.left = `${x}px`;
    element.setAttribute("role", "alertdialog");
    element.setAttribute("aria-modal", "true");
  }, bounds.x - 180);
  await visible(false);
  await prompt.evaluate(element => element.removeAttribute("aria-modal"));
  await visible(true);
});
