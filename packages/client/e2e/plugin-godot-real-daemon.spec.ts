/**
 * Godot Design's browser-to-real-daemon seam.
 *
 * The scenario suite owns layout with deterministic in-page answers. This test owns the gap that
 * suite cannot: a click in the shipped Godot Design document goes through its MessageChannel
 * bridge, the real Rust daemon, the supervised service child and the upstream package's own
 * project discovery on disk, then comes back as a rendered project picker in the iframe.
 *
 * Godot itself is deliberately not required. `status` reports whether a Godot binary was found
 * and the view renders either way; what this proves is the whole chain up to the upstream code,
 * which is the part CADRE owns. A machine with Godot installed exercises the same path further by
 * hand (import a scene, render it).
 */
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import { test, expect } from "./_fixtures.js";
import { startDistServer, type DistServer } from "./_dist-server.js";
import {
  control,
  startDaemon,
  type DaemonControl,
  type RunningDaemon,
} from "../src/test-support/rust-daemon.js";

const SESSION_NAME = "Godot Design real service";
const FIXTURE_PROJECT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "plugins", "godot-ui-design", "test-fixtures", "godot-project");

let dist: DistServer;
let daemon: RunningDaemon | undefined;
let ctl: DaemonControl | undefined;
const scratch: string[] = [];

test.beforeAll(async () => {
  dist = await startDistServer();
});

test.afterAll(async () => {
  await dist.close();
});

test.afterEach(async () => {
  ctl?.close();
  ctl = undefined;
  await daemon?.stop();
  daemon = undefined;
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true, maxRetries: 3 });
});

async function boot(page: Page): Promise<void> {
  test.setTimeout(300_000);
  const cwd = mkdtempSync(join(tmpdir(), "cadre-godot-ui-workspace-"));
  const stateDir = mkdtempSync(join(tmpdir(), "cadre-godot-ui-state-"));
  scratch.push(cwd, stateDir);
  // The upstream package's own integration fixture: a Godot 4 project with a text scene, an
  // inherited scene and a script that must never run. Discovery walks three levels down from the
  // session's workspace, so it sits one directory below.
  cpSync(FIXTURE_PROJECT, join(cwd, "game"), { recursive: true });

  daemon = await startDaemon({ stateDir, fake: { keepOpen: true } });
  ctl = await control(daemon.url);
  ctl.send({ type: "session.spawn", machineId: "local", vendor: "claude", cwd, args: {} });
  await expect.poll(async () => (await ctl!.sessions()).length, { timeout: 60_000 }).toBe(1);
  const sessionId = (await ctl.sessions())[0]!.sessionId as string;
  ctl.send({ type: "session.rename", sessionId, name: SESSION_NAME });
  await expect.poll(
    async () => (await ctl!.sessions()).find((session) => session.sessionId === sessionId)?.name,
    { timeout: 20_000 },
  ).toBe(SESSION_NAME);

  const settings = {
    daemonUrl: daemon.url,
    userId: "godot-ui-user",
    name: "Godot UI User",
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
  await chats.getByRole("button", { name: `open session ${SESSION_NAME}, running,`, exact: false }).click();
}

test("installs Godot Design and discovers the session's project through the real supervised service", async ({ page }) => {
  await boot(page);

  await page.getByRole("button", { name: "Plugin Store" }).click();
  const pluginStore = page.getByRole("region", { name: "Plugin Store" });
  await expect(pluginStore).toBeVisible();
  await pluginStore.getByRole("button", { name: "Install Godot Design" }).click();
  await expect(pluginStore.getByRole("button", { name: "Open Godot Design" })).toBeVisible();
  await pluginStore.getByRole("button", { name: "Open Godot Design" }).click();

  const frame = page.locator("[data-cadre-plugin-pane] iframe");
  await expect(frame).toHaveCount(1);
  // No downloads: an export is written into the project by the service, not saved from the frame.
  await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
  const view = frame.contentFrame().locator(".gac-root");
  await expect(view).toBeVisible({ timeout: 30_000 });

  // `project.discover` ran against the real workspace: the fixture project is the one choice (an
  // `<option>`, never "visible" to Playwright, so its text is the assertion), the upstream view
  // selected it and `scene.list` filled the scene picker with the fixture's main scene.
  await expect(view.locator("option").filter({ hasText: "Godot Design Fixture" })).toHaveCount(1, { timeout: 60_000 });
  await expect(view.locator("option").filter({ hasText: "main.tscn" })).toHaveCount(1, { timeout: 60_000 });
  await expect(view.getByText("The Asset Canvas host is out of date")).toHaveCount(0);

  // Turning the plugin off closes its tab and stops its service; the project is left as it was.
  await page.getByRole("button", { name: "Plugin Store" }).click();
  await expect(pluginStore).toBeVisible();
  await pluginStore.getByRole("button", { name: "Uninstall Godot Design" }).click();
  await expect(pluginStore.getByRole("button", { name: "Install Godot Design" })).toBeVisible();
  await expect(frame).toHaveCount(0);
});
