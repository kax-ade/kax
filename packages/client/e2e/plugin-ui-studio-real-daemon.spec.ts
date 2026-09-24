/**
 * UI Studio's browser-to-real-daemon seam.
 *
 * The scenario suite owns layout with deterministic in-page answers. This test owns the gap that
 * suite cannot: a click in the shipped UI Studio document goes through its MessageChannel
 * bridge, the real Rust daemon, the supervised service child and the upstream package's own
 * project discovery on disk, then comes back as a rendered project picker in the iframe.
 *
 * Godot itself is deliberately not required. `status` reports whether a Godot binary was found
 * and the view renders either way; what this proves is the whole chain up to the upstream code,
 * which is the part CADRE owns. A machine with Godot installed exercises the same path further by
 * hand (import a scene, render it).
 */
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import { test, expect } from "./_fixtures.js";
import { startDistServer, type DistServer } from "./_dist-server.js";
import {
  control,
  interceptingProxy,
  startDaemon,
  type DaemonControl,
  type InterceptingProxy,
  type RunningDaemon,
} from "../src/test-support/rust-daemon.js";

const SESSION_NAME = "UI Studio real service";
const FIXTURE_PROJECT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "plugins", "ui-studio", "test-fixtures", "godot-project");

let dist: DistServer;
let daemon: RunningDaemon | undefined;
let ctl: DaemonControl | undefined;
let proxy: InterceptingProxy | undefined;
const scratch: string[] = [];

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  dist = await startDistServer();
});

test.afterAll(async () => {
  await dist.close();
});

test.afterEach(async () => {
  ctl?.close();
  await proxy?.close();
  proxy = undefined;
  ctl = undefined;
  await daemon?.stop();
  daemon = undefined;
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true, maxRetries: 3 });
});

async function boot(page: Page, projectOnly: boolean): Promise<string> {
  test.setTimeout(300_000);
  const cwd = mkdtempSync(join(tmpdir(), "cadre-ui-studio-workspace-"));
  const stateDir = mkdtempSync(join(tmpdir(), "cadre-ui-studio-state-"));
  scratch.push(cwd, stateDir);
  // The upstream package's own integration fixture: a Godot 4 project with a text scene, an
  // inherited scene and a script that must never run. Discovery walks three levels down from the
  // session's workspace, so it sits one directory below.
  cpSync(FIXTURE_PROJECT, join(cwd, "game"), { recursive: true });

  daemon = await startDaemon({ stateDir, fake: { keepOpen: true } });
  ctl = await control(daemon.url);
  if (projectOnly) {
    ctl.send({ type: "project.add", machineId: "local", path: cwd, requestId: "standalone-project" });
    await expect.poll(() => ctl!.events().some((event) => event.type === "project.lifecycle")).toBe(true);
    expect(await ctl.sessions()).toHaveLength(0);
  } else {
    ctl.send({ type: "session.spawn", machineId: "local", vendor: "claude", cwd, args: {} });
    await expect.poll(async () => (await ctl!.sessions()).length, { timeout: 60_000 }).toBe(1);
    const sessionId = (await ctl.sessions())[0]!.sessionId as string;
    ctl.send({ type: "session.rename", sessionId, name: SESSION_NAME });
    await expect.poll(
      async () => (await ctl!.sessions()).find((session) => session.sessionId === sessionId)?.name,
      { timeout: 20_000 },
    ).toBe(SESSION_NAME);
  }

  proxy = await interceptingProxy(daemon.url);
  const settings = {
    // Through the harness's proxy, which stands in for the desktop host that would hand a real
    // webview the loopback token (#746): this page is plain Chromium and has no host to ask.
    daemonUrl: proxy.url,
    userId: "ui-studio-user",
    name: "UI Studio User",
    themeId: "quiet-editorial",
    themeMode: "light",
    servers: [],
    pinnedWorkspaces: [],
  };
  await page.addInitScript(
    ([key, value]) => window.localStorage.setItem(key as string, value as string),
    ["cadre.settings", JSON.stringify(settings)] as const,
  );
  await page.goto(`${dist.origin}/index.html`);

  const chats = page.getByRole("region", { name: "chats" });
  await expect(chats).toBeVisible({ timeout: 30_000 });
  if (!projectOnly) await chats.getByRole("button", { name: `open session ${SESSION_NAME}, running,`, exact: false }).click();
  return cwd;
}

for (const projectOnly of [false, true]) test(`${projectOnly ? "project without chats" : "session"}: installs UI Studio and loads and saves the bound project through the real supervised service`, async ({ page }) => {
  const cwd = await boot(page, projectOnly);

  await page.getByRole("button", { name: "Plugin Store" }).click();
  const pluginStore = page.getByRole("region", { name: "Plugin Store" });
  await expect(pluginStore).toBeVisible();
  await pluginStore.getByRole("button", { name: "Install UI Studio" }).click();
  await expect(pluginStore.getByRole("button", { name: "Open UI Studio" })).toBeVisible();
  await pluginStore.getByRole("button", { name: "Open UI Studio" }).click();

  const frame = page.locator("[data-cadre-plugin-pane] iframe");
  await expect(frame).toHaveCount(1);
  // No downloads: an export is written into the project by the service, not saved from the frame.
  await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
  const view = frame.contentFrame().locator(".gac-root");
  await expect(view).toBeVisible({ timeout: 30_000 });

  // `project.discover` ran against the real workspace: the fixture project is the one choice (an
  // `<option>`, never "visible" to Playwright, so its text is the assertion), the upstream view
  // selected it and `scene.list` filled the scene picker with the fixture's main scene.
  await expect(view.locator("option").filter({ hasText: "UI Studio Fixture" })).toHaveCount(1, { timeout: 60_000 });
  await expect(view.locator("option").filter({ hasText: "main.tscn" })).toHaveCount(1, { timeout: 60_000 });
  await expect(view.getByText("The Asset Canvas host is out of date")).toHaveCount(0);

  await view.getByRole("button", { name: "Create layout", exact: true }).click();
  const prompt = frame.contentFrame().getByTestId("cadre-frame-dialog");
  await prompt.getByRole("textbox", { name: "Layout name" }).fill("Standalone Pause Menu");
  await prompt.getByRole("button", { name: "OK", exact: true }).click();
  await expect(view.locator(".gac-canvas-topline strong")).toHaveText("Standalone Pause Menu");
  const layoutDir = join(cwd, "game", ".ui-studio", "layouts");
  await expect.poll(() => {
    try { return readdirSync(layoutDir).filter((name) => name.endsWith(".json")).map((name) => JSON.parse(readFileSync(join(layoutDir, name), "utf8")).name); }
    catch { return []; }
  }).toContain("Standalone Pause Menu");
  await view.getByRole("button", { name: "Change page", exact: true }).click();
  await expect(view.getByRole("region", { name: "Shared project layouts" }).getByRole("button", { name: /Standalone Pause Menu/ })).toBeVisible();

  // Turning the plugin off closes its tab and stops its service; the saved layout remains.

  await page.getByRole("button", { name: "Plugin Store" }).click();
  await expect(pluginStore).toBeVisible();
  await pluginStore.getByRole("button", { name: "Uninstall UI Studio" }).click();
  await expect(pluginStore.getByRole("button", { name: "Install UI Studio" })).toBeVisible();
  await expect(frame).toHaveCount(0);
});
